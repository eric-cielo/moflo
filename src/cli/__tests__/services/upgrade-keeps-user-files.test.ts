/** `flo init` and `flo init upgrade` never lose the user's settings or files moflo still ships. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeUpgrade } from '../../init/executor.js';
import { initMoflo } from '../../init/moflo-init.js';

const TEAMS = 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS';

describe('flo init upgrade and the install manifest', () => {
  let dir: string;
  const at = (rel: string) => path.join(dir, ...rel.split('/'));
  const write = (rel: string, value: unknown) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), typeof value === 'string' ? value : JSON.stringify(value));
  };
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moflo-manifest-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('leaves the list session start wrote, and every file on it, alone', async () => {
    const listed = ['.claude/agents/core/coder.md', '.claude/guidance/moflo-core-guidance.md', '.claude/skills/fl/SKILL.md'];
    for (const rel of listed) write(rel, 'shipped');
    const manifest = listed.map((rel) => ({ path: rel, size: 7 }));
    write('.moflo/installed-files.json', manifest);
    const result = await executeUpgrade(dir);
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    for (const rel of listed) expect(fs.existsSync(at(rel)), rel).toBe(true);
    expect(JSON.parse(fs.readFileSync(at('.moflo/installed-files.json'), 'utf-8'))).toEqual(manifest);
  });

  it('does not list settings.json, so session start cannot delete it as retired', async () => {
    write('.claude/settings.json', {});
    await executeUpgrade(dir);
    const manifest: string[] = JSON.parse(fs.readFileSync(at('.moflo/installed-files.json'), 'utf-8'));
    expect(manifest.length).toBeGreaterThan(0);
    expect(manifest.filter((p) => p.includes('settings') || p.startsWith('.moflo/'))).toEqual([]);
  });

  it('keeps a settings.json it cannot parse', async () => {
    write('.claude/settings.json', '{ "mine": true, }');
    write('.moflo/installed-files.json', ['.claude/settings.json']);
    await executeUpgrade(dir);
    expect(fs.readFileSync(at('.claude/settings.json'), 'utf-8')).toBe('{ "mine": true, }');
  });

  it('carries over choices made only under claudeFlow when both names exist', async () => {
    write('.claude/settings.json', {
      env: { [TEAMS]: '1' },
      claudeFlow: { agentTeamsReset: true, daemon: { autoStart: false } },
      moflo: { hooks: { locked: true } },
    });
    await executeUpgrade(dir);
    const settings = JSON.parse(fs.readFileSync(at('.claude/settings.json'), 'utf-8'));
    expect(settings.moflo).toMatchObject({ agentTeamsReset: true, daemon: { autoStart: false }, hooks: { locked: true } });
    expect(settings.claudeFlow).toBeUndefined();
    expect(settings.env[TEAMS]).toBe('1');
  });

  it('flo init turns teams off even when the hooks are locked, and leaves the hooks alone', async () => {
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] };
    write('.claude/settings.json', { env: { [TEAMS]: '1' }, hooks, moflo: { hooks: { locked: true } } });
    const result = await initMoflo({ projectRoot: dir });
    const settings = JSON.parse(fs.readFileSync(at('.claude/settings.json'), 'utf-8'));
    expect(settings.env[TEAMS]).toBeUndefined();
    expect(settings.hooks).toEqual(hooks);
    expect(result.steps.find((s) => s.name === '.claude/settings.json')?.detail).toContain('no longer turns on');
  });
});
