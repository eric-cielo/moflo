/**
 * Migration of already-installed projects to Claude Code's hook contract:
 * timeouts are SECONDS, and session teardown belongs on SessionEnd, not Stop.
 */
import { describe, it, expect } from 'vitest';
import {
  HOOK_ENTRY_MAP,
  HOOK_TIMEOUT_SECONDS,
  findStaleHookContract,
  removeLegacyTeamHooks,
  repairHookWiring,
  rewriteIncorrectHookWiring,
} from '../../services/hook-wiring.js';
import { computeHookBlockDrift, getReferenceHookBlock } from '../../services/hook-block-hash.js';

type Hook = { type: string; command: string; timeout?: number };
type Tree = Record<string, Array<{ matcher?: string; hooks: Hook[] }>>;

const helper = (rest: string) => `node "$CLAUDE_PROJECT_DIR/.claude/helpers/${rest}`;
const SESSION_END = helper('hook-handler.cjs" session-end');
const CUSTOM = helper('my-own-gate.cjs"');

/** The current reference block, put back into the shape older moflo versions wrote. */
function legacyHooks(): Tree {
  const hooks = structuredClone(getReferenceHookBlock()) as Tree;
  const [ending] = hooks.SessionEnd[0].hooks;
  delete hooks.SessionEnd;
  hooks.Stop[0].hooks.unshift(ending);
  for (const h of all(hooks)) h.timeout = 3000;
  return hooks;
}
const all = (hooks: Tree): Hook[] => Object.values(hooks).flat().flatMap(b => b.hooks);
const commands = (hooks: Tree, event: string) => (hooks[event] ?? []).flatMap(b => b.hooks).map(h => h.command);

describe('hook contract migration', () => {
  it('brings a legacy install exactly to the current reference, without drift regeneration', () => {
    const settings = { hooks: legacyHooks() };
    const { rewrites } = rewriteIncorrectHookWiring(settings);
    repairHookWiring(settings);

    expect(rewrites.map(r => r.name)).toEqual([
      'session-end: Stop → SessionEnd', 'hook timeouts: milliseconds → seconds',
    ]);
    expect(computeHookBlockDrift(settings.hooks).drifted).toBe(false);
  });

  it('is idempotent', () => {
    const settings = { hooks: legacyHooks() };
    rewriteIncorrectHookWiring(settings);
    const once = JSON.stringify(settings);
    expect(rewriteIncorrectHookWiring(settings).rewrites).toEqual([]);
    expect(JSON.stringify(settings)).toBe(once);
  });

  it("leaves the consumer's own hooks and timeouts alone", () => {
    const own: Hook = { type: 'command', command: CUSTOM, timeout: 3000 };
    const hooks = legacyHooks();
    hooks.Stop[0].hooks.push(own);
    hooks.SessionEnd = [{ hooks: [{ ...own }] }];
    const settings = { hooks };
    rewriteIncorrectHookWiring(settings);

    expect(settings.hooks.Stop.flatMap(b => b.hooks)).toContainEqual(own);
    expect(settings.hooks.SessionEnd.flatMap(b => b.hooks)).toContainEqual(own);
    expect(commands(settings.hooks, 'SessionEnd')).toContain(SESSION_END);
  });

  it.each([
    [helper('hook-handler.cjs" session-end && ./backup.sh')],
    ['./before.sh; ' + SESSION_END],
    [helper('gate.cjs" check-before-pr | tee gate.log')],
  ])('never touches a moflo command the consumer extended: %s', (command) => {
    const mine = { hooks: [{ type: 'command', command, timeout: 1800 }] };
    const settings: { hooks: Tree } = { hooks: {
      Stop: [structuredClone(mine)],
      SessionEnd: [{ hooks: [{ type: 'command', command: SESSION_END, timeout: 30 }] }],
    } };
    expect(rewriteIncorrectHookWiring(settings).rewrites).toEqual([]);
    expect(settings.hooks.Stop).toEqual([mine]);
  });

  it('recognises the error-swallowing suffix older versions wrote', () => {
    const settings: { hooks: Tree } = { hooks: { Stop: [{ hooks: [
      { type: 'command', command: `${SESSION_END} 2>/dev/null || true`, timeout: 5000 }] }] } };
    rewriteIncorrectHookWiring(settings);
    expect(settings.hooks.Stop).toBeUndefined();
    expect(settings.hooks.SessionEnd[0].hooks[0].timeout).toBe(HOOK_TIMEOUT_SECONDS.sessionEnd);
  });

  it('keeps a timeout the consumer already set in seconds', () => {
    const settings = { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: helper('gate.cjs" x'), timeout: 45 }] }] } };
    expect(rewriteIncorrectHookWiring(settings).rewrites).toEqual([]);
    expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(45);
  });

  it('does not duplicate session-end, and drops a Stop block it empties', () => {
    const entry = () => ({ hooks: [{ type: 'command', command: SESSION_END, timeout: 5000 }] });
    const settings: { hooks: Tree } = { hooks: { Stop: [entry()], SessionEnd: [entry()] } };
    rewriteIncorrectHookWiring(settings);
    expect(settings.hooks.Stop).toBeUndefined();
    expect(commands(settings.hooks, 'SessionEnd')).toEqual([SESSION_END]);
  });

  it.each([[{}], [{ hooks: null }], [{ hooks: { Stop: null, PreToolUse: [null, {}, { hooks: [null, { timeout: 5000 }] }] } }]])(
    'tolerates malformed settings %#', (settings) => {
      expect(() => rewriteIncorrectHookWiring(settings as Record<string, unknown>)).not.toThrow();
      expect(() => findStaleHookContract(settings as Record<string, unknown>)).not.toThrow();
    });
});

