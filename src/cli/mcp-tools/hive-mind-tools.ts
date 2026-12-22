/**
 * Hive-Mind MCP Tools for CLI — MessageBus + Memory DB Backend
 *
 * Story #121: Migrated from file-based state.json to:
 * - MessageBus for broadcasts, consensus, join/leave lifecycle
 * - Memory DB for shared memory (key-value) and write-through persistence
 *
 * No file I/O. State is ephemeral (in-memory via MessageBus) with optional
 * write-through to Memory DB for configured namespaces.
 */

import { randomBytes } from 'node:crypto';
import type { MCPTool } from './types.js';
import { MessageBus, WriteThroughAdapter } from '../swarm/message-bus/index.js';
import { getSwarmCoordinator } from './swarm-coordinator-singleton.js';
import { SUBAGENT_BOOTSTRAP_DIRECTIVE } from '../services/subagent-bootstrap.js';
import { validateAgentType } from './agent-tools.js';
import type { AgentType } from '../swarm/types.js';
import { SWARM_CONSTANTS } from '../swarm/types.js';
import { generateId } from '../shared/utils/id.js';
import { errorDetail } from '../shared/utils/error-detail.js';
import { openReview, OUTCOMES, resolveFinding, reviewStatus, type OpenReviewInput } from '../services/hive-review.js';
import { findLiveAgentsRoot } from '../services/live-agents.js';
import { decide, toVotingRule, votesNeeded, VOTING_RULES, type VotingRule } from '../services/voting.js';

// Namespace constants — avoids hardcoded strings scattered across handlers
const HIVE_NS = 'hive-mind' as const;
const HIVE_MEMORY_NS = 'hive-mind-memory' as const;
const HIVE_TTL_MS = 300_000;
const CONSENSUS_TTL_MS = 600_000;

// ===== Singletons (constructed on first use to avoid spinning timers in
// CLI invocations that load the tool registry but never call hive-mind) =====

let _messageBus: MessageBus | null = null;
let _writeThroughAdapter: WriteThroughAdapter | null = null;

async function getMessageBus(): Promise<MessageBus> {
  if (_messageBus) return _messageBus;
  _messageBus = new MessageBus({
    processingIntervalMs: 50,
    reaperIntervalMs: 60_000,
  });
  await _messageBus.initialize();
  return _messageBus;
}

async function getWriteThroughAdapter(): Promise<WriteThroughAdapter> {
  if (_writeThroughAdapter) return _writeThroughAdapter;

  const bus = await getMessageBus();

  // Lazy-load memory functions
  let memStore: ((opts: Record<string, unknown>) => Promise<{ success: boolean; id: string; error?: string }>) | null = null;
  let memDelete: ((opts: Record<string, unknown>) => Promise<{ success: boolean; error?: string }>) | null = null;
  let memList: ((opts: Record<string, unknown>) => Promise<{ entries: Array<{ key: string; metadata?: Record<string, unknown> }> }>) | null = null;

  try {
    const memFns = await import('../memory/memory-initializer.js');
    memStore = (opts) => memFns.storeEntry(opts as Parameters<typeof memFns.storeEntry>[0]);
    memDelete = (opts) => memFns.deleteEntry(opts as Parameters<typeof memFns.deleteEntry>[0]);
    memList = (opts) => memFns.listEntries(opts as Parameters<typeof memFns.listEntries>[0]).then(r => ({
      entries: (r.entries ?? []).map((e: Record<string, unknown>) => ({
        key: e.key as string,
        metadata: e.metadata as Record<string, unknown> | undefined,
      })),
    }));
  } catch {
    // Memory DB unavailable — write-through disabled, in-memory only
  }

  const adapter = new WriteThroughAdapter(
    bus,
    { enabled: !!memStore, namespaces: [HIVE_NS, HIVE_MEMORY_NS] },
    memStore ?? (async () => ({ success: false, id: '', error: 'Memory DB unavailable' })),
    { deleteEntry: memDelete ?? undefined, listEntries: memList ?? undefined },
  );
  adapter.attach();
  _writeThroughAdapter = adapter;
  return adapter;
}


// ===== In-memory hive state (replaces state.json) =====

type MemoryBackend = 'memory' | 'sqlite' | 'agentdb' | 'hybrid';

