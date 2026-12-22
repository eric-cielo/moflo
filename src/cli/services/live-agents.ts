/**
 * Reads the agents Claude Code really ran, as recorded by the hook helper
 * `.claude/helpers/agent-tracker.cjs`.
 *
 * Separate from the swarm coordinator's list on purpose: the coordinator holds
 * what was registered with `agent_spawn`, which never starts an agent.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { mofloDir } from './moflo-paths.js';
import { findProjectRoot } from './project-root.js';

export const LIVE_AGENTS_DIR = 'live-agents';

/**
 * How long an agent may be silent before it stops counting as running. A killed
 * agent may never send a stop event. Longer than Claude Code's 10-minute
 * maximum for one foreground command, during which nothing is written.
 */
export const UNRESPONSIVE_AFTER_MS = 30 * 60 * 1000;

/** Older records are ignored. The hook deletes them, but only when another agent starts. */
export const REPORTED_FOR_MS = 24 * 60 * 60 * 1000;

export type LiveAgentStatus = 'running' | 'finished' | 'unresponsive';

export interface LiveAgent {
  agentId: string;
  agentType: string;
  sessionId: string | null;
  status: LiveAgentStatus;
  /** Latest start: a resumed agent starts again under the same id. */
  startedAt: string;
  finishedAt: string | null;
  /** When it first started, which a resume does not change. */
  firstStartedAt: string;
  /** What it answered to each `hive-mind_review`, in its own words. */
  answers: AgentAnswer[];
}

export interface AgentAnswer {
  reviewId: string;
  job: string;
  body: string;
  /** When the agent stopped; the same for every block in one report. */
  at: string;
}

export interface LiveAgentSummary {
  running: number;
  finished: number;
  unresponsive: number;
}

function lastActivityMs(startedAt: number, transcriptPath: unknown): number {
  if (typeof transcriptPath !== 'string') return startedAt;
  try {
    return Math.max(startedAt, statSync(transcriptPath).mtimeMs);
  } catch {
    return startedAt;
  }
}

function parseAnswers(value: unknown): AgentAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.filter((a): a is AgentAnswer =>
    typeof a?.reviewId === 'string' && typeof a.job === 'string' && typeof a.body === 'string' && typeof a.at === 'string');
}

function parseAgent(raw: string, now: number): LiveAgent | null {
  const record = JSON.parse(raw) as Record<string, unknown> | null;
  if (typeof record?.agentId !== 'string' || typeof record.startedAt !== 'string') return null;
  const startedMs = Date.parse(record.startedAt);
  if (Number.isNaN(startedMs)) return null;

  const finishedAt = typeof record.finishedAt === 'string' ? record.finishedAt : null;
  const lastSeenMs = finishedAt ? Date.parse(finishedAt) : lastActivityMs(startedMs, record.transcriptPath);
  if (now - lastSeenMs > REPORTED_FOR_MS) return null;

  let status: LiveAgentStatus = 'finished';
  if (!finishedAt) status = now - lastSeenMs > UNRESPONSIVE_AFTER_MS ? 'unresponsive' : 'running';
  return {
    agentId: record.agentId,
    agentType: typeof record.agentType === 'string' ? record.agentType : 'unknown',
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
    status,
    startedAt: record.startedAt,
    finishedAt,
    firstStartedAt: typeof record.firstStartedAt === 'string' ? record.firstStartedAt : record.startedAt,
    answers: parseAnswers(record.answers),
  };
}

/**
 * The project folder whose agents a command should report.
 *
 * The hook writes under the folder Claude Code was opened in, which can be a
 * worktree or package inside another moflo project. `findProjectRoot` picks the
 * outermost one, so without CLAUDE_PROJECT_DIR look upwards within this checkout.
 */
export function findLiveAgentsRoot(cwd = process.cwd()): string {
  // Same Git Bash path conversion as the hook, or the two use different folders.
  if (process.env.CLAUDE_PROJECT_DIR) return process.env.CLAUDE_PROJECT_DIR.replace(/^\/([a-z])\//i, '$1:/');
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(mofloDir(dir), LIVE_AGENTS_DIR)) || existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return findProjectRoot({ cwd });
  }
}

/** Agents recorded in the last day, newest first. Empty when none were, or the hook is not wired. */
export function readLiveAgents(projectRoot: string, now = Date.now()): LiveAgent[] {
  const dir = join(mofloDir(projectRoot), LIVE_AGENTS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch {
    return [];
  }
  const agents: LiveAgent[] = [];
  for (const name of names) {
    try {
      const agent = parseAgent(readFileSync(join(dir, name), 'utf8'), now);
      if (agent) agents.push(agent);
    } catch { /* removed or unreadable: skip this one, keep the rest */ }
  }
  return agents.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export function summarizeLiveAgents(agents: readonly LiveAgent[]): LiveAgentSummary {
  const summary: LiveAgentSummary = { running: 0, finished: 0, unresponsive: 0 };
  for (const agent of agents) summary[agent.status]++;
  return summary;
}
