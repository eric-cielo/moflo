#!/usr/bin/env node
import { execFileSync } from 'child_process';
import { resolve } from 'path';

var command = process.argv[2];
if (!command) process.exit(0);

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

// Pass tool info as env vars for gate.cjs
var env = Object.assign({}, process.env);
if (hookContext.tool_name) env.TOOL_NAME = hookContext.tool_name;
// Forward Claude Code's session_id so gate.cjs can enforce memory-first
// per-actor (#838) — each spawned subagent gets its own session_id, so a
// shared workflow-state.json no longer lets one subagent's directive be
// silently satisfied by the parent's earlier search.
if (typeof hookContext.session_id === 'string' && hookContext.session_id) {
  env.HOOK_SESSION_ID = hookContext.session_id;
}
// #1374 — forward the transcript path so a gate can read what the session
// actually DID, not only what workflow-state.json was told about it. Used by
// check-before-pr to count TaskCreate calls against terminal TaskUpdate calls;
// the alternative — a `^TaskUpdate$` PostToolUse observer — is the wiring #1331
// removed as pure hot-path overhead, and the transcript already holds the answer.
// Absent on hosts that don't send it: gates treat that as "unknown" and stay silent.
if (typeof hookContext.transcript_path === 'string' && hookContext.transcript_path) {
  env.HOOK_TRANSCRIPT_PATH = hookContext.transcript_path;
}
// #1541 — the directory the command starts in. In a git worktree it is not
// CLAUDE_PROJECT_DIR, and the PR gates have to diff the branch the PR is for.
if (typeof hookContext.cwd === 'string' && hookContext.cwd) {
  env.HOOK_CWD = hookContext.cwd;
}
// #1447 — forward the user prompt. `gate.cjs` reads CLAUDE_USER_PROMPT to decide
// whether a prompt needs a memory search, and this bridge never set it, so the
// `prompt-state-reset` safety-net hook classified the EMPTY STRING on every
// prompt, concluded "no memory required", and wrote that over the correct value
// prompt-hook.mjs had just computed. A safety net that disarmed the gate it
// exists to protect — intermittently, since the surviving value depended on
// which of the two UserPromptSubmit hooks wrote last.
//
// Same field precedence as prompt-hook.mjs (`user_prompt` then `prompt`) so both
// UserPromptSubmit paths classify identical text and the reset is genuinely
// idempotent, which is the only thing that makes a safety-net hook safe.
if (typeof hookContext.user_prompt === 'string' && hookContext.user_prompt) {
  env.CLAUDE_USER_PROMPT = hookContext.user_prompt;
} else if (typeof hookContext.prompt === 'string' && hookContext.prompt) {
  env.CLAUDE_USER_PROMPT = hookContext.prompt;
}
// #1332: structured tool inputs are forwarded as JSON, not dropped.
//
// This previously forwarded ONLY string values, so any object-valued input was
// invisible to gate.cjs. That blocked the verify-before-done gate from reading
// `/verify`'s per-criterion verdict, which #1328 stores in memory_store's
// `metadata` — an object. Parsing the verdict out of the prose `value` string
// instead would re-create exactly the free-text dependency #1328 removed.
//
// Cross-platform (Rule #1): Windows caps a single environment variable at
// ~32KB and the whole block at ~32K wide chars, and exceeding it fails the
// spawn rather than truncating. Newly-forwarded values are therefore skipped
// when oversized, not clipped — a truncated JSON blob would parse as malformed
// on the far side and read as a corrupt record rather than an absent one.
// `metadata` is capped at 64KB by memory_store, so a real verdict never nears
// this. STRING values keep their previous uncapped behaviour byte-for-byte:
// gate.cjs reads TOOL_INPUT_command, and dropping an oversized heredoc command
// would silently stop check-dangerous-command from firing on the exact inputs
// most worth checking.
var MAX_STRUCTURED_LEN = 16384;
if (hookContext.tool_input && typeof hookContext.tool_input === 'object') {
  Object.keys(hookContext.tool_input).forEach(function(key) {
    var raw = hookContext.tool_input[key];
    if (typeof raw === 'string') {
      env['TOOL_INPUT_' + key] = raw;
      return;
    }
    var val;
    if (typeof raw === 'number' || typeof raw === 'boolean') {
      val = String(raw);
    } else if (raw && typeof raw === 'object') {
      try { val = JSON.stringify(raw); } catch (e) { return; }
    } else {
      return; // null/undefined/function — nothing meaningful to forward
    }
    if (val.length > MAX_STRUCTURED_LEN) return;
    env['TOOL_INPUT_' + key] = val;
  });
}

