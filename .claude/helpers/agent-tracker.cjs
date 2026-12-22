#!/usr/bin/env node
/**
 * Records the agents Claude Code really runs, so `swarm_status` can report them.
 *
 * Wired to SubagentStart (`record-agent-start`) and SubagentStop
 * (`record-agent-stop`). Writes one file per agent under `.moflo/live-agents/`:
 * agents start in parallel, and separate files need no lock.
 *
 * Read by `src/cli/services/live-agents.ts`; the two must agree on the record
 * shape. Never blocks an agent: any failure exits 0 and writes no stdout.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RETENTION_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const SAFE_ID = /^[\w-]{1,128}$/;

function liveAgentsDir() {
  // Git Bash on Windows can pass /c/... where Node needs C:/...
  const root = (process.env.CLAUDE_PROJECT_DIR || process.cwd()).replace(/^\/([a-z])\//i, '$1:/');
  return path.join(root, '.moflo', 'live-agents');
}

function readRecord(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write then rename, so a reader never sees half a record. */
function writeRecord(file, record) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, file);
}

/** At most hourly: hundreds of agents can start at once, and each would scan every record. */
function removeExpired(dir, now) {
  const marker = path.join(dir, '.last-cleanup');
  try {
    if (now - fs.statSync(marker).mtimeMs < CLEANUP_INTERVAL_MS) return;
  } catch { /* never cleaned up yet */ }
  fs.writeFileSync(marker, '');
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > RETENTION_MS) fs.rmSync(file, { force: true });
    } catch { /* another agent's hook removed it first */ }
  }
}

/** Where Claude Code writes this agent's transcript; its age shows whether the agent is alive. */
function agentTranscriptPath(input) {
  if (typeof input.agent_transcript_path === 'string') return input.agent_transcript_path;
  if (typeof input.transcript_path !== 'string') return null;
  return path.join(input.transcript_path.replace(/\.jsonl$/, ''), 'subagents', `agent-${input.agent_id}.jsonl`);
}

function record(command, input) {
  if (!input || typeof input.agent_id !== 'string' || !SAFE_ID.test(input.agent_id)) return;
  const dir = liveAgentsDir();
  const file = path.join(dir, `${input.agent_id}.json`);
  const now = Date.now();

  if (command === 'record-agent-start') {
    fs.mkdirSync(dir, { recursive: true });
    removeExpired(dir, now);
    writeRecord(file, {
      agentId: input.agent_id,
      agentType: input.agent_type || 'unknown',
      sessionId: input.session_id || null,
      transcriptPath: agentTranscriptPath(input),
      startedAt: new Date(now).toISOString(),
      finishedAt: null,
    });
  } else if (command === 'record-agent-stop') {
    const started = readRecord(file);
    // No start record means Claude Code's own internal agent, not one Claude launched.
    if (started) writeRecord(file, { ...started, finishedAt: new Date(now).toISOString() });
  }
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  try {
    record(process.argv[2], JSON.parse(stdin));
  } catch (err) {
    process.stderr.write(`[agent-tracker] ${err && err.message}\n`);
  }
});
