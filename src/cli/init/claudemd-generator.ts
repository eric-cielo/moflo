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

Your first tool call MUST be \`mcp__moflo__memory_search\`, before any Glob/Grep/Read or read-like Bash/PowerShell (\`cat\`, \`grep\`, \`node -e\`). Search again on every new symbol, area, or sub-question: no hook sees a topic change, so that one is on you.

- Search several namespaces in one call: \`namespaces: ["guidance", "patterns", "learnings"]\`. Add \`code-map\` to find where code lives, \`tests\` to find coverage.
- Query the bare symbol or keyword, not a question. Judge a hit by its text, not its score.
- For context around a chunk, pass \`expand: "neighbors"\` in the same call, or \`memory_get_neighbors\` for a hit you already have. NEVER \`memory_retrieve\` every hit; \`Read\` the source doc only when that is not enough. Protocol: \`.claude/guidance/moflo-memory-protocol.md\`
- When the user says "remember this", call \`mcp__moflo__memory_store\` with namespace \`learnings\`.

### Working rules

- **Blocking**: before \`gh pr create\`, run tests → \`/flo-simplify\` → \`/verify\`, with learnings stored. Under \`/fl -s|-h\`, call \`swarm_init\`/\`hive-mind_init\` before spawning agents.
- **Advisory**: \`TaskCreate\` before every Agent tool call, in ICON+[Role] format: \`.claude/guidance/moflo-task-icons.md\`
- Fix small defects in the PR you are already in; don't file them: \`.claude/guidance/moflo-inline-fixes.md\`
- Prefer MCP tools (\`mcp__moflo__*\`) over the \`flo\` CLI. \`flo doctor --fix\` repairs the setup.
- Monorepos: state lives in the root \`.moflo/\`. Never run \`flo init\` in a sub-workspace, or the MCP server and CLI bind to different daemons.

Full reference: \`.claude/guidance/moflo-core-guidance.md\`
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
  { name: 'minimal', description: 'Recommended — memory search, gates, working rules (~22 lines injected)' },
  { name: 'standard', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'full', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'security', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'performance', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
  { name: 'solo', description: 'Same as minimal (detailed docs in .claude/guidance/moflo-core-guidance.md)' },
];

export default generateClaudeMd;
