/**
 * The model and agent selectors are retired (#1551). These tests prove two
 * things: old names explain themselves instead of failing, and nothing moflo
 * ships still offers or promises a choice it does not make.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgeRecordFeedback } from '../memory/memory-bridge.js';
import { hooksCommand } from '../commands/hooks.js';
import { routeCommand } from '../commands/route.js';
import { callMCPTool, hasTool, listMCPTools } from '../mcp-client.js';
import type { Command } from '../types.js';

vi.mock('../memory/memory-bridge.js', async (original) => ({
  ...(await original<typeof import('../memory/memory-bridge.js')>()),
  bridgeRecordFeedback: vi.fn(async () => ({ success: true, controller: 'test', updated: 3 })),
  bridgeRecordCausalEdge: vi.fn(async () => ({ success: true })),
}));

const REPO_ROOT = resolve(__dirname, '..', '..', '..');

const RETIRED_TOOLS = [
  'hooks_route', 'hooks_explain', 'hooks_model-route', 'hooks_model-outcome', 'hooks_model-stats',
  'moflodb_route', 'moflodb_semantic-route',
];
const RETIRED_HOOK_COMMANDS = ['route', 'route-task', 'explain', 'model-route', 'model-outcome', 'model-stats'];

afterEach(() => vi.restoreAllMocks());

describe('old names explain themselves', () => {
  it.each(RETIRED_TOOLS)('MCP tool %s returns the retired message', async (name) => {
    const old = { task: 'x', input: 'x', model: 'haiku', outcome: 'success' };
    const result = await callMCPTool<Record<string, unknown>>(name, old);
    expect(result).toEqual({
      success: false,
      retired: true,
      message: expect.stringMatching(/no longer chooses (models|agents)/),
    });
  });

  it('tells Claude not to call them', () => {
    const listed = listMCPTools().filter((t) => RETIRED_TOOLS.includes(t.name));
    expect(listed.map((t) => t.name).sort()).toEqual([...RETIRED_TOOLS].sort());
    for (const tool of listed) expect(tool.description).toMatch(/^Retired, do not call/);
  });

  it('keeps the coverage tools, which share the word "route"', () => {
    for (const name of ['hooks_coverage-route', 'hooks_coverage-suggest', 'hooks_coverage-gaps']) {
      expect(hasTool(name), name).toBe(true);
      expect(RETIRED_TOOLS).not.toContain(name);
    }
  });

  const retiredCommands: Array<[string, Command | undefined]> = [
    ['route', routeCommand],
    ...RETIRED_HOOK_COMMANDS.map((n): [string, Command | undefined] => [
      `hooks ${n}`, hooksCommand.subcommands?.find((c) => c.name === n),
    ]),
  ];

  // Exit 0 and a silent stdout: a prompt hook may still run one of these, and
  // its stdout becomes Claude's context.
  it.each(retiredCommands)('flo %s says so on stderr only, and succeeds', async (_name, command) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockReturnValue(undefined);

    expect(command?.hidden).toBe(true);
    const result = await command!.action!({ args: [], flags: { _: [] }, cwd: REPO_ROOT, interactive: false });

    expect(result).toMatchObject({ success: true });
    expect(stderr.mock.calls.flat().join('')).toMatch(/is retired.*no longer chooses/);
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

describe('the hooks that stay make no choice', () => {
  it.each(['fix typo', 'architect a complex authentication system'])(
    'pre-task only describes the task: %s',
    async (description) => {
      const result = await callMCPTool<Record<string, unknown>>('hooks_pre-task', { taskId: 't1', description });
      expect(result).toMatchObject({ taskId: 't1', description, complexity: expect.any(String) });
      expect(result).not.toHaveProperty('suggestedAgents');
      expect(result).not.toHaveProperty('modelRouting');
      expect(JSON.stringify(result)).not.toMatch(/primary agent|haiku|sonnet|opus|agent.booster/i);
    },
  );

  it('pre-edit suggests no agents', async () => {
    const result = await callMCPTool<Record<string, unknown>>('hooks_pre-edit', { filePath: 'src/a.ts' });
    expect(JSON.stringify(result)).not.toMatch(/agent/i);
  });

  it('post-task reports the updates it made, not a made-up count', async () => {
    const run = async () =>
      (await callMCPTool<{ learningUpdates: Record<string, unknown> }>('hooks_post-task', {
        taskId: 't1', success: true, agent: 'coder', task: 'implement a feature',
      })).learningUpdates;

    expect(await run()).toMatchObject({ patternsUpdated: 3, newPatterns: 0 });
    vi.mocked(bridgeRecordFeedback).mockRejectedValueOnce(new Error('no memory database'));
    expect(await run()).toMatchObject({ patternsUpdated: 0, newPatterns: 0 });
  });
});

function markdownUnder(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: 'utf-8' })
    .filter((f) => f.endsWith('.md'))
    .map((f) => join(dir, f));
}

describe('what moflo ships matches', () => {
  it('no README, guide, skill or agent offers a retired tool, command or setting', () => {
    const shipped = [
      'README.md',
      ...markdownUnder('.claude/guidance/shipped'),
      ...markdownUnder('.claude/skills'),
      ...markdownUnder('.claude/agents'),
    ];
    const retired = new RegExp(
      [
        ...RETIRED_TOOLS.map((n) => `\\b${n}\\b`),
        `flo hooks (${RETIRED_HOOK_COMMANDS.join('|')})\\b(?!-)`,
        'flo route\\b',
        '^model_routing:',
        '^models:',
        'learned routing',
        'semantic routing',
        'model router',
        'routed agent',
        'routes (a |the )?tasks? to',
        'recommends? (the|an) (optimal|right|best) agent',
      ].join('|'),
      'im',
    );
    const offenders = shipped
      .map((f) => [f, readFileSync(join(REPO_ROOT, f), 'utf-8').match(retired)?.[0]])
      .filter(([, hit]) => hit);
    expect(offenders).toEqual([]);
  });

  // Claude chooses an agent by description alone, so each one must say when to
  // use it, and no two may read the same.
  it('every agent description says when to use it and is unique', () => {
    const descriptions = new Map<string, string>();
    for (const file of markdownUnder('.claude/agents')) {
      const text = readFileSync(join(REPO_ROOT, file), 'utf-8').replace(/\r\n/g, '\n');
      const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
      if (!frontmatter) continue; // companion file, not an agent
      const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1] ?? '';
      expect(description, `${file} must say when to use the agent`).toMatch(/\bUse (for|before|after|when)\b/);
      expect(descriptions.get(description), `${file} repeats another agent`).toBeUndefined();
      descriptions.set(description, file);
    }
    expect(descriptions.size).toBeGreaterThan(10);
  });
});
