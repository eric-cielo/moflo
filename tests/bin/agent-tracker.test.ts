/**
 * The hook that records real agents, read back through the code swarm_status uses.
 * Payload fields match what Claude Code 2.1.355 sent for foreground, background
 * and nested agents; `npm run test:real-agent` checks the same path with a live one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { findLiveAgentsRoot, readLiveAgents, REPORTED_FOR_MS, summarizeLiveAgents, UNRESPONSIVE_AFTER_MS } from '../../src/cli/services/live-agents.js';

const HOOK = resolve(__dirname, '../../.claude/helpers/agent-tracker.cjs');
let root: string;
let recordsDir: string;
let transcript: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-tracker-'));
  recordsDir = join(root, '.moflo', 'live-agents');
  transcript = join(root, 'session.jsonl');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function payload(agentId: string, event: string) {
  return JSON.stringify({
    session_id: 's1', transcript_path: transcript, cwd: root,
    agent_id: agentId, agent_type: 'reviewer', hook_event_name: event,
  });
}
const env = () => ({ ...process.env, CLAUDE_PROJECT_DIR: root });

function run(command: string, input: string) {
  return spawnSync(process.execPath, [HOOK, command], { input, env: env(), encoding: 'utf8', timeout: 30_000 });
}
const start = (id: string) => run('record-agent-start', payload(id, 'SubagentStart'));
const stop = (id: string) => run('record-agent-stop', payload(id, 'SubagentStop'));

describe('agent-tracker hook', () => {
  it('records an agent as running, then finished', () => {
    const started = start('a1');
    expect(started).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(readLiveAgents(root)).toMatchObject([{ agentId: 'a1', agentType: 'reviewer', sessionId: 's1', status: 'running' }]);

    stop('a1');
    expect(readLiveAgents(root)).toMatchObject([{ agentId: 'a1', status: 'finished' }]);
  });

  it('keeps every agent when several start at once', async () => {
    await Promise.all(['a1', 'a2', 'a3', 'a4', 'a5'].map(id => new Promise<void>((done) => {
      const child = spawn(process.execPath, [HOOK, 'record-agent-start'], { env: env() });
      child.on('close', () => done());
      child.stdin.end(payload(id, 'SubagentStart'));
    })));
    expect(summarizeLiveAgents(readLiveAgents(root))).toEqual({ running: 5, finished: 0, unresponsive: 0 });
    expect(readdirSync(recordsDir).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('marks a resumed agent as running again, from its latest start', () => {
    start('a1');
    const first = Date.parse(readLiveAgents(root)[0].startedAt);
    stop('a1');
    start('a1');
    const [resumed] = readLiveAgents(root);
    expect(resumed.status).toBe('running');
    expect(Date.parse(resumed.startedAt)).toBeGreaterThan(first);
  });

  it('ignores a stop with no start', () => {
    stop('internal');
    expect(readLiveAgents(root)).toEqual([]);
  });

  it('refuses an id that would leave the records folder', () => {
    start('../../escape');
    expect(existsSync(join(root, 'escape.json'))).toBe(false);
    expect(readLiveAgents(root)).toEqual([]);
  });

  it('never blocks an agent when the input is unusable', () => {
    for (const input of ['', 'not json', 'null', '{}']) {
      expect(run('record-agent-start', input)).toMatchObject({ status: 0, stdout: '' });
    }
  });

  it('does not report agents older than a day, even before any cleanup', () => {
    start('old');
    stop('old');
    expect(readLiveAgents(root, Date.now() + REPORTED_FOR_MS + 60_000)).toEqual([]);
  });

  it('deletes old records, at most once an hour', () => {
    start('old');
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const oldFile = join(recordsDir, 'old.json');
    utimesSync(oldFile, twoDaysAgo, twoDaysAgo);
    start('soon-after');
    expect(existsSync(oldFile)).toBe(true);
    utimesSync(join(recordsDir, '.last-cleanup'), twoDaysAgo, twoDaysAgo);
    start('later');
    expect(existsSync(oldFile)).toBe(false);
  });
});

describe('an agent that never reports finishing', () => {
  const later = () => Date.now() + UNRESPONSIVE_AFTER_MS + 60_000;

  it('stops counting as running', () => {
    start('killed');
    expect(readLiveAgents(root, later())[0].status).toBe('unresponsive');
  });

  it('still counts as running while its transcript is being written', () => {
    start('busy');
    const agentTranscript = join(root, 'session', 'subagents', 'agent-busy.jsonl');
    mkdirSync(dirname(agentTranscript), { recursive: true });
    writeFileSync(agentTranscript, '');
    const recent = new Date(later() - 60_000);
    utimesSync(agentTranscript, recent, recent);
    expect(readLiveAgents(root, later())[0].status).toBe('running');
  });
});

it('skips an unreadable record and keeps the rest', () => {
  start('good');
  writeFileSync(join(recordsDir, 'bad.json'), '{');
  writeFileSync(join(recordsDir, 'null.json'), 'null');
  expect(readLiveAgents(root).map(a => a.agentId)).toEqual(['good']);
});

describe('findLiveAgentsRoot', () => {
  beforeEach(() => { vi.stubEnv('CLAUDE_PROJECT_DIR', ''); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('reports a nested worktree, not the project around it', () => {
    start('outer');
    const worktree = join(root, '.claude', 'worktrees', 'x');
    mkdirSync(join(worktree, 'src'), { recursive: true });
    writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere');
    expect(findLiveAgentsRoot(join(worktree, 'src'))).toBe(worktree);
  });

  it('converts a Git Bash path the way the hook does', () => {
    vi.stubEnv('CLAUDE_PROJECT_DIR', '/c/work/app');
    expect(findLiveAgentsRoot()).toBe('c:/work/app');
  });

  it('finds the folder holding records from a sub-folder', () => {
    start('a1');
    mkdirSync(join(root, 'src'));
    expect(findLiveAgentsRoot(join(root, 'src'))).toBe(root);
  });
});
