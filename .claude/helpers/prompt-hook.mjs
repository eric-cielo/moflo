#!/usr/bin/env node
import { execFileSync } from 'child_process';
import { readFileSync, unlinkSync } from 'fs';
import { resolve } from 'path';

// Read stdin JSON from Claude Code
var stdinData = '';
try {
  stdinData = await new Promise(function(res) {
    var data = '';
    var timeout = setTimeout(function() { res(data); }, 500);
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', function(chunk) { data += chunk; });
    process.stdin.on('end', function() { clearTimeout(timeout); res(data); });
    process.stdin.on('error', function() { clearTimeout(timeout); res(''); });
    if (process.stdin.isTTY) { clearTimeout(timeout); res(''); }
  });
} catch (e) { /* no stdin */ }

var hookContext = {};
try { if (stdinData.trim()) hookContext = JSON.parse(stdinData); } catch (e) {}

var userPrompt = hookContext.user_prompt || hookContext.prompt || '';
var env = Object.assign({}, process.env, { CLAUDE_USER_PROMPT: userPrompt });

// #1397 — forward Claude Code's session_id, same contract as gate-hook.mjs:33.
// `prompt-reminder` stamps it onto workflow-state.json (gate.cjs), which is the
// only place `flo runs start` can read it from; without it every run record got
// sessionId:null and a zeroed token rollup. prompt-reminder is invoked through
// THIS wrapper, not gate-hook.mjs, so the id has to be forwarded here too.
if (typeof hookContext.session_id === 'string' && hookContext.session_id) {
  env.HOOK_SESSION_ID = hookContext.session_id;
}

// #1487 — forward the transcript path so `prompt-reminder` can report REAL
// context usage instead of a turn counter. Claude Code writes per-turn token
// usage into this file, and it is the only place a UserPromptSubmit hook can
// read it: the payload carries no usage field of its own. Absent or non-string
// (an older host, a test harness) simply leaves the var unset, and gate.cjs
// falls back to the turn count.
if (typeof hookContext.transcript_path === 'string' && hookContext.transcript_path) {
  env.HOOK_TRANSCRIPT_PATH = hookContext.transcript_path;
}

// Run prompt-reminder via gate.cjs
var projectDir = (env.CLAUDE_PROJECT_DIR || process.cwd()).replace(/^\/([a-z])\//i, '$1:/');
var gateScript = resolve(projectDir, '.claude/helpers/gate.cjs');
var output = '';
try {
  output = execFileSync('node', [gateScript, 'prompt-reminder'], {
    env: env, encoding: 'utf-8', timeout: 3000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  });
} catch (err) { output = (err && err.stdout) || ''; }

// #931 — Namespace hint classification moved into gate.cjs (computed by
// prompt-reminder, stored on workflow-state.json, emitted once by
// check-before-agent at Agent-spawn time). No per-prompt token leak now.

// #867 — surface post-install restart notice. File is written by
// scripts/post-install-notice.mjs and cleared by the SessionStart launcher
// at the next session start, so the file's existence at prompt-time is itself
// the "still needs restart" signal.
//
// #1583 — hook stdout reaches Claude, not the user, so the notice has to ask for
// the relay itself. A notice with no `version` (the launcher's nested-moflo one)
// is not covered by that cleanup, so it is shown once and deleted here. Headless
// runs have no user to relay to and must not use up the one showing.
var restartNotice = '';
var oneTimeNoticePath = '';
try {
  var pendingPath = resolve(projectDir, '.moflo', 'restart-pending.json');
  var pending = JSON.parse(readFileSync(pendingPath, 'utf-8'));
  if (!env.CLAUDE_CODE_HEADLESS && pending && typeof pending.message === 'string' && pending.message.length > 0) {
    restartNotice = '[moflo] Relay this notice to the user word for word, unless you already have in this session:\n\n' + pending.message;
    if (typeof pending.version !== 'string') oneTimeNoticePath = pendingPath;
  }
} catch (e) { /* ENOENT or malformed — silent fast-path */ }

var parts = [restartNotice, output.trim()].filter(Boolean);
if (parts.length) process.stdout.write(parts.join('\n\n') + '\n');
if (oneTimeNoticePath) {
  try { unlinkSync(oneTimeNoticePath); } catch (e) { /* already gone, or locked: retried next prompt */ }
}
process.exit(0);
