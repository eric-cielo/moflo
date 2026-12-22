/**
 * MCP tools that no longer do anything (#1551).
 *
 * moflo used to suggest a model and an agent for each task. Nothing acted on the
 * answers, so the selectors are gone: agents use the model the user chose in
 * Claude, and Claude picks agents from their descriptions.
 *
 * The names stay registered for a release or two so an older skill, script or
 * permission rule gets an explanation instead of "tool not found". To drop one,
 * delete its row.
 *
 * Kept as a map rather than `name: '…'` literals on purpose: the drift guard in
 * `mcp-tools-drift-guard.test.ts` reads those literals as live tools, and no
 * skill or guide may point at a retired one.
 */

import type { MCPTool } from './types.js';

export const MODEL_SELECTOR_RETIRED =
  'moflo no longer chooses models. Agents use the model you chose in Claude, unless you name another one.';
export const AGENT_SELECTOR_RETIRED =
  'moflo no longer chooses agents. Claude picks one from the agent descriptions, or you can name one.';

const RETIRED_TOOLS: Readonly<Record<string, string>> = {
  'hooks_route': AGENT_SELECTOR_RETIRED,
  'hooks_explain': AGENT_SELECTOR_RETIRED,
  'hooks_model-route': MODEL_SELECTOR_RETIRED,
  'hooks_model-outcome': MODEL_SELECTOR_RETIRED,
  'hooks_model-stats': MODEL_SELECTOR_RETIRED,
  'moflodb_route': AGENT_SELECTOR_RETIRED,
  'moflodb_semantic-route': AGENT_SELECTOR_RETIRED,
};

export const retiredTools: MCPTool[] = Object.entries(RETIRED_TOOLS).map(([name, message]) => ({
  name,
  description: `Retired, do not call. ${message}`,
  category: 'retired',
  inputSchema: { type: 'object', properties: {} },
  handler: async () => ({ success: false, retired: true, message }),
}));
