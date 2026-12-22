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
 *
 * When an agent answers a `hive-mind_review`, its answer is kept too, so the
 * result comes from the agent itself and not from whoever launched it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RETENTION_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const SAFE_ID = /^[\w-]{1,128}$/;
const REVIEW_START = /<moflo-review id="([\w-]{1,128})" job="([\w-]{1,64})">/g;
const REVIEW_END = '</moflo-review>';
const MAX_ANSWER_CHARS = 64 * 1024;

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

/**
 * Every review block in `text`. A block runs to the last closing tag before the
 * next block opens, so an answer that quotes the tag is not cut short. Without a
 * closing tag it runs to the end, so the answer is kept for someone to read.
 */
function findAnswers(text, now) {
  const starts = [...String(text).matchAll(REVIEW_START)];
  return starts.map((start, i) => {
    const rest = text.slice(start.index + start[0].length, starts[i + 1] ? starts[i + 1].index : undefined);
    const end = rest.lastIndexOf(REVIEW_END);
    const body = (end < 0 ? rest : rest.slice(0, end)).slice(0, MAX_ANSWER_CHARS);
    return { reviewId: start[1], job: start[2], body, at: new Date(now).toISOString() };
  });
}

/** Only then is a transcript worth reading: it can be large, and this runs for every agent. */
function hasRecentReview(dir, now) {
  const reviews = path.join(path.dirname(dir), 'reviews');
  try {
    return fs.readdirSync(reviews).some((name) => now - fs.statSync(path.join(reviews, name)).mtimeMs < RETENTION_MS);
  } catch {
    return false; // no review was ever opened here
  }
}

/** Some agents hand their report back through a tool, not as their last message. */
function answersFromTranscript(transcriptPath, now) {
  let answers = [];
  for (const line of fs.readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!line.includes('moflo-review')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = entry && entry.type === 'assistant' && entry.message && entry.message.content;
    for (const part of Array.isArray(content) ? content : []) {
      // A prompt passed on to another agent is not this agent's answer.
      if (part.type === 'tool_use' && /^(Agent|Task)$/.test(part.name)) continue;
      const texts = part.type === 'text' ? [part.text] : part.type === 'tool_use' ? Object.values(part.input || {}) : [];
      for (const text of texts) {
        const found = typeof text === 'string' ? findAnswers(text, now) : [];
        if (found.length > 0) answers = found; // the latest replaces earlier drafts
      }
    }
  }
  return answers;
}

function readAnswers(input, dir, now) {
  const answers = findAnswers(input.last_assistant_message || '', now);
  if (answers.length > 0 || !hasRecentReview(dir, now)) return answers;
  try {
    return answersFromTranscript(agentTranscriptPath(input), now);
  } catch {
    return [];
  }
}

function record(command, input) {
  if (!input || typeof input.agent_id !== 'string' || !SAFE_ID.test(input.agent_id)) return;
  const dir = liveAgentsDir();
  const file = path.join(dir, `${input.agent_id}.json`);
  const now = Date.now();

  if (command === 'record-agent-start') {
    fs.mkdirSync(dir, { recursive: true });
    removeExpired(dir, now);
    const earlier = readRecord(file); // the same agent, resumed
    const startedAt = new Date(now).toISOString();
    writeRecord(file, {
      agentId: input.agent_id,
      agentType: input.agent_type || 'unknown',
      sessionId: input.session_id || null,
      transcriptPath: agentTranscriptPath(input),
      startedAt,
      firstStartedAt: (earlier && (earlier.firstStartedAt || earlier.startedAt)) || startedAt,
      finishedAt: null,
      answers: (earlier && earlier.answers) || [],
    });
  } else if (command === 'record-agent-stop') {
    const started = readRecord(file);
    // No start record means Claude Code's own internal agent, not one Claude launched.
    if (!started) return;
    // Only ever added to: an agent resumed later cannot take back what it said.
    const kept = started.answers || [];
    const added = readAnswers(input, dir, now).filter((a) => !kept.some((k) => k.reviewId === a.reviewId && k.body === a.body));
    writeRecord(file, { ...started, finishedAt: new Date(now).toISOString(), answers: [...kept, ...added] });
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
