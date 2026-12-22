/**
 * `agent_spawn` wired to the live UnifiedSwarmCoordinator (story #801).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { agentTools } from '../../mcp-tools/agent-tools.js';
import {
  _resetSwarmCoordinatorForTest,
  getSwarmCoordinator,
} from '../../mcp-tools/swarm-coordinator-singleton.js';
import { SUBAGENT_BOOTSTRAP_DIRECTIVE } from '../../services/subagent-bootstrap.js';

const ID_RE = /^agent-[a-z][a-z0-9-]*-[0-9a-f]{24}$/;

interface SpawnResult {
  success: boolean;
  agentId?: string;
  agentType?: string;
  domain?: string;
  status?: string;
  spawned?: boolean;
  model?: string;
  bootstrap?: string;
  error?: string;
}

async function spawn(input: Record<string, unknown>): Promise<SpawnResult> {
  const tool = agentTools.find(t => t.name === 'agent_spawn');
  if (!tool) throw new Error('agent_spawn tool missing from agentTools');
  return (await tool.handler(input)) as SpawnResult;
}

describe('agent_spawn — coordinator-backed', () => {
  afterEach(async () => {
    await _resetSwarmCoordinatorForTest();
  });

  it('spawns a live agent reachable via coordinator.getAgent', async () => {
    const result = await spawn({ agentType: 'coder' });

    expect(result.success).toBe(true);
    expect(result.agentId).toBeDefined();
    expect(result.agentId!).toMatch(ID_RE);

    const coord = await getSwarmCoordinator();
    const live = coord.getAgent(result.agentId!);
    expect(live).toBeDefined();
    expect(live!.type).toBe('coder');
    expect(live!.status).toBe('idle');
  });

  it('embeds the canonical bootstrap directive byte-for-byte', async () => {
    const result = await spawn({ agentType: 'researcher' });
    expect(result.bootstrap).toBe(SUBAGENT_BOOTSTRAP_DIRECTIVE);
  });

  it('rejects unknown agent types without throwing', async () => {
    const result = await spawn({ agentType: 'definitely-not-a-real-type' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/whitelist|allowed/i);
  });

  it('rejects non-string agent types without throwing', async () => {
    const result = await spawn({ agentType: 123 as unknown as string });
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('rejects malformed slugs (uppercase / punctuation)', async () => {
    for (const bad of ['Coder', 'coder!', 'a b', '../traversal']) {
      const result = await spawn({ agentType: bad });
      expect(result.success).toBe(false);
    }
  });

  // #1551 — these are the inputs the old selector turned into Haiku, Opus and a
  // tool that does not exist. The user's chosen model must stand in every case.
  it.each([
    ['no task', { agentType: 'architect' }],
    ['a trivial task', { agentType: 'coder', task: 'fix typo in readme' }],
    ['a mechanical edit', { agentType: 'coder', task: 'convert var to const in src/index.ts' }],
    ['a complex task', { agentType: 'coder', task: 'architect a distributed security audit system' }],
    ['a task inside config', { agentType: 'reviewer', config: { task: 'rename a variable' } }],
  ])('never picks a model for %s', async (_label, input) => {
    const result = await spawn(input);
    expect(result.success).toBe(true);
    for (const field of [
      'model', 'modelRoutedBy', 'fallbackModel', 'canSkipLLM', 'agentBoosterIntent', 'tier', 'note',
    ]) {
      expect(result, field).not.toHaveProperty(field);
    }

    const live = (await getSwarmCoordinator()).getAgent(result.agentId!);
    expect(live, 'still registered on the coordinator').toBeDefined();
    expect(JSON.stringify(live)).not.toMatch(/"model/);
  });

  it.each(['opus', 'haiku', 'claude-some-future-model'])(
    'keeps the model the caller named: %s',
    async (model) => {
      expect((await spawn({ agentType: 'coder', model })).model).toBe(model);
      expect((await spawn({ agentType: 'coder', config: { model } })).model).toBe(model);
    },
  );

  it('passes domain through to the coordinator', async () => {
    const result = await spawn({ agentType: 'tester', domain: 'support' });
    expect(result.success).toBe(true);
    expect(result.domain).toBe('support');
  });

  it('generates collision-resistant ids across burst spawns', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 25; i++) {
      const result = await spawn({ agentType: 'worker' });
      expect(result.success).toBe(true);
      ids.add(result.agentId!);
    }
    expect(ids.size).toBe(25);
  });
});
