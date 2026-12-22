/**
 * Settings.json Generator
 * Creates .claude/settings.json with V3-optimized hook configurations
 */

import type { InitOptions, HooksConfig, PlatformInfo } from './types.js';
import { detectPlatform } from './types.js';
import { HOOK_TIMEOUT_SECONDS } from '../services/hook-wiring.js';

/**
 * Generate the complete settings.json content
 */
export function generateSettings(options: InitOptions): object {
  const settings: Record<string, unknown> = {};

  // Add hooks if enabled
  if (options.components.settings) {
    settings.hooks = generateHooksConfig(options.hooks);
  }

  // statusLine is always included — it's core infrastructure, not optional.
  // The helper script (statusline.cjs) is synced by session-start-launcher,
  // so the config must always be present for it to appear in Claude Code.
  settings.statusLine = generateStatusLineConfig(options);

  // Add permissions — broad allow, minimal deny for secrets
  settings.permissions = {
    allow: [
      'Bash(*)',
      // Bare names, not `Tool(*)` — Claude Code now scopes `(*)` to the working
      // directories and warns at launch (#1537, see normalizeLegacyFileToolRules).
      'Read',
      'Edit',
      'Write',
      'MultiEdit(*)',
      'Glob',
      'Grep',
      // Approve every moflo MCP tool. Claude Code does NOT support wildcards in
      // MCP permission rules — the bare `mcp__<server>` prefix is the canonical
      // "all tools from this server" form. The prior `mcp__moflo__:*` matched no
      // real tool name, so every mcp__moflo__ call fell through to a prompt.
      'mcp__moflo',
    ],
    deny: [
      'Read(./.env)',
      'Read(./.env.*)',
    ],
  };

  // #1398 — no attribution block. moflo used to write a `Co-Authored-By` trailer
  // and a "Generated with moflo" PR banner into every consumer's settings.json.
  // Nothing ever read the key (the /flo skill hardcoded the literal instead), and
  // stamping a tool's identity into someone else's permanent git history is not
  // moflo's call to make. Do not reintroduce — see issue #1398.

  // Note: Claude Code expects 'model' to be a string, not an object
  // Model preferences are stored in moflo settings instead
  // settings.model = 'sonnet'; // Uncomment if you want to set a default model

  // Add Agent Teams configuration (experimental feature)
  settings.env = {
    // Enable Claude Code Agent Teams for multi-agent coordination
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
    // moflo-specific environment (#1209 — emit MOFLO_*; readers still accept
    // the pre-rebrand CLAUDE_FLOW_* names as a fallback via env-compat.ts)
    MOFLO_V3_ENABLED: 'true',
    MOFLO_HOOKS_ENABLED: 'true',
  };

  // Detect platform for platform-aware configuration
  const platform = detectPlatform();

  // Add V3-specific settings (#1209 — canonical `moflo.*` tree; the pre-rebrand
  // `claudeFlow.*` tree is still read as a fallback by hook-block-hash + the
  // upgrade merge for consumers who haven't re-run init yet)
  settings.moflo = {
    version: '3.0.0',
    enabled: true,
    platform: {
      os: platform.os,
      arch: platform.arch,
      shell: platform.shell,
    },
    modelPreferences: {
      default: 'opus',
      routing: 'haiku',
    },
    agentTeams: {
      enabled: true,
      teammateMode: 'auto', // 'auto' | 'in-process' | 'tmux'
      taskListEnabled: true,
      mailboxEnabled: true, // Uses MessageStore for persistent cross-process messaging
      coordination: {
        autoAssignOnIdle: true,       // Auto-assign pending tasks when teammate is idle
        trainPatternsOnComplete: true, // Train neural patterns when tasks complete
        notifyLeadOnComplete: true,   // Notify team lead when tasks complete
        sharedMemoryNamespace: 'agent-teams', // Memory namespace for team coordination
      },
      hooks: {
        teammateIdle: {
          enabled: true,
          autoAssign: true,
          checkTaskList: true,
        },
        taskCompleted: {
          enabled: true,
          trainPatterns: true,
          notifyLead: true,
        },
      },
    },
    swarm: {
      topology: options.runtime.topology,
      maxAgents: options.runtime.maxAgents,
    },
    memory: {
      backend: options.runtime.memoryBackend,
      enableHNSW: options.runtime.enableHNSW,
      learningBridge: { enabled: options.runtime.enableLearningBridge ?? true },
      memoryGraph: { enabled: options.runtime.enableMemoryGraph ?? true },
      agentScopes: { enabled: options.runtime.enableAgentScopes ?? true },
    },
    neural: {
      enabled: options.runtime.enableNeural,
    },
    daemon: {
      autoStart: true,
      // Note: this list is documentation for the user — the daemon's actual
      // worker registry lives in src/cli/services/worker-daemon.ts
      // DEFAULT_WORKERS. The `audit`/`predict`/`document` workers were
      // removed in #970 (no surfacing layer for findings + dashboard
      // pollution). The `optimize`/`testgaps` workers were removed in #1258 —
      // they were default-on billed `claude --print` loops with no
      // change-detection whose reports were never surfaced; their capability
      // moved to the ad-hoc `/quicken` + `/ward` skills. Restore any of these
      // as opt-in one-shots if their value is ever re-established.
      workers: [
        'map',           // Codebase mapping (local, free)
        'consolidate',   // Memory consolidation (local, free)
        'ultralearn',    // Deep knowledge acquisition (manual trigger)
        'deepdive',      // Deep code analysis (manual trigger)
        'refactor',      // Refactoring suggestions (manual trigger)
        'benchmark',     // Performance benchmarking (manual trigger)
      ],
      schedules: {
        consolidate: { interval: '2h', priority: 'low' },
        deepdive: { interval: '4h', priority: 'normal', triggers: ['complex-change'] },
        ultralearn: { interval: '1h', priority: 'normal' },
      },
    },
    learning: {
      enabled: true,
      autoTrain: true,
      patterns: ['coordination', 'optimization', 'prediction'],
      retention: {
        shortTerm: '24h',
        longTerm: '30d',
      },
    },
    adr: {
      autoGenerate: true,
      directory: 'docs/adr',
      template: 'madr',
    },
    ddd: {
      trackDomains: true,
      validateBoundedContexts: true,
      directory: '/docs/ddd',
    },
    security: {
      autoScan: true,
      scanOnEdit: true,
      cveCheck: true,
      threatModel: true,
    },
  };

  return settings;
}