// The older algorithm names stay accepted; each applies `majority`, as it always has.
const CONSENSUS_ALGORITHMS = [...VOTING_RULES, 'byzantine', 'raft', 'gossip', 'crdt', 'quorum'] as const;
type ConsensusAlgorithm = (typeof CONSENSUS_ALGORITHMS)[number];
const MEMORY_BACKENDS = ['memory', 'sqlite', 'agentdb', 'hybrid'] as const;
const DEFAULT_CONSENSUS: ConsensusAlgorithm = 'majority';
const DEFAULT_MEMORY_BACKEND: MemoryBackend = 'hybrid';
const DEFAULT_MAX_AGENTS = 15;
const HARD_MAX_AGENTS = SWARM_CONSTANTS.DEFAULT_MAX_AGENTS;

interface HiveState {
  initialized: boolean;
  hiveId: string;
  topology: 'mesh' | 'hierarchical' | 'ring' | 'star';
  queen?: { agentId: string; electedAt: string; term: number };
  workers: string[];
  consensus: {
    pending: ConsensusProposal[];
    history: ConsensusResult[];
  };
  config: {
    consensus: ConsensusAlgorithm;
    maxAgents: number;
    persist: boolean;
    memoryBackend: MemoryBackend;
  };
  createdAt: string;
}

interface ConsensusProposal {
  proposalId: string;
  type: string;
  value: unknown;
  proposedBy: string;
  proposedAt: string;
  votes: Record<string, boolean>;
  /** Fixed when proposed, so workers joining or leaving cannot change the bar. */
  rule: VotingRule;
  voters: string[];
  status: 'pending' | 'approved' | 'rejected' | 'no-decision';
}

interface ConsensusResult {
  proposalId: string;
  type: string;
  result: 'approved' | 'rejected' | 'no-decision';
  rule: VotingRule;
  votes: { for: number; against: number };
  decidedAt: string;
}

function countVotes(votes: Record<string, boolean>) {
  const forCount = Object.values(votes).filter(v => v).length;
  return { for: forCount, against: Object.keys(votes).length - forCount };
}

// Singleton in-memory state (no file backing)
let hiveState: HiveState = createDefaultState();

function createDefaultState(): HiveState {
  return {
    initialized: false,
    hiveId: '',
    topology: 'mesh',
    workers: [],
    consensus: { pending: [], history: [] },
    config: {
      consensus: DEFAULT_CONSENSUS,
      maxAgents: DEFAULT_MAX_AGENTS,
      persist: true,
      memoryBackend: DEFAULT_MEMORY_BACKEND,
    },
    createdAt: new Date().toISOString(),
  };
}

function resolveConsensus(value: unknown): ConsensusAlgorithm {
  return CONSENSUS_ALGORITHMS.includes(value as ConsensusAlgorithm)
    ? (value as ConsensusAlgorithm)
    : DEFAULT_CONSENSUS;
}

function resolveMemoryBackend(value: unknown): MemoryBackend {
  return MEMORY_BACKENDS.includes(value as MemoryBackend)
    ? (value as MemoryBackend)
    : DEFAULT_MEMORY_BACKEND;
}

function resolveMaxAgents(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_AGENTS;
  return Math.min(Math.max(1, Math.floor(value)), HARD_MAX_AGENTS);
}

// ===== Memory DB helpers for shared memory (hive-mind_memory tool) =====

// Cache the memory-initializer module to avoid repeated dynamic imports
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _memoryModule: any = null;
async function getMemoryModule() {
  if (_memoryModule) return _memoryModule;
  _memoryModule = await import('../memory/memory-initializer.js');
  return _memoryModule;
}

async function memoryGet(key: string): Promise<unknown | undefined> {
  try {
    const mem = await getMemoryModule();
    const result = await mem.getEntry({ key: `hive:${key}`, namespace: HIVE_MEMORY_NS });
    if (result?.entry?.content) {
      try { return JSON.parse(result.entry.content); } catch { return result.entry.content; }
    }
  } catch {
    // Memory DB unavailable
  }
  return undefined;
}

async function memorySet(key: string, value: unknown): Promise<boolean> {
  try {
    const mem = await getMemoryModule();
    const result = await mem.storeEntry({
      key: `hive:${key}`,
      value: typeof value === 'string' ? value : JSON.stringify(value),
      namespace: HIVE_MEMORY_NS,
      upsert: true,
      tags: ['hive-mind', 'shared-memory'],
    });
    return result.success;
  } catch {
    return false;
  }
}

async function memoryDelete(key: string): Promise<boolean> {
  try {
    const mem = await getMemoryModule();
    const result = await mem.deleteEntry({ key: `hive:${key}`, namespace: HIVE_MEMORY_NS });
    return result.success;
  } catch {
    return false;
  }
}

async function memoryList(): Promise<string[]> {
  try {
    const mem = await getMemoryModule();
    const result = await mem.listEntries({ namespace: HIVE_MEMORY_NS, limit: 500 });
    return (result.entries ?? [])
      .map((e: Record<string, unknown>) => (e.key as string))
      .filter((k: string) => k.startsWith('hive:'))
      .map((k: string) => k.slice(5));
  } catch {
    return [];
  }
}

