/**
 * Shared hook wiring repair logic.
 *
 * Used by `doctor --fix`, `mergeSettingsForUpgrade()`, and
 * `session-start-launcher.mjs` so that all three paths stay DRY.
 *
 * IMPORTANT: This module must remain self-contained with ZERO imports
 * from other moflo modules. It is dynamically imported at runtime by
 * session-start-launcher.mjs in consumer projects, where transitive
 * dependencies (project-root.js, etc.) may not resolve.
 */

interface HookEntry {
  type: string;
  command: string;
  /** Seconds — Claude Code's unit for hook timeouts, not milliseconds. */
  timeout: number;
}

/**
 * Timeouts for every hook moflo wires, in SECONDS.
 *
 * moflo used to write milliseconds here (`3000` = 50 minutes), so Claude Code
 * never enforced them; only the wrappers' own limits applied (`gate-hook.mjs` 8s,
 * `prompt-hook.mjs` 3s). Keep these above those, and deliberately roomy: a gate killed by its timeout fails OPEN, and a
 * killed recorder leaves its gate shut for work that was actually done.
 *
 * `launcher` is far larger because an upgrade session migrates the database and
 * re-embeds memory inline; killing it part-way strands the upgrade.
 *
 * `hook-block-hash.ts` repeats these values (both modules must stay import-free);
 * `hook-timeout-migration.test.ts` fails if they disagree.
 */
export const HOOK_TIMEOUT_SECONDS = {
  default: 10,
  autoMemory: 15,
  sessionEnd: 30,
  launcher: 300,
} as const;

/**
 * #1398 — remove the legacy `attribution` block from a consumer's settings.json.
 *
 * This is NOT cosmetic cleanup. `settings.attribution` is read by Claude Code
 * itself, which injects `attribution.commit` / `attribution.pr` into the agent's
 * instructions — which is how the `Co-Authored-By: moflo …` trailer and the
 * "Generated with moflo" PR banner actually reached commits. No moflo code reads
 * the key, so it looks inert from inside this repo; it is not.
 *
 * Consequence: dropping the block from `settings-generator.ts` fixes FRESH
 * installs only. Every project that upgrades keeps the key it was given at init
 * and keeps stamping moflo's identity into its own permanent git history. The
 * generator edit without this one is precisely the fresh-install-only change
 * `internal/upgrade-contract.md` § "Design for the upgrade path first" warns about.
 *
 * Deletes only the exact keys moflo wrote. A consumer who set their own
 * `attribution` deliberately keeps it — we remove ours, not theirs.
 *
 * @returns true when the settings object was modified.
 */
export function removeLegacyAttribution(settings: Record<string, unknown>): boolean {
  const attribution = settings.attribution as Record<string, unknown> | undefined;
  // Array.isArray guard: `typeof [] === 'object'`, so a bogus array value would
  // otherwise fall through to the empty-object check below and be reported as a
  // change we didn't make — a spurious settings.json write on every session start.
  if (!attribution || typeof attribution !== 'object' || Array.isArray(attribution)) return false;

  const MOFLO_COMMIT = 'Co-Authored-By: moflo <noreply@cielolimitada.com>';
  const MOFLO_PR = '\u{1F916} Generated with [moflo](https://github.com/eric-cielo/moflo)';

  let changed = false;
  if (attribution.commit === MOFLO_COMMIT) { delete attribution.commit; changed = true; }
  if (attribution.pr === MOFLO_PR) { delete attribution.pr; changed = true; }

  // Drop the now-empty container so the key doesn't linger as a puzzle for the
  // next reader. A block still holding consumer-set values is left alone.
  if (Object.keys(attribution).length === 0) { delete settings.attribution; changed = true; }

  return changed;
}

/**
 * #1537 — file-tool allow rules moflo's generator used to write as `Tool(*)`.
 *
 * Older Claude Code read `Read(*)` as the bare `Read`, so these meant "every
 * path". Current Claude Code reads the `(*)` as "working directories only" and
 * warns about each one at every launch — and for Edit/Write it silently narrows
 * the permission. The bare tool name is the form these rules always intended.
 *
 * Exact strings only: a scoped rule like `Read(./src/**)` is a deliberate
 * consumer choice, and `Bash(*)` / `MultiEdit(*)` are not affected.
 */
const LEGACY_FILE_TOOL_RULES: ReadonlyMap<string, string> = new Map([
  ['Read(*)', 'Read'], ['Edit(*)', 'Edit'], ['Write(*)', 'Write'], ['Glob(*)', 'Glob'], ['Grep(*)', 'Grep'],
]);

function allowList(settings: unknown): unknown[] | null {
  if (!settings || typeof settings !== 'object') return null;
  const perms = (settings as Record<string, unknown>).permissions as Record<string, unknown> | undefined;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return null;
  return Array.isArray(perms.allow) ? perms.allow : null;
}

