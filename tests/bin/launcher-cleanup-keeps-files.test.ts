/** Session start removes files moflo retired, and nothing else on its list. */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BIN = resolve(__dirname, '../../bin');
const RETIRED = '.claude/agents/retired.md';
const SCRIPT = '.claude/scripts/hooks.mjs';
const HELPER = '.claude/helpers/gate.cjs';

describe('session start cleanup', () => {
  let root: string;
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const has = (rel: string) => existsSync(join(root, rel));

  /** A project on 4.9.17 whose list names `files`, with 4.9.18 just installed. */
  function upgradeWith(files: string[], mofloYaml?: string) {
    for (const rel of files) write(rel, '{"mine":true}');
    write('.moflo/installed-files.json', JSON.stringify(files));
    write('.moflo/moflo-version', '4.9.17');
    if (mofloYaml) write('moflo.yaml', mofloYaml);
    const result = spawnSync(process.execPath, [join(BIN, 'session-start-launcher.mjs')], {
      cwd: root, encoding: 'utf-8', timeout: 30_000, env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    });
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, '.moflo/moflo-version'), 'utf-8').trim()).toBe('4.9.18');
    return (JSON.parse(readFileSync(join(root, '.moflo/installed-files.json'), 'utf-8')) as { path: string }[])
      .map((e) => e.path);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'moflo-cleanup-'));
    write('package.json', JSON.stringify({ name: 'some-consumer-app' }));
    write('node_modules/moflo/package.json', JSON.stringify({ name: 'moflo', version: '4.9.18' }));
    write('node_modules/moflo/bin/hooks.mjs', '// shipped');
    write('node_modules/moflo/bin/gate.cjs', '// shipped');
    write('node_modules/moflo/bin/lib/shipped-scripts.json', readFileSync(join(BIN, 'lib/shipped-scripts.json'), 'utf-8'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('keeps settings and .moflo data that an older upgrade listed as installed', () => {
    const kept = ['.claude/settings.json', '.claude/settings.local.json', '.moflo/metrics/mine.json'];
    upgradeWith([...kept, RETIRED]);
    for (const rel of kept) expect(readFileSync(join(root, rel), 'utf-8'), rel).toContain('mine');
    expect(has(RETIRED)).toBe(false);
  });

  it('keeps scripts and helpers when moflo.yaml turns their syncing off', () => {
    const listed = upgradeWith([SCRIPT, HELPER, RETIRED], 'auto_update:\n  enabled: true\n  scripts: false\n  helpers: false\n');
    expect([has(SCRIPT), has(HELPER), has(RETIRED)]).toEqual([true, true, false]);
    expect(listed).toEqual(expect.arrayContaining([SCRIPT, HELPER]));
  });

  it('adds the script a new hook needs, but never replaces a helper the user changed', () => {
    const TRACKER = '.claude/helpers/agent-tracker.cjs';
    const service = 'node_modules/moflo/dist/src/cli/services/hook-wiring.js';
    write(service, readFileSync(resolve(BIN, '..', service.replace('node_modules/moflo/', '')), 'utf-8'));
    write('node_modules/moflo/.claude/helpers/agent-tracker.cjs', '// shipped tracker');
    write('.claude/settings.json', '{}');
    upgradeWith([HELPER], 'auto_update:\n  enabled: true\n  scripts: true\n  helpers: false\n');
    expect(readFileSync(join(root, '.claude/settings.json'), 'utf-8')).toContain('agent-tracker.cjs');
    expect(readFileSync(join(root, TRACKER), 'utf-8')).toBe('// shipped tracker');
    expect(readFileSync(join(root, HELPER), 'utf-8')).toBe('{"mine":true}');

    // Nothing left to repair in the settings, yet the script is gone, as after a failed copy.
    rmSync(join(root, TRACKER));
    upgradeWith([HELPER]);
    expect(has(TRACKER)).toBe(true);
  });

  it('adds the scripts of hooks that regeneration puts back', () => {
    for (const name of ['hook-wiring', 'hook-block-hash']) {
      const rel = `dist/src/cli/services/${name}.js`;
      write(`node_modules/moflo/${rel}`, readFileSync(resolve(BIN, '..', rel), 'utf-8'));
    }
    write('node_modules/moflo/.claude/helpers/subagent-start.cjs', '// shipped');
    write('.claude/settings.json', '{}');
    upgradeWith([], 'auto_update:\n  enabled: true\n  helpers: false\n  hook_block_drift: regenerate\n');
    expect(readFileSync(join(root, '.claude/settings.json'), 'utf-8')).toContain('subagent-start.cjs');
    expect(has('.claude/helpers/subagent-start.cjs')).toBe(true);
  });

  it('records a content hash only for files it wrote, never for one the user may have edited', () => {
    upgradeWith([SCRIPT, HELPER], 'auto_update:\n  enabled: true\n  scripts: true\n  helpers: false\n');
    const entries = JSON.parse(readFileSync(join(root, '.moflo/installed-files.json'), 'utf-8')) as { path: string; sha256?: string }[];
    const hashOf = (path: string) => entries.find((e) => e.path === path)?.sha256;
    expect(hashOf('.claude/scripts/hooks.mjs')).toBe(createHash('sha256').update('// shipped').digest('hex'));
    expect(entries.map((e) => e.path)).toContain(HELPER);
    expect(hashOf(HELPER)).toBeUndefined();
  });

  it('keeps scripts and helpers when the shipped list cannot be read', () => {
    write('node_modules/moflo/bin/lib/shipped-scripts.json', '{ broken');
    upgradeWith([SCRIPT, HELPER, RETIRED]);
    expect([has(SCRIPT), has(HELPER), has(RETIRED)]).toEqual([true, true, false]);
  });

  it('keeps guidance when one file cannot be written, and still updates the rest', () => {
    const [blocked, next] = ['.claude/guidance/a.md', '.claude/guidance/b.md'];
    write('node_modules/moflo/.claude/guidance/shipped/a.md', 'new a');
    write('node_modules/moflo/.claude/guidance/shipped/b.md', 'new b');
    mkdirSync(join(root, blocked), { recursive: true }); // a folder in its place makes the write fail
    const listed = upgradeWith([next, RETIRED]);
    expect([has(next), has(RETIRED)]).toEqual([true, false]);
    expect(readFileSync(join(root, next), 'utf-8')).toContain('new b');
    expect(listed).toContain(next); // a later step can recreate the file, but not its listing
  });

  // chmod cannot make a file unreadable on Windows, or for root.
  const cannotBlockReads = process.platform === 'win32' || process.getuid?.() === 0;

  it.skipIf(cannotBlockReads)('keeps skills when the shipped folder cannot be read', () => {
    const skill = '.claude/skills/fl/SKILL.md';
    const shipped = join(root, 'node_modules/moflo/.claude/skills');
    mkdirSync(shipped, { recursive: true });
    chmodSync(shipped, 0o000);
    try {
      upgradeWith([skill, RETIRED]);
    } finally {
      chmodSync(shipped, 0o755);
    }
    expect([has(skill), has(RETIRED)]).toEqual([true, false]);
  });

  it.skipIf(cannotBlockReads)('keeps a file whose copy failed', () => {
    chmodSync(join(root, 'node_modules/moflo/bin/hooks.mjs'), 0o000);
    upgradeWith([SCRIPT, RETIRED]);
    expect([has(SCRIPT), has(RETIRED)]).toEqual([true, false]);
  });
});