// #1322: forward the parts of tool_response that actually exist, so a gate can
// observe an OUTCOME rather than only the intent it was handed.
//
// Claude Code's PostToolUse payload carries NO exit status — probed on v2.1.220,
// tool_response for a Bash call is {stdout, stderr, interrupted, isImage,
// noOutputExpected}. PostToolUse also does not fire at all when the command
// exits non-zero, so the only case a gate can still be fooled by is an exit code
// MASKED by a pipe or `|| true`, where the response looks clean. The runner's
// own output is the sole remaining signal; record-test-run reads it in gate.cjs.
//
// Tail, not head. Every test runner prints its pass/fail summary LAST, so
// clipping the front of a long log would discard the exact lines this exists to
// read. Bounds are deliberately tight — Windows caps the whole environment
// block at ~32K wide chars and fails the spawn rather than truncating, and
// TOOL_INPUT_command is already forwarded uncapped alongside these.
var MAX_RESPONSE_STDOUT = 4096;
var MAX_RESPONSE_STDERR = 2048;
function tailOf(value, max) {
  return value.length > max ? value.slice(value.length - max) : value;
}
if (hookContext.tool_response && typeof hookContext.tool_response === 'object') {
  var resp = hookContext.tool_response;
  if (typeof resp.stdout === 'string' && resp.stdout) {
    env.TOOL_RESPONSE_stdout = tailOf(resp.stdout, MAX_RESPONSE_STDOUT);
  }
  if (typeof resp.stderr === 'string' && resp.stderr) {
    env.TOOL_RESPONSE_stderr = tailOf(resp.stderr, MAX_RESPONSE_STDERR);
  }
  // Boolean — the string-typed forwarding above would drop it silently.
  if (typeof resp.interrupted === 'boolean') {
    env.TOOL_RESPONSE_interrupted = String(resp.interrupted);
  }
}

// #1435 — deliver a PASSING gate's advisory to Claude, not only to the transcript.
//
// Claude Code shows a PreToolUse/PostToolUse hook's stdout to the user in
// transcript mode and stops there; the model never sees it. So every advisory
// the gates emit on the exit-0 path was invisible on exactly the runs it was
// written for: #1374's open-task count, the pre-Agent TaskCreate reminder, the
// namespace hint, the docs-only and simplify-auto-pass notes. They surfaced only
// when some OTHER gate blocked, because the catch arm below re-routes err.stdout
// to stderr — i.e. only once the PR had already been stopped for another reason.
// A consumer shipped a PR over four untouched tasks with that reminder "working".
//
// `hookSpecificOutput.additionalContext` is the documented channel from a passing
// tool hook into the model's context. Wrap there and nowhere else: SessionStart
// and UserPromptSubmit already inject their stdout as context, so wrapping those
// would rewrite a working path for nothing. An unknown or absent hook_event_name
// falls back to raw stdout — byte-identical to the previous behaviour.
var ADVISORY_EVENTS = { PreToolUse: true, PostToolUse: true };
function emitAdvisory(text) {
  var event = hookContext.hook_event_name;
  if (!ADVISORY_EVENTS[event]) {
    process.stdout.write(text);
    return;
  }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: text },
  }) + '\n');
}

// Run gate.cjs with the enriched environment
var projectDir = (env.CLAUDE_PROJECT_DIR || process.cwd()).replace(/^\/([a-z])\//i, '$1:/');
var gateScript = resolve(projectDir, '.claude/helpers/gate.cjs');
try {
  var output = execFileSync('node', [gateScript, command], {
    env: env, encoding: 'utf-8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  });
  if (output.trim()) emitAdvisory(output);
  process.exit(0);
} catch (err) {
  // gate.cjs exit(2) = block, exit(1) = also block attempt — translate both to exit(2)
  if (err.stderr) process.stderr.write(err.stderr);
  if (err.stdout) process.stderr.write(err.stdout);
  process.exit(err.status === 2 || err.status === 1 ? 2 : 0);
}
