/**
 * CLAUDE.md Generator
 *
 * Generates ONLY the MoFlo section to inject into a project's CLAUDE.md.
 * This must be minimal — just enough for Claude to work with moflo.
 * All detailed docs live in .claude/guidance/moflo-core-guidance.md on consumer projects (synced from .claude/guidance/shipped/ inside node_modules/moflo).
 *
 * Principle: we are guests in the user's CLAUDE.md. Keep it small.
 */

import type { InitOptions, ClaudeMdTemplate } from './types.js';

const MARKER_START = '<!-- MOFLO:INJECTED:START -->';
const MARKER_END = '<!-- MOFLO:INJECTED:END -->';

// Legacy markers from earlier moflo versions — detected and replaced on re-injection.
// Single source of truth so moflo-init.ts and bin/setup-project.mjs stay in sync.
const LEGACY_MARKER_STARTS = [
  '<!-- MOFLO:START -->',
  '<!-- MOFLO:SUBAGENT-PROTOCOL:START -->',
] as const;
const LEGACY_MARKER_ENDS = [
  '<!-- MOFLO:END -->',
  '<!-- MOFLO:SUBAGENT-PROTOCOL:END -->',
] as const;

/**
 * The single moflo section injected into CLAUDE.md.
 *
 * This lands in EVERY consumer's CLAUDE.md and is read on every prompt, so it
 * is a running token cost, not a doc. Keep it terse: state the rule, then point
 * at moflo-core-guidance.md for the detail. Prefer cutting words over adding a
 * line — anything needing a paragraph belongs in guidance, not here.
 */
function mofloSection(): string {
  return `${MARKER_START}
## MoFlo — AI Agent Orchestration

### FIRST ACTION ON EVERY PROMPT — AND EVERY TOPIC CHANGE: Search Memory

Your first tool call MUST be \`mcp__moflo__memory_search\` — before any Glob/Grep/Read or read-like Bash (\`cat\`, \`grep\`, \`node -e\`). **Search again on every new subject, mid-prompt** — new symbol, area, subsystem, or sub-question. A long task is many searches, not one. Pick the namespace by question shape: \`code-map\` for "where is symbol X defined", \`tests\` for "what tests cover Y", \`patterns\` for "what's our pattern for Z", \`guidance\` for project rules, \`learnings\` for "did we hit this before". Pivot on the bare symbol/keyword (not a natural-language question), and judge a hit by its text, not by a fixed score. When the user says "remember this", call \`mcp__moflo__memory_store\` with namespace \`learnings\`.

### Traverse chunks, don't bulk-retrieve

Search results carry a compact \`navigation\` crumb (parentDoc, prev/next, chunkTitle). For adjacent/sibling/hierarchical context use \`mcp__moflo__memory_get_neighbors\`; for full chunk content use \`mcp__moflo__memory_retrieve\`; \`Read\` the source doc only via \`parentPath\` when truly needed. Full protocol + worked examples per namespace: \`.claude/guidance/moflo-memory-protocol.md\`.

### Gates

- **Blocking** (hook exits non-zero): memory search before Glob/Grep/guidance Read and before read-like Bash/PowerShell commands; tests + \`/flo-simplify\` + learnings + \`/verify\` before \`gh pr create\`; \`swarm_init\`/\`hive-mind_init\` before Agent under \`/fl -s|-h\`.
- **Advisory** (reminder only): \`TaskCreate\` before spawning the Agent tool, entries in ICON+[Role] format — see \`.claude/guidance/moflo-task-icons.md\`.
- **Not enforced**: re-searching after a mid-prompt topic change — no hook sees the pivot. Do it anyway.

### Tools

Prefer MCP (\`mcp__moflo__*\` — memory, swarm, agent, task, hooks, hive-mind, neural) over the CLI. CLI binaries: \`flo\` (main), \`flo-search\` (semantic search), \`flo doctor --fix\` (heal). Full catalog: \`.claude/guidance/moflo-core-guidance.md\`.

### After upgrading MoFlo

After \`npm install\` touches moflo, check \`.moflo/restart-pending.json\` — if present, surface its \`message\` field to the user verbatim, then delete the file. (Claude Code only loads new hooks/MCP/launcher at session start.)

### Monorepos

Moflo state lives at the monorepo root \`.moflo/\` — never run \`flo init\` inside a sub-workspace of an existing moflo project, or the MCP server and CLI silently bind to different daemons.

### Full Reference

- Universal agent rules (memory protocol, git/PR conventions, file org, build/test): \`.claude/guidance/moflo-agent-rules.md\`
- Fix small defects in the PR you are already in — don't file them: \`.claude/guidance/moflo-inline-fixes.md\`
- Subagent spawn protocol: \`.claude/guidance/moflo-subagents.md\`
- Task + swarm coordination: \`.claude/guidance/moflo-claude-swarm-cohesion.md\`
- CLI, hooks, swarm, memory, moflo.yaml: \`.claude/guidance/moflo-core-guidance.md\`
${MARKER_END}`;
}

// --- Public API ---

export { MARKER_START, MARKER_END, LEGACY_MARKER_STARTS, LEGACY_MARKER_ENDS };

/**
 * Generate the MoFlo section to inject into CLAUDE.md.
 *
 * Both parameters are accepted for backward compatibility but ignored — all
 * templates produce the same minimal injection and the options shape is no
 * longer consulted. Optional so callers from both the dev tree (TS) and the
 * dogfood launcher (plain JS) can invoke as `generateClaudeMd()` /
 * `generateClaudeMd({})` interchangeably.
 */
export function generateClaudeMd(_options?: Partial<InitOptions>, _template?: ClaudeMdTemplate): string {
  return mofloSection() + '\n';
}

/**
 * Generate minimal CLAUDE.md content (backward-compatible alias).
 */
export function generateMinimalClaudeMd(options: InitOptions): string {
  return generateClaudeMd(options, 'minimal');
}

/** Available template names for CLI wizard (kept for backward compat, all produce same output) */
export const CLAUDE_MD_TEMPLATES: Array<{ name: ClaudeMdTemplate; description: string }> = [
  { name: 'minimal', description: 'Recommended — memory search, gates, tools, upgrade hint (~22 lines injected)' },
  { name: 'standard', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'full', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'security', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'performance', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'solo', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
];

export default generateClaudeMd;