/** The legacy `Tool(*)` file-tool rules present in `permissions.allow`. */
export function findLegacyFileToolRules(settings: Record<string, unknown>): string[] {
  const allow = allowList(settings);
  if (!allow) return [];
  return allow.filter((r): r is string => typeof r === 'string' && LEGACY_FILE_TOOL_RULES.has(r));
}

/**
 * Rewrite legacy `Tool(*)` file-tool rules to the bare tool name, in place.
 * Keeps rule order; a rewritten rule is dropped when its bare name is already
 * in the list. Every other entry — including unrelated duplicates — is left
 * exactly as the consumer wrote it. Shared by the session-start launcher, the
 * `flo init` upgrade merge and `flo healer --fix`.
 *
 * @returns the legacy rules that were rewritten (empty when nothing changed,
 *          so callers can skip the settings.json write).
 */
export function normalizeLegacyFileToolRules(settings: Record<string, unknown>): string[] {
  const legacy = findLegacyFileToolRules(settings);
  if (legacy.length === 0) return [];
  const allow = allowList(settings)!;
  const present = new Set(allow);
  const next: unknown[] = [];
  for (const rule of allow) {
    const bare = typeof rule === 'string' ? LEGACY_FILE_TOOL_RULES.get(rule) : undefined;
    if (bare === undefined) { next.push(rule); continue; }
    if (present.has(bare)) continue;
    present.add(bare);
    next.push(bare);
  }
  (settings.permissions as Record<string, unknown>).allow = next;
  return legacy;
}

interface HookEntryMapping {
  event: string;
  matcher: string;
  hook: HookEntry;
}

/**
 * Required hook matchers that must exist in settings.json for gate enforcement.
 * This is the single source of truth — doctor-checks-deep re-exports it.
 */
export const REQUIRED_HOOK_WIRING: ReadonlyArray<{ event: string; pattern: string }> = [
  { event: 'PreToolUse', pattern: 'check-before-scan' },
  { event: 'PreToolUse', pattern: 'check-before-read' },
  { event: 'PreToolUse', pattern: 'check-dangerous-command' },
  { event: 'PreToolUse', pattern: 'check-before-pr' },
  // Story #1274 (Epic #1269) + #1294 — verify-before-done gate on `gh pr create`.
  // Wired for every consumer; on by default (#1294) so a default /flo run does the
  // acceptance check. Disable with `gates: verify_before_done: false`.
  { event: 'PreToolUse', pattern: 'check-before-done' },
  // #931 — TaskCreate REMINDER + namespace hint emit only at Agent spawn now,
  // not on every prompt. Saves ~90 tokens × every prompt × every consumer.
  { event: 'PreToolUse', pattern: 'check-before-agent' },
  { event: 'PostToolUse', pattern: 'record-task-created' },
  { event: 'PostToolUse', pattern: 'record-memory-searched' },
  // #1331 — `check-task-transition` deliberately absent. It is a no-op gate;
  // listing it here made repairHookWiring() graft the hook back into every
  // consumer on session start, undoing the removal.
  { event: 'PostToolUse', pattern: 'record-learnings-stored' },
  // PreToolUse, not PostToolUse: #1132 moved it so its process.exit(2) actually
  // prevents the read instead of reporting one that already happened.
  { event: 'PreToolUse', pattern: 'check-bash-memory' },
  { event: 'PostToolUse', pattern: 'record-test-run' },
  // #1338 follow-up — CLI half of the #952 swarm/hive init recorders. Listed
  // here so an existing consumer picks it up via repairHookWiring on session
  // start; without it, only consumers who re-run `flo init` would get the
  // escape, and the deadlock would persist everywhere else.
  { event: 'PostToolUse', pattern: 'record-bash-swarm-init' },
  // #1393 (found by the generator-parity guard) — the MCP halves that #1338
  // left behind. check-before-agent hard-blocks every Agent spawn under
  // `/fl -s` until `swarmInitialized` (gate.cjs:1201) and under `/fl -h` until
  // `hiveInitialized` (gate.cjs:1209); these are the hooks that set them.
  // #1338 added only the CLI half above, so on an UPGRADED consumer the
  // primary path — the skill calling mcp__moflo__swarm_init — credited
  // nothing and swarm/hive runs deadlocked exactly like #1392's verify gate.
  // Routed via gate.cjs (not gate-hook.mjs) to match getReferenceHookBlock()
  // in hook-block-hash.ts:164-165 — if the two disagree the drift detector
  // fights the repair path every session start.
  { event: 'PostToolUse', pattern: 'record-swarm-init' },
  { event: 'PostToolUse', pattern: 'record-hive-init' },
  { event: 'PostToolUse', pattern: 'record-skill-run' },
  // Story #1274 — record the native /verify skill run so check-before-done is satisfied.
  { event: 'PostToolUse', pattern: 'record-verify-run' },
  // #1393 — the transcriber that turns /verify's stored verdict into
  // `verifyOutcome` on workflow-state.json. #1332 tightened check-before-done to
  // require verifyOutcome === 'PASS' but wired this hook in settings-generator
  // ONLY, so every project that UPGRADED (rather than re-running `flo init`) got
  // a verify-before-done gate that could not be satisfied — /verify stored a
  // correct PASS, nothing transcribed it, and the sole escape was
  // `gates: verify_before_done: false`. Listed here so repairHookWiring grafts
  // it in on next session start.
  { event: 'PostToolUse', pattern: 'record-verify-outcome' },
  { event: 'PostToolUse', pattern: 'reset-edit-gates' },
  // First UserPromptSubmit hook (prompt-hook.mjs internally calls
  // `gate.cjs prompt-reminder`). Substring check tolerates either the
  // shipped helper-script command or an inlined gate call.
  { event: 'UserPromptSubmit', pattern: 'prompt-hook.mjs' },
  // Second (defensive) UserPromptSubmit hook — state reset only. Replaced
  // the duplicate `prompt-reminder` wiring that was emitting the TaskCreate
  // REMINDER twice per prompt (#931).
  { event: 'UserPromptSubmit', pattern: 'prompt-state-reset' },
  // #1185 — passive session-continuity capture on the Stop hook. Self-heals
  // into existing consumers on upgrade so the feature reaches everyone, not
  // just fresh `flo init`. Capture is default-on (silent); injection is
  // relevance-gated at session-start.
  { event: 'Stop', pattern: 'session-continuity.mjs' },
  // #1198 — auto-meditate capture (default-ON; opt out via
  // auto_meditate.enabled: false). `meditate-detect` (UserPromptSubmit) injects the
  // answer-first directive on a strong signal; `meditate-scrape` (Stop) harvests
  // <meditate-capture> tags into the ledger. Both share meditate-capture.mjs, so
  // the unique subcommand token (not the shared filename) is the presence
  // discriminator — same convention as gate-hook subcommands like record-test-run.
  { event: 'UserPromptSubmit', pattern: 'meditate-detect' },
  { event: 'Stop', pattern: 'meditate-scrape' },
  // Record the agents Claude Code really runs, for swarm_status.
  { event: 'SubagentStart', pattern: 'record-agent-start' },
  { event: 'SubagentStop', pattern: 'record-agent-stop' },
];