describe('timeout values agree across the copies', () => {
  it('uses seconds everywhere in the reference block', () => {
    for (const h of all(getReferenceHookBlock() as Tree)) expect(h.timeout, h.command).toBeLessThan(1000);
  });

  it('HOOK_ENTRY_MAP matches the reference block', () => {
    const reference = new Map(all(getReferenceHookBlock() as Tree).map(h => [h.command, h.timeout]));
    for (const { hook } of Object.values(HOOK_ENTRY_MAP)) expect(hook.timeout, hook.command).toBe(reference.get(hook.command));
  });

  it('SessionEnd stays within the 60s Claude Code allows', () => {
    expect(HOOK_TIMEOUT_SECONDS.sessionEnd).toBeLessThanOrEqual(60);
  });
});

describe('findStaleHookContract', () => {
  it('reports a legacy install without modifying it, and is silent once migrated', () => {
    const settings = { hooks: legacyHooks() };
    const before = JSON.stringify(settings);
    expect(findStaleHookContract(settings)).toHaveLength(2);
    expect(JSON.stringify(settings)).toBe(before);
    rewriteIncorrectHookWiring(settings);
    expect(findStaleHookContract(settings)).toEqual([]);
  });
});

describe('removeLegacyTeamHooks', () => {
  it("removes moflo's retired commands and keeps the consumer's", () => {
    const own = { type: 'command', command: CUSTOM };
    const settings: { hooks: Tree } = { hooks: {
      TeammateIdle: [{ hooks: [{ type: 'command', command: 'npx @claude-flow/cli@latest hooks teammate-idle --auto-assign true 2>/dev/null || true' }] }],
      TaskCompleted: [{ hooks: [{ type: 'command', command: '[ -n "$TASK_ID" ] && npx @claude-flow/cli@latest hooks task-completed --task-id "$TASK_ID" --train-patterns true 2>/dev/null || true' }, own] }],
    } };
    expect(removeLegacyTeamHooks(settings)).toBe(2);
    expect(settings.hooks).toEqual({ TaskCompleted: [{ hooks: [own] }] });
  });
});