/**
 * Build a hook command.
 * Claude Code always executes hooks in a bash shell (even on Windows),
 * so we must NOT wrap with `cmd /c` — doing so causes bash to mangle
 * the command (e.g. `node` becomes `ode`).
 */
function hookCmd(script: string, subcommand: string): string {
  return `node ${script} ${subcommand}`.trim();
}

/**
 * Build a hook command for ESM scripts (.mjs).
 */
function hookCmdEsm(script: string, subcommand: string): string {
  return `node ${script} ${subcommand}`.trim();
}

/** Shorthand for CJS hook-handler commands */
function hookHandlerCmd(subcommand: string): string {
  return hookCmd('"$CLAUDE_PROJECT_DIR/.claude/helpers/hook-handler.cjs"', subcommand);
}

/** Shorthand for ESM auto-memory-hook commands */
function autoMemoryCmd(subcommand: string): string {
  return hookCmdEsm('"$CLAUDE_PROJECT_DIR/.claude/helpers/auto-memory-hook.mjs"', subcommand);
}

/** Shorthand for the ESM session-continuity capture command (#1185). Lives in
 *  .claude/scripts/ (a synced scriptFile), beside its ./lib/ helpers. */
function continuityCmd(subcommand: string): string {
  return hookCmdEsm('"$CLAUDE_PROJECT_DIR/.claude/scripts/session-continuity.mjs"', subcommand);
}

/** Shorthand for the ESM auto-meditate capture command (#1198). Default-ON
 *  (the script no-ops only when auto_meditate.enabled is false). Lives in
 *  .claude/scripts/ beside its ./lib/ helpers. */
function meditateCaptureCmd(subcommand: string): string {
  return hookCmdEsm('"$CLAUDE_PROJECT_DIR/.claude/scripts/meditate-capture.mjs"', subcommand);
}

/** Shorthand for gate commands (lightweight JSON state checks) */
function gateCmd(subcommand: string): string {
  return hookCmd('"$CLAUDE_PROJECT_DIR/.claude/helpers/gate.cjs"', subcommand);
}

/** Gate hook wrapper — reads stdin JSON for tool input, uses exit code 2 for blocking */
function gateHookCmd(subcommand: string): string {
  return hookCmdEsm('"$CLAUDE_PROJECT_DIR/.claude/helpers/gate-hook.mjs"', subcommand);
}

