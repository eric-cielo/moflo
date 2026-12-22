/**
 * Commands that no longer do anything (#1551) — the CLI side of
 * `mcp-tools/retired-tools.ts`.
 *
 * They exit 0 and write to stderr: a project may still have one wired as a
 * prompt hook, where a non-zero exit is reported on every prompt and stdout is
 * added to Claude's context.
 */

import type { Command } from '../types.js';

export function retiredCommand(name: string, message: string): Command {
  return {
    name,
    description: `Retired. ${message}`,
    hidden: true,
    action: async () => {
      process.stderr.write(`[moflo] "${name}" is retired. ${message}\n`);
      return { success: true, data: { retired: true, message } };
    },
  };
}