/**
 * Map gate pattern → hook entry to add when missing from settings.json.
 * Gate commands use node with $CLAUDE_PROJECT_DIR helpers for portability.
 */
export const HOOK_ENTRY_MAP: Record<string, HookEntryMapping> = {
  'check-before-scan':       { event: 'PreToolUse',       matcher: '^(Glob|Grep)$',              hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-before-scan', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'check-before-read':       { event: 'PreToolUse',       matcher: '^Read$',                     hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-before-read', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1171 — matchers widened to cover `PowerShell` tool; the gate logic was
  // always shell-agnostic but the matcher was Bash-anchored, leaving a bypass.
  'check-dangerous-command':  { event: 'PreToolUse',       matcher: '^(Bash|PowerShell)$',        hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-dangerous-command', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'check-before-pr':          { event: 'PreToolUse',       matcher: '^(Bash|PowerShell)$',        hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-before-pr', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // Story #1274 — verify-before-done. Same matcher as check-before-pr (both gate `gh pr create`).
  'check-before-done':        { event: 'PreToolUse',       matcher: '^(Bash|PowerShell)$',        hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-before-done', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'record-task-created':      { event: 'PostToolUse',      matcher: '^TaskCreate$',               hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" record-task-created', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // record-memory-searched MUST go through gate-hook.mjs (not gate.cjs directly)
  // — the wrapper forwards Claude Code's session_id as HOOK_SESSION_ID, which
  // markMemorySearched needs to stamp the per-actor map (#879).
  // Matcher MUST be a fully-anchored regex: Claude Code anchors hook matchers
  // (`^...$` semantics), so a bare `mcp__moflo__memory_` never fires for any
  // tool name (#929 regression — the hook silently no-ops, leaving every
  // memory_search uncounted by the gate).
  'record-memory-searched':   { event: 'PostToolUse',      matcher: '^mcp__moflo__memory_(search|retrieve|list|stats|store)$', hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-memory-searched', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1331 — no `check-task-transition` entry (see REQUIRED_HOOK_WIRING above).
  'record-learnings-stored':  { event: 'PostToolUse',      matcher: '^mcp__moflo__memory_store$', hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" record-learnings-stored', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1171 — widened to ^(Bash|PowerShell)$ so PS reads / PS-invoked tests credit
  // the same gates as Bash. Name kept as `check-bash-memory` for backwards compat.
  // PreToolUse since #1132: grafting it under PostToolUse — as this entry did —
  // would repair a consumer into a gate that reports a read it can no longer stop.
  'check-bash-memory':        { event: 'PreToolUse',       matcher: '^(Bash|PowerShell)$',        hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-bash-memory', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'record-test-run':          { event: 'PostToolUse',      matcher: '^(Bash|PowerShell)$',        hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-test-run', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1338 follow-up — same Bash/PowerShell PostToolUse block as record-test-run.
  'record-bash-swarm-init':   { event: 'PostToolUse',      matcher: '^(Bash|PowerShell)$',        hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-bash-swarm-init', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'record-skill-run':         { event: 'PostToolUse',      matcher: '^Skill$',                    hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-skill-run', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1393 — MCP halves of the swarm/hive init recorders. gate.cjs (not
  // gate-hook.mjs) and these exact matchers mirror hook-block-hash.ts:164-165
  // and settings-generator.ts; all four copies must agree or the drift
  // detector and repairHookWiring undo each other on every session start.
  'record-swarm-init':        { event: 'PostToolUse',      matcher: '^mcp__moflo__swarm_init$',   hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" record-swarm-init', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'record-hive-init':         { event: 'PostToolUse',      matcher: '^mcp__moflo__hive-mind_init$', hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" record-hive-init', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // Story #1274 — record the native /verify skill run (same ^Skill$ matcher as record-skill-run).
  'record-verify-run':        { event: 'PostToolUse',      matcher: '^Skill$',                    hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-verify-run', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1393 — shares the ^mcp__moflo__memory_store$ block with record-learnings-stored;
  // repairHookWiring appends it there rather than creating a second block.
  // MUST route through gate-hook.mjs, NOT gate.cjs: the TOOL_INPUT_* env vars
  // gate.cjs reads are built by gate-hook.mjs from the hook's stdin payload, so a
  // direct gate.cjs invocation would see neither the key nor the `metadata` object
  // carrying the verdict — the hook would fire and record nothing.
  'record-verify-outcome':    { event: 'PostToolUse',      matcher: '^mcp__moflo__memory_store$', hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-verify-outcome', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'reset-edit-gates':         { event: 'PostToolUse',      matcher: '^(Write|Edit|MultiEdit)$',   hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" reset-edit-gates', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #931 — Agent-time advisory; never blocks. Pulled the TaskCreate REMINDER
  // and namespace hint out of prompt-reminder so they fire only when Claude is
  // actually about to spawn an Agent. Routed via gate-hook.mjs so Claude Code's
  // session_id is forwarded as HOOK_SESSION_ID — the namespace hint emission
  // is per-actor single-shot (mirror of #879's record-memory-searched fix).
  'check-before-agent':       { event: 'PreToolUse',       matcher: '^Agent$',                    hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-before-agent', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // Re-add the prompt-hook.mjs wiring as its own bare UserPromptSubmit block
  // when missing. Empty matcher = bare block, like settings-generator emits.
  'prompt-hook.mjs':          { event: 'UserPromptSubmit', matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/prompt-hook.mjs"', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // Defensive safety-net — runs gate.cjs `prompt-state-reset` if prompt-hook.mjs
  // throws before completing the per-prompt state reset. State-only, no emission.
  'prompt-state-reset':       { event: 'UserPromptSubmit', matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" prompt-state-reset', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1185 — passive session-continuity capture (Stop hook). Bare block (no
  // matcher), like the UserPromptSubmit entries; Claude Code fires every Stop
  // block, so a separate block alongside the auto-memory sync is fine.
  'session-continuity.mjs':   { event: 'Stop',             matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/scripts/session-continuity.mjs" capture', timeout: HOOK_TIMEOUT_SECONDS.default } },
  // #1198 — auto-meditate capture. Default-ON (the script no-ops only when
  // auto_meditate.enabled is false). Bare blocks (no matcher), like the other
  // UserPromptSubmit/Stop entries.
  'meditate-detect':          { event: 'UserPromptSubmit', matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/scripts/meditate-capture.mjs" meditate-detect', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'meditate-scrape':          { event: 'Stop',             matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/scripts/meditate-capture.mjs" meditate-scrape', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'record-agent-start':       { event: 'SubagentStart',    matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/agent-tracker.cjs" record-agent-start', timeout: HOOK_TIMEOUT_SECONDS.default } },
  'record-agent-stop':        { event: 'SubagentStop',     matcher: '',                           hook: { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/agent-tracker.cjs" record-agent-stop', timeout: HOOK_TIMEOUT_SECONDS.default } },
};

export interface RepairResult {
  /** The patched settings object (mutated in place and returned for convenience) */
  settings: Record<string, unknown>;
  /** List of gate pattern names that were added */
  repaired: string[];
}

/**
 * Inspect a parsed settings.json object for missing required hook wirings
 * and patch them in.  Pure logic — no file I/O.
 *
 * @returns The (potentially mutated) settings and a list of repaired pattern names.
 */
export function repairHookWiring(settings: Record<string, unknown>): RepairResult {
  const raw = JSON.stringify(settings);
  const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>;

  const missingPatterns = REQUIRED_HOOK_WIRING.filter(h => !raw.includes(h.pattern));
  if (missingPatterns.length === 0) return { settings, repaired: [] };

  const repaired: string[] = [];

  for (const { pattern } of missingPatterns) {
    const entry = HOOK_ENTRY_MAP[pattern];
    if (!entry) continue;

    const eventArray = (hooks[entry.event] ?? []) as Array<Record<string, unknown>>;

    // If the matcher already has an entry, append the hook; otherwise add a new matcher block
    const existing = eventArray.find(
      (block) => (block.matcher ?? '') === entry.matcher,
    ) as Record<string, unknown> | undefined;

    if (existing) {
      const blockHooks = (existing.hooks ?? []) as unknown[];
      blockHooks.push(entry.hook);
      existing.hooks = blockHooks;
    } else {
      const newBlock: Record<string, unknown> = { hooks: [entry.hook] };
      if (entry.matcher) newBlock.matcher = entry.matcher;
      eventArray.push(newBlock);
    }

    hooks[entry.event] = eventArray;
    repaired.push(pattern);
  }

  settings.hooks = hooks;
  return { settings, repaired };
}

// ────────────────────────────────────────────────────────────────────────────
// Rewrite rules — fix existing-but-wrong hook commands.
//
// `repairHookWiring` only ADDS missing wirings; it can't fix wirings that
// exist but were generated by an older moflo with the wrong helper script.
// The session-start launcher applies these rewrites on every start so existing
// consumers auto-heal without re-running `flo init`. Each rewrite is a literal
// string substitution within hook command lines — idempotent by design (a
// command already at `to` won't match `from`). Cross-platform: commands always
// use forward slashes and `$CLAUDE_PROJECT_DIR`, which Claude Code expands on
// every OS.
// ────────────────────────────────────────────────────────────────────────────

export interface HookRewriteRule {
  /** Diagnostic name surfaced when the rewrite fires */
  name: string;
  /** Substring to search for in `hook.command` */
  from: string;
  /** Replacement command */
  to: string;
}

export const HOOK_REWRITE_RULES: ReadonlyArray<HookRewriteRule> = [
  // Issue #879 — record-memory-searched MUST use gate-hook.mjs so Claude Code's
  // session_id is forwarded as HOOK_SESSION_ID. Without it, the per-actor map
  // stays empty and the gate blocks every Read forever within a turn.
  {
    name: '#879: record-memory-searched → gate-hook.mjs',
    from: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" record-memory-searched',
    to:   'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" record-memory-searched',
  },
  // Symmetry hardening — same fix shape for check-bash-memory. The shipped
  // settings.json already wires this through gate-hook.mjs in current versions,
  // but a stale consumer settings.json may have it wrong.
  {
    name: '#879: check-bash-memory → gate-hook.mjs',
    from: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" check-bash-memory',
    to:   'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-bash-memory',
  },
  // Issue #931 — the second UserPromptSubmit hook used to invoke
  // gate-hook.mjs `prompt-reminder`, which (a) duplicated the first hook's
  // emission of `REMINDER: Use TaskCreate...` per prompt and (b) double-
  // incremented `interactionCount`. The first hook (prompt-hook.mjs) still
  // calls gate.cjs `prompt-reminder` internally for the full reset + Context
  // warnings; the safety-net hook now runs `prompt-state-reset` instead —
  // idempotent state reset, no emission, no increment.
  {
    name: '#931: dedupe UserPromptSubmit prompt-reminder → prompt-state-reset',
    from: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" prompt-reminder',
    to:   'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" prompt-state-reset',
  },
  // Issue #931 — `check-before-agent` was first wired through gate.cjs
  // directly (no stdin parsing). Without HOOK_SESSION_ID the namespace hint's
  // per-actor tracking falls back to a single `_legacy_` bucket, so a
  // subagent spawning its own agent would silently miss the hint after the
  // parent already consumed it. Route through gate-hook.mjs (the same wrapper
  // that fixed #879) so each session_id gets its own single-shot.
  {
    name: '#931: route check-before-agent → gate-hook.mjs (forwards HOOK_SESSION_ID)',
    from: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs" check-before-agent',
    to:   'node "$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs" check-before-agent',
  },
  // Auto-meditate rebrand — the auto-reflect capture script + subcommands were
  // renamed (reflect-capture.mjs → meditate-capture.mjs; reflect-detect/scrape →
  // meditate-detect/scrape). Existing consumers self-heal here: the stale hook
  // command is rewritten in place on session-start, so no dead hook is left
  // pointing at the pruned reflect-capture.mjs. Idempotent (a command already at
  // `to` won't match `from`).
  {
    name: 'auto-meditate rebrand: reflect-capture detect → meditate-capture detect',
    from: 'node "$CLAUDE_PROJECT_DIR/.claude/scripts/reflect-capture.mjs" reflect-detect',
    to:   'node "$CLAUDE_PROJECT_DIR/.claude/scripts/meditate-capture.mjs" meditate-detect',
  },
  {
    name: 'auto-meditate rebrand: reflect-capture scrape → meditate-capture scrape',
    from: 'node "$CLAUDE_PROJECT_DIR/.claude/scripts/reflect-capture.mjs" reflect-scrape',
    to:   'node "$CLAUDE_PROJECT_DIR/.claude/scripts/meditate-capture.mjs" meditate-scrape',
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Matcher rewrite rules — fix existing-but-wrong block-level `matcher` strings.
//
// HOOK_REWRITE_RULES rewrites hook command substrings; this rewrites the
// outer block matcher itself. Each rule fires only when a block has the exact
// `from` matcher AND contains a hook command matching `cmdContains` — that
// guard prevents an accidental rewrite of an unrelated user-customised block
// that happens to share the matcher string.
// ────────────────────────────────────────────────────────────────────────────

export interface MatcherRewriteRule {
  /** Diagnostic name surfaced when the rewrite fires */
  name: string;
  /** Exact matcher string to find on `block.matcher` */
  from: string;
  /** Replacement matcher string */
  to: string;
  /** Hook command must contain this substring for the rewrite to fire — guards
   *  against rewriting an unrelated user-customised block. */
  cmdContains: string;
}

export const MATCHER_REWRITE_RULES: ReadonlyArray<MatcherRewriteRule> = [
  // Issue #929 — Claude Code anchors hook matchers (`^…$` semantics), so a
  // bare `mcp__moflo__memory_` never matches any real MCP tool name and the
  // record-memory-searched stamp silently no-ops on every memory_search.
  // The fix is anchored alternation. Existing consumers that upgrade through
  // this version self-heal here without needing `flo doctor --fix`.
  {
    name: '#929: anchor record-memory-searched matcher',
    from: 'mcp__moflo__memory_',
    to: '^mcp__moflo__memory_(search|retrieve|list|stats|store)$',
    cmdContains: 'record-memory-searched',
  },
  // Issue #1171 — widen Bash-only matchers to cover the dedicated `PowerShell`
  // tool Claude Code exposes on Windows. The gate logic itself was already
  // shell-agnostic (gate.cjs READ_LIKE_BASH_RE matched `Get-Content`/`Select-String`/etc.)
  // but a Bash-anchored matcher meant PS-tool calls never reached the gate.
  // One rewrite per gate command keeps the `cmdContains` guard precise, so an
  // unrelated user-customised `^Bash$` block doesn't get widened.
  {
    name: '#1171: widen check-dangerous-command matcher to PowerShell',
    from: '^Bash$',
    to: '^(Bash|PowerShell)$',
    cmdContains: 'check-dangerous-command',
  },
  {
    name: '#1171: widen check-before-pr matcher to PowerShell',
    from: '^Bash$',
    to: '^(Bash|PowerShell)$',
    cmdContains: 'check-before-pr',
  },
  {
    name: '#1171: widen check-bash-memory matcher to PowerShell',
    from: '^Bash$',
    to: '^(Bash|PowerShell)$',
    cmdContains: 'check-bash-memory',
  },
  {
    name: '#1171: widen record-test-run matcher to PowerShell',
    from: '^Bash$',
    to: '^(Bash|PowerShell)$',
    cmdContains: 'record-test-run',
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Hook contract migration — timeouts in seconds, session-end on SessionEnd.
//
// Runs inside `rewriteIncorrectHookWiring` rather than as a new export so that a
// consumer's PREVIOUS launcher, which already calls that function from the newly
// installed package, applies it on the first session after an upgrade.
// ────────────────────────────────────────────────────────────────────────────

/** Scripts moflo ships into `.claude/`. Hooks running anything else are the consumer's. */
const MOFLO_HOOK_SCRIPTS: ReadonlySet<string> = new Set([
  'gate.cjs', 'gate-hook.mjs', 'hook-handler.cjs', 'prompt-hook.mjs', 'subagent-start.cjs', 'agent-tracker.cjs',
  'auto-memory-hook.mjs', 'session-start-launcher.mjs', 'session-continuity.mjs', 'meditate-capture.mjs',
]);

/** Smallest value that can only be a millisecond timeout moflo wrote by mistake. */
const MIN_MILLISECOND_TIMEOUT = 1000;

/**
 * A hook command that is moflo's and nothing else: one script, plain arguments,
 * and at most the error-swallowing suffix older versions wrote. Anchored so a
 * command the consumer extended (`… session-end && ./backup.sh`) is NOT matched:
 * that hook is theirs, and rewriting it could drop their half.
 */
const MOFLO_COMMAND_RE =
  /^node "?[^"&|;<>]*\.claude\/(?:helpers|scripts)\/([\w.-]+)"?((?: [\w-]+)*)(?: 2>\/dev\/null)?(?: \|\| true)?$/;

function parseMofloCommand(command: unknown): { script: string; args: string } | null {
  const match = typeof command === 'string' ? command.trim().match(MOFLO_COMMAND_RE) : null;
  return match && MOFLO_HOOK_SCRIPTS.has(match[1]) ? { script: match[1], args: match[2].trim() } : null;
}

function isSessionEndCommand(command: unknown): boolean {
  const parsed = parseMofloCommand(command);
  return parsed?.script === 'hook-handler.cjs' && parsed.args === 'session-end';
}

/** The timeout moflo wires for `command`, or null when the command is not moflo's. */
function mofloHookTimeout(command: unknown): number | null {
  const parsed = parseMofloCommand(command);
  if (!parsed) return null;
  if (parsed.script === 'session-start-launcher.mjs') return HOOK_TIMEOUT_SECONDS.launcher;
  if (parsed.script === 'auto-memory-hook.mjs') return HOOK_TIMEOUT_SECONDS.autoMemory;
  return isSessionEndCommand(command) ? HOOK_TIMEOUT_SECONDS.sessionEnd : HOOK_TIMEOUT_SECONDS.default;
}

type LooseBlock = { matcher?: unknown; hooks?: unknown };
type LooseHook = Record<string, unknown>;

function hookList(block: LooseBlock | null | undefined): LooseHook[] {
  return Array.isArray(block?.hooks)
    ? (block.hooks as unknown[]).filter((h): h is LooseHook => !!h && typeof h === 'object')
    : [];
}

/**
 * Take the hooks whose command matches out of `hooks[event]`, dropping only the
 * blocks and event keys that this empties. Returns the hooks removed.
 */
function extractHooks(
  hooks: Record<string, unknown>, event: string, matches: (command: unknown) => boolean,
): LooseHook[] {
  if (!Array.isArray(hooks[event])) return [];
  const removed: LooseHook[] = [];
  const kept: unknown[] = [];
  for (const block of hooks[event] as LooseBlock[]) {
    const taken = hookList(block).filter((h) => matches(h.command));
    if (taken.length === 0) { kept.push(block); continue; }
    removed.push(...taken);
    const rest = (block.hooks as unknown[]).filter((h) => !taken.includes(h as LooseHook));
    if (rest.length > 0) kept.push({ ...block, hooks: rest });
  }
  if (removed.length === 0) return removed;
  if (kept.length > 0) hooks[event] = kept; else delete hooks[event];
  return removed;
}

/** Replace millisecond timeouts on moflo's own hooks. Returns how many changed. */
function convertMillisecondTimeouts(hooks: Record<string, unknown>): number {
  let count = 0;
  for (const blocks of Object.values(hooks)) {
    if (!Array.isArray(blocks)) continue;
    for (const hook of (blocks as LooseBlock[]).flatMap(hookList)) {
      if (typeof hook.timeout !== 'number' || hook.timeout < MIN_MILLISECOND_TIMEOUT) continue;
      const seconds = mofloHookTimeout(hook.command);
      if (seconds === null) continue;
      hook.timeout = seconds;
      count++;
    }
  }
  return count;
}

/**
 * Move `hook-handler.cjs session-end` from `Stop` to `SessionEnd`. `Stop` fires
 * after every reply, so the handler was killing moflo's background indexing
 * mid-session. Returns how many `Stop` entries were removed.
 */
function relocateSessionEndHook(hooks: Record<string, unknown>): number {
  const moved = extractHooks(hooks, 'Stop', isSessionEndCommand);
  if (moved.length === 0) return 0;
  const sessionEnd = Array.isArray(hooks.SessionEnd) ? (hooks.SessionEnd as LooseBlock[]) : [];
  if (!sessionEnd.flatMap(hookList).some((h) => isSessionEndCommand(h.command))) {
    sessionEnd.push({ hooks: [moved[0]] });
  }
  hooks.SessionEnd = sessionEnd;
  return moved.length;
}

const LEGACY_CLI = 'npx @claude-flow/cli@latest hooks'; // LEGACY-BRAND: old installs carry this

/** The exact POSIX and Windows commands early versions wrote for these events. */
const LEGACY_TEAM_COMMANDS: ReadonlySet<unknown> = new Set([
  `${LEGACY_CLI} teammate-idle --auto-assign true 2>/dev/null || true`,
  `${LEGACY_CLI} teammate-idle --auto-assign true 2>$null; exit 0`,
  `[ -n "$TASK_ID" ] && ${LEGACY_CLI} task-completed --task-id "$TASK_ID" --train-patterns true 2>/dev/null || true`,
  `if ($env:TASK_ID) { ${LEGACY_CLI} task-completed --task-id $env:TASK_ID --train-patterns true 2>$null }; exit 0`,
]);

/**
 * Remove the `TeammateIdle` / `TaskCompleted` hooks early moflo versions wrote.
 * Both are real Claude Code events, so only moflo's own retired commands go; a
 * consumer's hooks on those events are kept.
 */
export function removeLegacyTeamHooks(settings: Record<string, unknown>): number {
  const hooks = settings.hooks as Record<string, unknown> | undefined;
  if (!hooks || typeof hooks !== 'object') return 0;
  return ['TeammateIdle', 'TaskCompleted']
    .reduce((n, event) => n + extractHooks(hooks, event, (c) => LEGACY_TEAM_COMMANDS.has(c)).length, 0);
}

/** Told to the user once, by whichever upgrade path turns agent teams off. */
export const AGENT_TEAMS_NOTICE =
  'no longer turns on Claude Code agent teams (experimental), from your next session. To use them, set '
  + 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS to "1" under "env" in .claude/settings.local.json';

/**
 * Turn Claude Code's experimental agent teams off, once per project.
 *
 * moflo used to turn them on in every project, and not always in a way that can
 * be told apart from a user's own setting. So this runs once whatever it finds,
 * then records that it has. From then on the setting is the user's. An older
 * moflo can turn teams on again; the `agentTeams` block it writes gives it away.
 *
 * @returns `changed` when `settings` needs saving; `turnedOff` when agent teams were on.
 */
export function turnOffAgentTeamsOnce(
  settings: Record<string, unknown>,
): { changed: boolean; turnedOff: boolean } {
  const trees = [settings.moflo, settings.claudeFlow].filter(
    (t): t is Record<string, unknown> => t !== null && typeof t === 'object' && !Array.isArray(t),
  );
  const rewritten = trees.some((t) => 'agentTeams' in t);
  if (!rewritten && trees.some((t) => t.agentTeamsReset === true)) {
    return { changed: false, turnedOff: false };
  }

  for (const tree of trees) delete tree.agentTeams;
  // A new `moflo` tree would hide an existing `claudeFlow` one from its readers.
  if (trees.length === 0) trees.push((settings.moflo = {}) as Record<string, unknown>);
  trees[0].agentTeamsReset = true;

  const env = settings.env as Record<string, unknown> | null | undefined;
  const turnedOff = /^(1|true|yes|on)$/i.test(String(env?.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS ?? ''));
  if (turnedOff) delete env!.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
  return { changed: true, turnedOff };
}

/**
 * Describe un-migrated hook wiring without changing `settings`, for `flo doctor`.
 */
export function findStaleHookContract(settings: Record<string, unknown>): string[] {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  const copy = JSON.parse(JSON.stringify(hooks)) as Record<string, unknown>;
  const found: string[] = [];
  const moved = relocateSessionEndHook(copy);
  if (moved > 0) found.push('session-end runs after every reply (Stop) instead of at session end');
  const converted = convertMillisecondTimeouts(copy);
  if (converted > 0) found.push(`${converted} hook timeout(s) in milliseconds; Claude Code reads seconds`);
  return found;
}

export interface RewriteResult {
  /** The (mutated) settings */
  settings: Record<string, unknown>;
  /** Rule names that fired, with command counts */
  rewrites: Array<{ name: string; count: number }>;
}

/**
 * Apply HOOK_REWRITE_RULES to every hook command in `settings.hooks.*`.
 * Idempotent: a hook already at the `to` form won't match `from`.
 *
 * @returns The (potentially mutated) settings and a list of rewrites that fired.
 */
export function rewriteIncorrectHookWiring(
  settings: Record<string, unknown>,
): RewriteResult {
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>;
  const rewrites: Array<{ name: string; count: number }> = [];

  for (const rule of HOOK_REWRITE_RULES) {
    let count = 0;
    for (const eventName of Object.keys(hooks)) {
      const eventArray = hooks[eventName];
      if (!Array.isArray(eventArray)) continue;
      for (const block of eventArray as Array<Record<string, unknown>>) {
        const blockHooks = block?.hooks;
        if (!Array.isArray(blockHooks)) continue;
        for (const h of blockHooks as Array<Record<string, unknown>>) {
          if (typeof h?.command === 'string' && h.command.includes(rule.from)) {
            h.command = (h.command as string).split(rule.from).join(rule.to);
            count++;
          }
        }
      }
    }
    if (count > 0) rewrites.push({ name: rule.name, count });
  }

  for (const rule of MATCHER_REWRITE_RULES) {
    let count = 0;
    for (const eventName of Object.keys(hooks)) {
      const eventArray = hooks[eventName];
      if (!Array.isArray(eventArray)) continue;
      for (const block of eventArray as Array<Record<string, unknown>>) {
        if (block?.matcher !== rule.from) continue;
        const blockHooks = block?.hooks;
        if (!Array.isArray(blockHooks)) continue;
        const hasMatchingCmd = (blockHooks as Array<Record<string, unknown>>).some(
          (h) => typeof h?.command === 'string' && h.command.includes(rule.cmdContains),
        );
        if (!hasMatchingCmd) continue;
        block.matcher = rule.to;
        count++;
      }
    }
    if (count > 0) rewrites.push({ name: rule.name, count });
  }

  // After the command rewrites, so a command they just corrected is recognised.
  const moved = relocateSessionEndHook(hooks);
  if (moved > 0) rewrites.push({ name: 'session-end: Stop → SessionEnd', count: moved });
  const converted = convertMillisecondTimeouts(hooks);
  if (converted > 0) rewrites.push({ name: 'hook timeouts: milliseconds → seconds', count: converted });

  return { settings, rewrites };
}
