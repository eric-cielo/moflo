#!/usr/bin/env node
/**
 * Runs one real Claude agent and checks that swarm_status would see it.
 *
 * Not part of `npm test` or CI: it needs a signed-in Claude Code and uses a
 * small amount of the account's usage. Run it when the agent hooks change, or
 * when Claude Code does. Needs `npm run build` first.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const load = (file) => import(pathToFileURL(join(repo, 'dist/src/cli/services', file)).href);
const { getReferenceHookBlock } = await load('hook-block-hash.js');
const { readLiveAgents } = await load('live-agents.js');

const project = mkdtempSync(join(tmpdir(), 'moflo-real-agent-'));
try {
  const helpers = join(project, '.claude', 'helpers');
  mkdirSync(helpers, { recursive: true });
  for (const name of ['agent-tracker.cjs', 'subagent-start.cjs', 'subagent-bootstrap.json']) {
    copyFileSync(join(repo, '.claude', 'helpers', name), join(helpers, name));
  }
  const { SubagentStart, SubagentStop } = getReferenceHookBlock();
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ hooks: { SubagentStart, SubagentStop } }));

  // The prompt goes through stdin so it needs no shell quoting on Windows.
  const run = spawnSync('claude', ['-p', '--model', 'haiku', '--allowedTools', 'Agent', '--max-turns', '4'], {
    cwd: project,
    env: { ...process.env, CLAUDE_PROJECT_DIR: project },
    input: 'Use the Agent tool once to launch a general-purpose agent with the prompt: Reply with the word one and call no tools. Then say finished.',
    encoding: 'utf8',
    timeout: 120_000,
    shell: process.platform === 'win32',
  });
  if (run.error || run.status !== 0) {
    throw new Error(`claude did not finish: ${run.error?.message ?? (run.stderr || run.stdout).trim()}`);
  }

  const agents = readLiveAgents(project);
  if (agents.length === 0 || agents.some(a => a.status !== 'finished')) {
    throw new Error(`expected finished agents, recorded: ${JSON.stringify(agents)}`);
  }
  console.log(`PASS: ${agents.length} real agent(s) recorded from start to finish (${agents.map(a => a.agentType).join(', ')})`);
} catch (err) {
  console.error(`FAIL: ${err.message}`);
  process.exitCode = 1;
} finally {
  rmSync(project, { recursive: true, force: true });
}