// ===== Tool definitions =====

export const hiveMindTools: MCPTool[] = [
  {
    name: 'hive-mind_spawn',
    description: 'Spawn workers and automatically join them to the hive-mind (combines agent/spawn + hive-mind/join)',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        count: { type: 'number', description: 'Number of workers to spawn (default: 1)', default: 1 },
        role: { type: 'string', enum: ['worker', 'specialist', 'scout'], description: 'Worker role in hive', default: 'worker' },
        agentType: { type: 'string', description: 'Agent type for spawned workers', default: 'worker' },
        prefix: { type: 'string', description: 'Prefix for worker IDs', default: 'hive-worker' },
      },
    },
    handler: async (input) => {
      if (!hiveState.initialized) {
        return { success: false, error: 'Hive-mind not initialized. Run hive-mind/init first.' };
      }

      const remaining = Math.max(0, hiveState.config.maxAgents - hiveState.workers.length);
      if (remaining <= 0) {
        return {
          success: false,
          spawned: 0,
          workers: [],
          error: `Hive at capacity (maxAgents=${hiveState.config.maxAgents}, workers=${hiveState.workers.length})`,
        };
      }
      const requested = Math.max(1, (input.count as number) || 1);
      const count = Math.min(requested, remaining);
      const role = (input.role as string) || 'worker';
      const agentType = (input.agentType as string) || 'worker';
      const prefix = (input.prefix as string) || 'hive-worker';

      // Validate up-front so a bad agentType never reaches coordinator.spawnAgent.
      const validation = validateAgentType(agentType);
      if (!validation.ok) {
        return { success: false, error: validation.error, agentType };
      }

      const [bus, coordinator] = await Promise.all([getMessageBus(), getSwarmCoordinator()]);

      const spawnedWorkers: Array<{ agentId: string; role: string; joinedAt: string; bootstrap: string }> = [];
      const joinBroadcasts: Promise<unknown>[] = [];

      for (let i = 0; i < count; i++) {
        // Story #801 found Math.random() ID collisions under burst spawns —
        // use the same randomBytes pattern as agent_spawn.
        const agentId = `${prefix}-${randomBytes(12).toString('hex')}`;
        const joinedAt = new Date().toISOString();

        try {
          await coordinator.spawnAgent({
            id: agentId,
            type: agentType as AgentType,
            name: agentId,
            domain: HIVE_NS,
            metadata: {
              hiveRole: role,
              hiveId: hiveState.hiveId,
              bootstrap: SUBAGENT_BOOTSTRAP_DIRECTIVE,
            },
          });
        } catch (err) {
          return {
            success: false,
            spawned: spawnedWorkers.length,
            workers: spawnedWorkers,
            error: `coordinator.spawnAgent failed for ${agentId}: ${(err as Error).message}`,
          };
        }

        if (!hiveState.workers.includes(agentId)) {
          hiveState.workers.push(agentId);
        }

        // Broadcasts are independent — collect and parallelize after the loop.
        joinBroadcasts.push(bus.sendUnified({
          type: 'agent_join',
          from: agentId,
          to: '*',
          payload: { agentId, role, agentType },
          namespace: HIVE_NS,
          priority: 'normal',
          requiresAck: false,
          ttlMs: HIVE_TTL_MS,
        }));

        spawnedWorkers.push({ agentId, role, joinedAt, bootstrap: SUBAGENT_BOOTSTRAP_DIRECTIVE });
      }

      await Promise.all(joinBroadcasts);

      const cappedBy = requested > count ? hiveState.config.maxAgents : null;
      return {
        success: true,
        spawned: count,
        requested,
        cappedByMaxAgents: cappedBy,
        workers: spawnedWorkers,
        totalWorkers: hiveState.workers.length,
        hiveStatus: 'active',
        message: cappedBy
          ? `Spawned ${count}/${requested} worker(s); capped by maxAgents=${cappedBy}`
          : `Spawned ${count} worker(s) and joined them to the hive-mind`,
      };
    },
  },
  {
    name: 'hive-mind_init',
    description: 'Initialize the hive-mind collective',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        topology: { type: 'string', enum: ['mesh', 'hierarchical', 'ring', 'star'], description: 'Network topology', default: 'mesh' },
        queenId: { type: 'string', description: 'Initial queen agent ID' },
        consensus: {
          type: 'string',
          enum: [...CONSENSUS_ALGORITHMS],
          description: 'Voting rule: majority, two-thirds or unanimous. The older names (byzantine, raft, gossip, crdt, quorum) still work and apply majority',
          default: DEFAULT_CONSENSUS,
        },
        maxAgents: {
          type: 'number',
          description: `Maximum workers the hive will accept via hive-mind_spawn (1-${HARD_MAX_AGENTS})`,
          default: DEFAULT_MAX_AGENTS,
          minimum: 1,
          maximum: HARD_MAX_AGENTS,
        },
        persist: {
          type: 'boolean',
          description: 'Persist hive-mind shared memory through the write-through adapter',
          default: true,
        },
        memoryBackend: {
          type: 'string',
          enum: [...MEMORY_BACKENDS],
          description: 'Memory backend label round-tripped through hive-mind_status.config',
          default: 'hybrid',
        },
      },
    },
    handler: async (input) => {
      const bus = await getMessageBus();
      // Initialize write-through adapter (configures hive-mind namespace)
      await getWriteThroughAdapter();

      const hiveId = generateId('hive');
      const queenId = (input.queenId as string) || generateId('queen');

      const config = {
        consensus: resolveConsensus(input.consensus),
        maxAgents: resolveMaxAgents(input.maxAgents),
        persist: input.persist !== false,
        memoryBackend: resolveMemoryBackend(input.memoryBackend),
      };

      hiveState = {
        initialized: true,
        hiveId,
        topology: (input.topology as HiveState['topology']) || 'mesh',
        queen: { agentId: queenId, electedAt: new Date().toISOString(), term: 1 },
        workers: [],
        consensus: { pending: [], history: [] },
        config,
        createdAt: new Date().toISOString(),
      };

      // Subscribe the hive-mind system agent to its namespace
      bus.subscribe('hive-mind-system', () => {}, { namespace: HIVE_NS });

      return {
        success: true,
        hiveId,
        topology: hiveState.topology,
        consensus: config.consensus,
        votingRule: toVotingRule(config.consensus),
        queenId,
        status: 'initialized',
        config: {
          topology: hiveState.topology,
          ...config,
        },
        createdAt: hiveState.createdAt,
      };
    },
  },
  {
    name: 'hive-mind_status',
    description: 'Get hive-mind status',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        verbose: { type: 'boolean', description: 'Include detailed information' },
      },
    },
    handler: async (input) => {
      const uptime = hiveState.createdAt ? Date.now() - new Date(hiveState.createdAt).getTime() : 0;
      const hiveId = hiveState.hiveId || `hive-${hiveState.createdAt ? new Date(hiveState.createdAt).getTime() : Date.now()}`;

      // Get MessageBus stats for richer info
      let busStats = { totalMessages: 0, messagesPerSecond: 0, queueDepth: 0, activeNamespaces: 0 };
      try {
        const bus = await getMessageBus();
        busStats = bus.getStats();
      } catch { /* bus not initialized yet */ }

      // Get write-through stats
      let wtStats = { written: 0, errors: 0, reaped: 0 };
      try {
        const adapter = await getWriteThroughAdapter();
        wtStats = adapter.getStats();
      } catch { /* adapter not initialized yet */ }

      const status = {
        hiveId,
        status: hiveState.initialized ? 'active' : 'offline',
        topology: hiveState.topology,
        consensus: hiveState.config.consensus,
        votingRule: toVotingRule(hiveState.config.consensus),
        config: { ...hiveState.config },
        queen: hiveState.queen ? {
          id: hiveState.queen.agentId,
          agentId: hiveState.queen.agentId,
          status: 'active',
          load: 0.3 + Math.random() * 0.4,
          tasksQueued: hiveState.consensus.pending.length,
          electedAt: hiveState.queen.electedAt,
          term: hiveState.queen.term,
        } : { id: 'N/A', status: 'offline', load: 0, tasksQueued: 0 },
        workers: hiveState.workers.map(w => ({
          id: w, type: 'worker', status: 'idle', currentTask: null, tasksCompleted: 0,
        })),
        metrics: {
          totalTasks: hiveState.consensus.history.length + hiveState.consensus.pending.length,
          completedTasks: hiveState.consensus.history.length,
          failedTasks: 0,
          avgTaskTime: 150,
          consensusRounds: hiveState.consensus.history.length,
          messageBus: busStats,
          writeThrough: wtStats,
        },
        health: {
          overall: 'healthy',
          queen: hiveState.queen ? 'healthy' : 'unhealthy',
          workers: hiveState.workers.length > 0 ? 'healthy' : 'degraded',
          consensus: 'healthy',
          memory: 'healthy',
        },
        id: hiveId,
        initialized: hiveState.initialized,
        workerCount: hiveState.workers.length,
        pendingConsensus: hiveState.consensus.pending.length,
        uptime,
        createdAt: hiveState.createdAt,
      };

      if (input.verbose) {
        const sharedMemoryKeys = await memoryList();
        return {
          ...status,
          sharedMemoryKeys: sharedMemoryKeys.length,
          workerDetails: hiveState.workers,
          consensusHistory: hiveState.consensus.history.slice(-10),
          sharedMemoryKeyList: sharedMemoryKeys,
        };
      }

      return status;
    },
  },
  {
    name: 'hive-mind_join',
    description: 'Join an agent to the hive-mind',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent ID to join' },
        role: { type: 'string', enum: ['worker', 'specialist', 'scout'], description: 'Agent role in hive' },
      },
      required: ['agentId'],
    },
    handler: async (input) => {
      if (!hiveState.initialized) {
        return { success: false, error: 'Hive-mind not initialized' };
      }

      const agentId = input.agentId as string;
      const role = (input.role as string) || 'worker';

      if (!hiveState.workers.includes(agentId)) {
        hiveState.workers.push(agentId);
      }

      // Publish agent_join via MessageBus
      const bus = await getMessageBus();
      await bus.sendUnified({
        type: 'agent_join',
        from: agentId,
        to: '*',
        payload: { agentId, role },
        namespace: HIVE_NS,
        priority: 'normal',
        requiresAck: false,
        ttlMs: 300_000,
      });

      return {
        success: true,
        agentId,
        role,
        totalWorkers: hiveState.workers.length,
        joinedAt: new Date().toISOString(),
      };
    },
  },
  {
    name: 'hive-mind_leave',
    description: 'Remove an agent from the hive-mind',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Agent ID to remove' },
      },
      required: ['agentId'],
    },
    handler: async (input) => {
      const agentId = input.agentId as string;
      const index = hiveState.workers.indexOf(agentId);

      if (index > -1) {
        hiveState.workers.splice(index, 1);

        // Story #807: terminate the coordinator-side record so swarm
        // agent_list / agent_status no longer see this worker. Best-effort —
        // an agent that joined by ID alone (hive-mind_join) may not have a
        // coordinator record, and that's fine.
        try {
          const coordinator = await getSwarmCoordinator();
          await coordinator.terminateAgent(agentId, { reason: 'hive-mind_leave', force: true });
        } catch (err) {
          process.stderr.write(`[hive-mind_leave] coordinator.terminateAgent failed for ${agentId}: ${(err as Error).message}\n`);
        }

        // Publish agent_leave via MessageBus
        const bus = await getMessageBus();
        await bus.sendUnified({
          type: 'agent_leave',
          from: agentId,
          to: '*',
          payload: { agentId },
          namespace: HIVE_NS,
          priority: 'normal',
          requiresAck: false,
          ttlMs: HIVE_TTL_MS,
        });

        return {
          success: true,
          agentId,
          leftAt: new Date().toISOString(),
          remainingWorkers: hiveState.workers.length,
        };
      }

      return { success: false, agentId, error: 'Agent not in hive' };
    },
  },
  {
    name: 'hive-mind_consensus',
    description: 'Propose or vote among registered hive workers. To collect judgements from real agents, use hive-mind_review',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['propose', 'vote', 'status', 'list'], description: 'Consensus action' },
        proposalId: { type: 'string', description: 'Proposal ID (for vote/status)' },
        type: { type: 'string', description: 'Proposal type (for propose)' },
        value: { description: 'Proposal value (for propose)' },
        vote: { type: 'boolean', description: 'Vote (true=for, false=against)' },
        voterId: { type: 'string', description: 'Voter agent ID' },
      },
      required: ['action'],
    },
    handler: async (input) => {
      const action = input.action as string;
      const bus = await getMessageBus();

      if ((action === 'propose' || action === 'vote') && !hiveState.initialized) {
        return { action, error: 'Hive-mind not initialized. Run hive-mind_init first.' };
      }

      if (action === 'propose') {
        if (hiveState.workers.length === 0) {
          return { action, error: 'The hive has no workers to vote. Run hive-mind_spawn first.' };
        }
        const proposalId = generateId('proposal');
        const proposal: ConsensusProposal = {
          proposalId,
          type: (input.type as string) || 'general',
          value: input.value,
          proposedBy: (input.voterId as string) || 'system',
          proposedAt: new Date().toISOString(),
          votes: {},
          rule: toVotingRule(hiveState.config.consensus),
          voters: [...hiveState.workers],
          status: 'pending',
        };

        hiveState.consensus.pending.push(proposal);

        // Broadcast proposal via MessageBus
        await bus.sendUnified({
          type: 'consensus_propose',
          from: proposal.proposedBy,
          to: '*',
          payload: { proposalId, type: proposal.type, value: proposal.value },
          namespace: HIVE_NS,
          priority: 'high',
          requiresAck: false,
          ttlMs: CONSENSUS_TTL_MS,
        });

        return {
          action,
          proposalId,
          type: proposal.type,
          status: 'pending',
          rule: proposal.rule,
          requiredVotes: votesNeeded(proposal.rule, proposal.voters.length),
        };
      }

      if (action === 'vote') {
        const proposal = hiveState.consensus.pending.find(p => p.proposalId === input.proposalId);
        if (!proposal) {
          return { action, error: 'Proposal not found' };
        }

        const voterId = input.voterId as string;
        if (!proposal.voters.includes(voterId)) {
          return { action, proposalId: proposal.proposalId, error: `"${voterId}" was not a worker in this hive when the proposal was made, so its vote was not counted` };
        }
        if (typeof input.vote !== 'boolean') {
          return { action, proposalId: proposal.proposalId, error: 'vote must be true or false' };
        }
        proposal.votes[voterId] = input.vote;

        // Broadcast vote via MessageBus
        await bus.sendUnified({
          type: 'consensus_vote',
          from: voterId,
          to: '*',
          payload: { proposalId: proposal.proposalId, vote: input.vote },
          namespace: HIVE_NS,
          priority: 'high',
          requiresAck: false,
          ttlMs: CONSENSUS_TTL_MS,
        });

        const tally = countVotes(proposal.votes);
        const decision = decide(proposal.rule, { approved: tally.for, rejected: tally.against }, proposal.voters.length);

        if (decision.status !== 'pending') {
          proposal.status = decision.status === 'decided' ? (decision.winner as 'approved' | 'rejected') : 'no-decision';
          hiveState.consensus.history.push({
            proposalId: proposal.proposalId,
            type: proposal.type,
            result: proposal.status,
            rule: proposal.rule,
            votes: tally,
            decidedAt: new Date().toISOString(),
          });
          hiveState.consensus.pending = hiveState.consensus.pending.filter(p => p.proposalId !== proposal.proposalId);
        }

        return {
          action,
          proposalId: proposal.proposalId,
          voterId,
          vote: input.vote,
          votesFor: tally.for,
          votesAgainst: tally.against,
          rule: proposal.rule,
          status: proposal.status,
        };
      }

      if (action === 'status') {
        const proposal = hiveState.consensus.pending.find(p => p.proposalId === input.proposalId);
        if (!proposal) {
          const historical = hiveState.consensus.history.find(h => h.proposalId === input.proposalId);
          if (historical) {
            return { action, ...historical, historical: true };
          }
          return { action, error: 'Proposal not found' };
        }

        const tally = countVotes(proposal.votes);

        return {
          action,
          proposalId: proposal.proposalId,
          type: proposal.type,
          status: proposal.status,
          votesFor: tally.for,
          votesAgainst: tally.against,
          totalVotes: Object.keys(proposal.votes).length,
          rule: proposal.rule,
          requiredMajority: votesNeeded(proposal.rule, proposal.voters.length),
        };
      }

      if (action === 'list') {
        return {
          action,
          pending: hiveState.consensus.pending.map(p => ({
            proposalId: p.proposalId,
            type: p.type,
            proposedAt: p.proposedAt,
            totalVotes: Object.keys(p.votes).length,
          })),
          recentHistory: hiveState.consensus.history.slice(-5),
        };
      }

      return { action, error: 'Unknown action' };
    },
  },
  {
    name: 'hive-mind_review',
    description: 'Have several independent agents judge the same work. Collects each result from the agent\'s own report; results cannot be submitted here. Open a review, launch its judges with the Agent tool, then read status and resolve each finding with evidence',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open', 'status', 'resolve'], description: 'Review action' },
        kind: { type: 'string', enum: ['findings', 'choice'], description: 'open: "findings" looks for provable problems; "choice" votes between options that cannot be proven', default: 'findings' },
        question: { type: 'string', description: 'open: what to judge, and where the material is' },
        requirements: { type: 'array', items: { type: 'string' }, description: 'open: what the work must do' },
        options: { type: 'array', items: { type: 'string' }, description: 'open: the options, for kind "choice"' },
        rule: { type: 'string', enum: [...VOTING_RULES], description: 'open: voting rule for kind "choice"', default: 'majority' },
        judges: {
          type: 'array',
          items: { type: 'object', properties: { job: { type: 'string' }, instructions: { type: 'string' } }, required: ['job', 'instructions'] },
          description: 'open: one different job per judge. Leave out for three standard jobs',
        },
        reviewId: { type: 'string', description: 'status, resolve: the review' },
        findingId: { type: 'string', description: 'resolve: the finding, such as F1' },
        outcome: { type: 'string', enum: [...OUTCOMES], description: 'resolve: what the proof showed' },
        evidence: { type: 'string', description: 'resolve: what was run and what it showed, or why two findings are the same' },
        duplicateOf: { type: 'string', description: 'resolve: the finding this one repeats' },
      },
      required: ['action'],
    },
    handler: async (input) => {
      const root = findLiveAgentsRoot();
      try {
        switch (input.action) {
          case 'open':
            return { success: true, ...openReview(root, { ...input, rule: toVotingRule(input.rule) } as unknown as OpenReviewInput) };
          case 'status':
            return { success: true, ...reviewStatus(root, input.reviewId) };
          case 'resolve':
            return { success: true, ...resolveFinding(root, input.reviewId, input) };
          default:
            return { success: false, error: 'action must be open, status or resolve' };
        }
      } catch (err) {
        return { success: false, error: errorDetail(err) };
      }
    },
  },
  {
    name: 'hive-mind_broadcast',
    description: 'Broadcast message to all workers',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message to broadcast' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'critical'], description: 'Message priority' },
        fromId: { type: 'string', description: 'Sender agent ID' },
      },
      required: ['message'],
    },
    handler: async (input) => {
      if (!hiveState.initialized) {
        return { success: false, error: 'Hive-mind not initialized' };
      }

      const bus = await getMessageBus();
      const priority = (input.priority as string) || 'normal';

      // Broadcast via MessageBus in hive-mind namespace
      const messageId = await bus.broadcastUnified({
        type: 'broadcast',
        from: (input.fromId as string) || 'system',
        payload: { message: input.message },
        content: input.message as string,
        namespace: HIVE_NS,
        priority: priority as 'low' | 'normal' | 'high' | 'critical',
        requiresAck: false,
        ttlMs: 300_000,
      });

      return {
        success: true,
        messageId,
        recipients: hiveState.workers.length,
        priority,
        broadcastAt: new Date().toISOString(),
      };
    },
  },
  {
    name: 'hive-mind_shutdown',
    description: 'Shutdown the hive-mind and terminate all workers',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        graceful: { type: 'boolean', description: 'Graceful shutdown (wait for pending tasks)', default: true },
        force: { type: 'boolean', description: 'Force immediate shutdown', default: false },
      },
    },
    handler: async (input) => {
      if (!hiveState.initialized) {
        return { success: false, error: 'Hive-mind not initialized or already shut down' };
      }

      const graceful = input.graceful !== false;
      const force = input.force === true;
      const workerCount = hiveState.workers.length;
      const pendingConsensus = hiveState.consensus.pending.length;

      if (graceful && pendingConsensus > 0 && !force) {
        return {
          success: false,
          error: `Cannot gracefully shutdown with ${pendingConsensus} pending consensus items. Use force: true to override.`,
          pendingConsensus,
          workerCount,
        };
      }

      // #1017 — detach the adapter FIRST, before any code that broadcasts
      // hive-mind events. terminateAgent below sends agent_terminate
      // broadcasts on the hive-mind namespace; with the adapter still
      // listening, those broadcasts register fire-and-forget storeEntry
      // calls that can land after clearNamespace runs. Detaching first means
      // every subsequent broadcast hits a dead listener and never persists,
      // so clearNamespace operates on a deterministic, unchanging set.
      const adapter = _writeThroughAdapter;
      if (adapter) {
        adapter.detach();
        _writeThroughAdapter = null;
      }

      // Story #807: terminate coordinator-side worker records so swarm
      // agent_list reflects the shutdown. allSettled so one failed terminate
      // doesn't strand the rest. Broadcasts emitted here are intentionally
      // ignored by the (now-detached) adapter.
      try {
        const coordinator = await getSwarmCoordinator();
        const results = await Promise.allSettled(
          hiveState.workers.map(id =>
            coordinator.terminateAgent(id, { reason: 'hive-mind_shutdown', force: true })
          ),
        );
        for (const r of results) {
          if (r.status === 'rejected') {
            process.stderr.write(`[hive-mind_shutdown] terminate failed: ${(r.reason as Error)?.message ?? r.reason}\n`);
          }
        }
      } catch (err) {
        process.stderr.write(`[hive-mind_shutdown] coordinator cleanup failed: ${(err as Error).message}\n`);
      }

      // Drain whatever the adapter already had in flight at detach, then
      // delete the persisted hive-mind rows. Routed through the chokepoint
      // (deleteEntry → daemon RPC when alive), so the daemon's in-memory
      // snapshot stays consistent with disk and cannot clobber the cleanup
      // on its next flush.
      if (adapter) {
        try {
          await adapter.clearNamespace(HIVE_NS);
          await adapter.clearNamespace(HIVE_MEMORY_NS);
        } catch {
          // Best-effort cleanup
        }
      }

      // Shutdown MessageBus for hive-mind
      try {
        const bus = await getMessageBus();
        bus.unsubscribe('hive-mind-system');
      } catch {
        // Bus may not be initialized
      }

      const shutdownTime = new Date().toISOString();
      const previousQueen = hiveState.queen?.agentId;

      // Reset state
      hiveState = createDefaultState();

      return {
        success: true,
        shutdownAt: shutdownTime,
        graceful,
        workersTerminated: workerCount,
        previousQueen,
        consensusCleared: pendingConsensus,
        message: `Hive-mind shutdown complete. ${workerCount} workers terminated.`,
      };
    },
  },
  {
    name: 'hive-mind_memory',
    description: 'Access hive shared memory (backed by Memory DB)',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'delete', 'list'], description: 'Memory action' },
        key: { type: 'string', description: 'Memory key' },
        value: { description: 'Value to store (for set)' },
      },
      required: ['action'],
    },
    handler: async (input) => {
      const action = input.action as string;
      const key = input.key as string;

      if (action === 'get') {
        if (!key) return { action, error: 'Key required' };
        const value = await memoryGet(key);
        return { action, key, value, exists: value !== undefined };
      }

      if (action === 'set') {
        if (!key) return { action, error: 'Key required' };
        const success = await memorySet(key, input.value);
        return { action, key, success, updatedAt: new Date().toISOString() };
      }

      if (action === 'delete') {
        if (!key) return { action, error: 'Key required' };
        const deleted = await memoryDelete(key);
        return { action, key, deleted };
      }

      if (action === 'list') {
        const keys = await memoryList();
        return { action, keys, count: keys.length };
      }

      return { action, error: 'Unknown action' };
    },
  },
  {
    // #1349 — `flo hive-mind task` called this and it was never registered.
    // Protected surface (CLAUDE.md): the task is submitted through the shared
    // UnifiedSwarmCoordinator, and a consensus request goes out over the
    // MessageBus — no synthetic task IDs, no file-based store.
    name: 'hive-mind_task',
    description: 'Submit a task to the hive, optionally gated on worker consensus',
    category: 'hive-mind',
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'What the hive should do' },
        priority: { type: 'string', description: 'critical | high | normal | low | background' },
        requireConsensus: { type: 'boolean', description: 'Require a consensus vote before execution' },
        timeout: { type: 'number', description: 'Task timeout in milliseconds' },
      },
      required: ['description'],
    },
    handler: async (input) => {
      if (!hiveState.initialized) {
        return { error: 'Hive-mind not initialized. Run hive-mind/init first.' };
      }

      const description = String(input.description ?? '').trim();
      if (!description) {
        return { error: 'description must be a non-empty string' };
      }

      const priority = String(input.priority ?? 'normal');
      const requiresConsensus = input.requireConsensus === true;
      const timeoutMs = typeof input.timeout === 'number' && input.timeout > 0
        ? input.timeout
        : SWARM_CONSTANTS.DEFAULT_TASK_TIMEOUT_MS;

      const coordinator = await getSwarmCoordinator();
      const taskId = await coordinator.submitTask({
        type: 'coordination',
        name: `hive-task-${randomBytes(4).toString('hex')}`,
        description,
        priority: priority as never,
        dependencies: [],
        input: null,
        timeoutMs,
        retries: 0,
        maxRetries: 3,
        metadata: { hiveId: hiveState.hiveId, requiresConsensus },
      });

      if (requiresConsensus) {
        const bus = await getMessageBus();
        await bus.broadcastUnified({
          type: 'consensus',
          from: hiveState.queen?.agentId ?? hiveState.hiveId,
          payload: { taskId, description, priority },
          content: `Consensus requested for task ${taskId}: ${description}`,
          namespace: HIVE_NS,
          priority: 'high',
          requiresAck: false,
          ttlMs: CONSENSUS_TTL_MS,
        });
      }

      const created = coordinator.getTask(taskId);
      // Report who the coordinator actually assigned, not who might pick it up.
      const assignedTo = created?.assignedTo ? [created.assignedTo.id] : [];

      return {
        taskId,
        description,
        status: created?.status ?? 'queued',
        assignedTo,
        priority,
        requiresConsensus,
        estimatedTime: `${Math.round(timeoutMs / 1000)}s timeout`,
      };
    },
  },
];