/** Prompt hook — reads stdin JSON for user prompt, classifies namespace */
function promptHookCmd(): string {
  return `node "$CLAUDE_PROJECT_DIR/.claude/helpers/prompt-hook.mjs"`;
}

/**
 * Generate statusLine configuration for Claude Code
 * Uses local helper script for cross-platform compatibility (no npx cold-start)
 */
function generateStatusLineConfig(_options: InitOptions): object {
  // Claude Code pipes JSON session data to the script via stdin.
  // Valid fields: type, command, padding (optional).
  // The script runs after each assistant message (debounced 300ms).
  // NOTE: statusline must NOT use `cmd /c` — Claude Code manages its stdin
  // directly for statusline commands, and `cmd /c` blocks stdin forwarding.
  return {
    type: 'command',
    command: `node "$CLAUDE_PROJECT_DIR/.claude/helpers/statusline.cjs"`,
  };
}

/**
 * Generate hooks configuration
 * All hooks use direct node invocation via lightweight helper scripts
 * (gate.cjs, gate-hook.mjs, hook-handler.cjs) instead of `npx flo` to avoid spawning
 * a full CLI process on every tool call.
 */
function generateHooksConfig(config: HooksConfig): object {
  const hooks: Record<string, unknown[]> = {};

  // PreToolUse — gates and validation before tool execution
  if (config.preToolUse) {
    hooks.PreToolUse = [
      {
        matcher: '^(Write|Edit|MultiEdit)$',
        hooks: [
          // #1297 — SDD implement gate: block source edits until spec+plan are
          // reviewed, when the run is armed for SDD. No-op for non-SDD runs.
          { type: 'command', command: gateHookCmd('check-before-implement'), timeout: HOOK_TIMEOUT_SECONDS.default },
          { type: 'command', command: hookHandlerCmd('post-edit'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      {
        matcher: '^(Glob|Grep)$',
        hooks: [{ type: 'command', command: gateHookCmd('check-before-scan'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
      {
        matcher: '^Read$',
        hooks: [{ type: 'command', command: gateHookCmd('check-before-read'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
      {
        // #1171 — widened from `^Bash$` to also cover the dedicated `PowerShell`
        // tool that Claude Code exposes on Windows. Without this, PS-tool calls
        // route around every Bash-anchored gate (dangerous-command, pr, memory).
        matcher: '^(Bash|PowerShell)$',
        hooks: [
          { type: 'command', command: gateHookCmd('check-dangerous-command'), timeout: HOOK_TIMEOUT_SECONDS.default },
          { type: 'command', command: gateHookCmd('check-before-pr'), timeout: HOOK_TIMEOUT_SECONDS.default },
          // Story #1274 (Epic #1269) + #1294 — verify-before-done. On by default
          // (#1294); disable with `gates: verify_before_done: false`. Gates
          // `gh pr create` like check-before-pr, so both live on this Bash/PowerShell block.
          { type: 'command', command: gateHookCmd('check-before-done'), timeout: HOOK_TIMEOUT_SECONDS.default },
          // #1132 — moved from PostToolUse so process.exit(2) actually blocks
          // read-like shell commands that bypass the Read/Glob/Grep gates.
          // Name kept for backwards compat; covers PowerShell readers too.
          { type: 'command', command: gateHookCmd('check-bash-memory'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      // #931 — TaskCreate REMINDER + namespace hint moved here from
      // UserPromptSubmit. They only matter when Claude is about to spawn an
      // Agent; emitting per-prompt cost ~90 tokens × every prompt × every
      // consumer. Advisory only — never blocks. Routed through gate-hook.mjs
      // so Claude Code's session_id is forwarded as HOOK_SESSION_ID — the
      // namespace hint emission tracks per-actor (mirror of #879's fix for
      // record-memory-searched), so subagents that spawn their own agents
      // still get the hint on their first check.
      {
        matcher: '^Agent$',
        hooks: [{ type: 'command', command: gateHookCmd('check-before-agent'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
    ];
  }

  // PostToolUse — record outcomes for learning
  if (config.postToolUse) {
    hooks.PostToolUse = [
      {
        matcher: '^(Write|Edit|MultiEdit)$',
        hooks: [
          { type: 'command', command: hookHandlerCmd('post-edit'), timeout: HOOK_TIMEOUT_SECONDS.default },
          { type: 'command', command: gateHookCmd('reset-edit-gates'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      {
        matcher: '^Agent$',
        hooks: [{ type: 'command', command: hookHandlerCmd('post-task'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
      {
        // TaskCreate PostToolUse only fires in some Claude Code versions.
        // The prompt-reminder handles the common case.
        matcher: '^TaskCreate$',
        hooks: [{ type: 'command', command: gateCmd('record-task-created'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
      {
        // #1171 — widened to cover the `PowerShell` tool so PS-invoked
        // `npm test` / `pytest` etc. credit the testing gate the same as Bash.
        matcher: '^(Bash|PowerShell)$',
        hooks: [
          // #1132 — check-bash-memory moved to PreToolUse (above).
          { type: 'command', command: gateHookCmd('record-test-run'), timeout: HOOK_TIMEOUT_SECONDS.default },
          // #1338 follow-up — CLI half of the #952 swarm/hive init recorders.
          // PostToolUse deliberately: it does not fire on a non-zero exit
          // (#1322), so only an init that actually succeeded credits the gate.
          //
          // Cost: a 6th gate spawn on the Bash path (~30ms), on top of the 4
          // PreToolUse + 1 PostToolUse already there. Folding it into
          // record-test-run would save that spawn but make the case name lie
          // AND make `flo swarm init` emit record-test-run's "no-op" crumb, so
          // the separate, honestly-named hook wins. The handler early-rejects
          // on two regexes, so the added work per Bash call is negligible.
          { type: 'command', command: gateHookCmd('record-bash-swarm-init'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      {
        matcher: '^Skill$',
        hooks: [
          { type: 'command', command: gateHookCmd('record-skill-run'), timeout: HOOK_TIMEOUT_SECONDS.default },
          // Story #1274 — credit the native /verify skill run for the verify-before-done gate.
          { type: 'command', command: gateHookCmd('record-verify-run'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      {
        // Anchored alternation — Claude Code anchors hook matchers (`^…$` semantics),
        // so a bare `mcp__moflo__memory_` never matches any real MCP tool name and the
        // hook silently no-ops (#929 regression). Listing the explicit suffixes keeps
        // the matcher narrow while still catching every memory_* tool we ship.
        // Use gateHookCmd (not gateCmd) so the wrapper forwards Claude Code's session_id
        // as HOOK_SESSION_ID — record-memory-searched needs this to mark the per-actor
        // map (memorySearchedBy[sid]) that check-before-read consults under #838's
        // per-actor gating. Without it, the legacy boolean is set but the per-actor map
        // stays empty, and the gate blocks every Read forever within the turn (#879).
        matcher: '^mcp__moflo__memory_(search|retrieve|list|stats|store)$',
        hooks: [{ type: 'command', command: gateHookCmd('record-memory-searched'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
      // #1331 — no `^TaskUpdate$` block. `check-task-transition` is a no-op
      // (see the case in gate.cjs), so wiring it spawned gate-hook.mjs + gate.cjs
      // on every TaskUpdate in every consumer to do nothing. The gate case is
      // retained for consumers whose settings.json still references it; the
      // wiring is not. Do not re-add it here without also re-adding it to
      // hook-block-hash.ts and hook-wiring.ts, or the three copies drift.
      {
        matcher: '^mcp__moflo__memory_store$',
        hooks: [
          { type: 'command', command: gateCmd('record-learnings-stored'), timeout: HOOK_TIMEOUT_SECONDS.default },
          // #1332 — capture /verify's structured verdict so check-before-done
          // can gate on the outcome rather than on attendance. Must route via
          // gateHookCmd, not gateCmd: the TOOL_INPUT_* env vars this reads are
          // built by gate-hook.mjs from the hook's stdin payload, so a direct
          // gate.cjs invocation would see no key and no metadata.
          { type: 'command', command: gateHookCmd('record-verify-outcome'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      {
        // #952 — when /fl is invoked with -s/--swarm, the gate blocks Agent
        // spawns until mcp__moflo__swarm_init runs. Record the call here so
        // the hard block in check-before-agent passes for legitimate /fl runs.
        matcher: '^mcp__moflo__swarm_init$',
        hooks: [{ type: 'command', command: gateCmd('record-swarm-init'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
      {
        // #952 — symmetric record for /fl -h/--hive runs.
        matcher: '^mcp__moflo__hive-mind_init$',
        hooks: [{ type: 'command', command: gateCmd('record-hive-init'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
    ];
  }

  // UserPromptSubmit — per-prompt state reset + Context warnings.
  // Two separate hook entries (not chained) so an exception in prompt-hook.mjs
  // doesn't skip the reset. The first hook runs prompt-hook.mjs which invokes
  // gate.cjs `prompt-reminder` (full reset + interactionCount + Context
  // warnings). The second hook runs `prompt-state-reset` — a defensive
  // safety-net that re-applies the idempotent state reset (memorySearched,
  // memorySearchedBy, memoryRequired, lastNamespaceHint) without
  // double-incrementing interactionCount or duplicating any user-visible
  // emission (#931).
  if (config.userPromptSubmit) {
    hooks.UserPromptSubmit = [
      {
        hooks: [
          { type: 'command', command: promptHookCmd(), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      {
        hooks: [
          { type: 'command', command: gateHookCmd('prompt-state-reset'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
      // #1198 — auto-meditate Stage 1 (detect). Default-ON; injects an
      // answer-first capture directive only on a strong signal + within limits.
      {
        hooks: [
          { type: 'command', command: meditateCaptureCmd('meditate-detect'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
    ];
  }

  // SubagentStart — inject directive for subagents to read guidance protocol
  hooks.SubagentStart = [
    {
      hooks: [
        {
          type: 'command',
          command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/subagent-start.cjs"',
          timeout: HOOK_TIMEOUT_SECONDS.default,
        },
        {
          type: 'command',
          command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/agent-tracker.cjs" record-agent-start',
          timeout: HOOK_TIMEOUT_SECONDS.default,
        },
      ],
    },
  ];

  // SubagentStop — record that an agent finished, for swarm_status
  hooks.SubagentStop = [
    {
      hooks: [
        {
          type: 'command',
          command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/agent-tracker.cjs" record-agent-stop',
          timeout: HOOK_TIMEOUT_SECONDS.default,
        },
      ],
    },
  ];

  // SessionStart — launch daemon, indexers, pretrain via session-start-launcher
  if (config.sessionStart) {
    hooks.SessionStart = [
      {
        hooks: [
          {
            type: 'command',
            command: 'node "$CLAUDE_PROJECT_DIR/.claude/scripts/session-start-launcher.mjs"',
            timeout: HOOK_TIMEOUT_SECONDS.launcher,
          },
          {
            type: 'command',
            command: autoMemoryCmd('import'),
            timeout: HOOK_TIMEOUT_SECONDS.autoMemory,
          },
        ],
      },
    ];
  }

  // Stop — sync auto memory + capture continuity digest (#1185)
  if (config.stop) {
    hooks.Stop = [
      {
        hooks: [
          { type: 'command', command: autoMemoryCmd('sync'), timeout: HOOK_TIMEOUT_SECONDS.autoMemory },
          { type: 'command', command: continuityCmd('capture'), timeout: HOOK_TIMEOUT_SECONDS.default },
          // #1198 — auto-meditate Stage 1 (scrape). Default-ON; harvests
          // <meditate-capture> tags from the assistant turn into the ledger.
          { type: 'command', command: meditateCaptureCmd('meditate-scrape'), timeout: HOOK_TIMEOUT_SECONDS.default },
        ],
      },
    ];
  }

  // SessionEnd — stop tracked background processes. Not on Stop: Stop fires after
  // every reply, which killed background indexing mid-session.
  if (config.stop) {
    hooks.SessionEnd = [
      {
        hooks: [
          { type: 'command', command: hookHandlerCmd('session-end'), timeout: HOOK_TIMEOUT_SECONDS.sessionEnd },
        ],
      },
    ];
  }

  // PreCompact — guidance before context window compaction
  if (config.preCompact) {
    hooks.PreCompact = [
      {
        hooks: [{ type: 'command', command: gateCmd('compact-guidance'), timeout: HOOK_TIMEOUT_SECONDS.default }],
      },
    ];
  }

  // Notification — capture notifications for logging
  if (config.notification) {
    hooks.Notification = [
      {
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('notification'),
            timeout: HOOK_TIMEOUT_SECONDS.default,
          },
        ],
      },
    ];
  }

  // moflo wires nothing on TeammateIdle / TaskCompleted. Both are valid Claude Code
  // events, so a consumer's own hooks there must be left alone.

  return hooks;
}

/**
 * Generate settings.json as formatted string
 */
export function generateSettingsJson(options: InitOptions): string {
  const settings = generateSettings(options);
  return JSON.stringify(settings, null, 2);
}
