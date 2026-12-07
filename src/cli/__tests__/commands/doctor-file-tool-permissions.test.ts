/**
 * #1537 — `normalizeLegacyFileToolRules` (shared by the session-start launcher,
 * the `flo init` upgrade merge and the healer), `checkFileToolPermissions`, and
 * its `File Tool Permissions` auto-fixer.
 *
 * Failure mode guarded against: the settings-generator emitted `Read(*)`,
 * `Edit(*)`, `Write(*)`, `Glob(*)`, `Grep(*)`. Current Claude Code scopes a
 * `(*)` file-tool rule to the working directories and warns about each one at
 * every launch. The generator now emits bare tool names; the launcher heals
 * existing installs on the next session, and the healer is the standing detector.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkFileToolPermissions } from '../../commands/doctor-checks-config.js';
import { autoFixCheck } from '../../commands/doctor-fixes.js';
import { generateSettings } from '../../init/settings-generator.js';
import { findLegacyFileToolRules, normalizeLegacyFileToolRules } from '../../services/hook-wiring.js';
import { DEFAULT_INIT_OPTIONS } from '../../init/types.js';
import { initMoflo } from '../../init/moflo-init.js';

let tmpDir: string;
let originalCwd: string;
let savedProjectDir: string | undefined;

function writeSettings(allow: unknown[]): string {
  const claudeDir = join(tmpDir, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  const settingsPath = join(claudeDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ permissions: { allow, deny: ['Read(./.env)'] } }, null, 2));
  return settingsPath;
}

const fixCheck = {
  name: 'File Tool Permissions',
  status: 'warn' as const,
  message: 'legacy rule',
  fix: 'flo healer --fix -c file-permissions',
};

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'moflo-file-perms-'));
  originalCwd = process.cwd();
  savedProjectDir = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = tmpDir;
  process.chdir(tmpDir);
});

afterEach(() => {
  process.chdir(originalCwd);
  if (savedProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = savedProjectDir;
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('generateSettings file-tool rules', () => {
  it('emits bare file-tool names, never Tool(*)', () => {
    const allow = (generateSettings(DEFAULT_INIT_OPTIONS) as { permissions: { allow: string[] } }).permissions.allow;
    for (const tool of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) {
      expect(allow).toContain(tool);
      expect(allow).not.toContain(`${tool}(*)`);
    }
    expect(allow).toContain('Bash(*)');
    expect(allow).toContain('MultiEdit(*)');
  });
});

describe('flo init upgrade merge', () => {
  it('normalizes legacy rules in an existing settings.json and reports it', async () => {
    const settingsPath = writeSettings(['Bash(*)', 'Read(*)', 'Edit(*)', 'mcp__moflo']);
    const result = await initMoflo({ projectRoot: tmpDir, minimal: true });
    const step = result.steps.find(s => s.name === '.claude/settings.json');
    expect(step?.detail).toContain('file-tool rules');
    const allow = JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.allow as string[];
    expect(allow).toEqual(expect.arrayContaining(['Bash(*)', 'Read', 'Edit', 'mcp__moflo']));
    expect(allow).not.toContain('Read(*)');
    expect(allow).not.toContain('Edit(*)');
  });
});

describe('normalizeLegacyFileToolRules', () => {
  it('rewrites the five legacy rules, keeps order, and returns what it rewrote', () => {
    const settings: Record<string, unknown> = {
      permissions: { allow: ['Bash(*)', 'Read(*)', 'Edit(*)', 'Write(*)', 'MultiEdit(*)', 'Glob(*)', 'Grep(*)'], deny: ['Read(./.env)'] },
    };
    expect(normalizeLegacyFileToolRules(settings)).toEqual(['Read(*)', 'Edit(*)', 'Write(*)', 'Glob(*)', 'Grep(*)']);
    expect(settings.permissions).toEqual({
      allow: ['Bash(*)', 'Read', 'Edit', 'Write', 'MultiEdit(*)', 'Glob', 'Grep'],
      deny: ['Read(./.env)'],
    });
  });

  it('is idempotent and reports no change when nothing matches', () => {
    const settings: Record<string, unknown> = { permissions: { allow: ['Read', 'Read(./src/**)', 'Bash(*)'] } };
    const before = JSON.stringify(settings);
    expect(normalizeLegacyFileToolRules(settings)).toEqual([]);
    expect(JSON.stringify(settings)).toBe(before);
  });

  it('drops a rewritten rule whose bare name already exists, and nothing else', () => {
    const settings: Record<string, unknown> = {
      permissions: { allow: ['Read', 'Read(*)', 'Grep(*)', 'Grep', 'Bash(*)', 'Bash(*)', null, { x: 1 }] },
    };
    normalizeLegacyFileToolRules(settings);
    // Consumer-owned duplicates and non-string entries are not ours to tidy.
    expect((settings.permissions as { allow: unknown[] }).allow)
      .toEqual(['Read', 'Grep', 'Bash(*)', 'Bash(*)', null, { x: 1 }]);
  });

  it.each([
    ['no permissions', {}],
    ['permissions is an array', { permissions: [] }],
    ['allow is not an array', { permissions: { allow: 'Read(*)' } }],
    ['settings is null', null],
  ])('never throws and changes nothing on malformed input: %s', (_label, settings) => {
    expect(findLegacyFileToolRules(settings as Record<string, unknown>)).toEqual([]);
    expect(normalizeLegacyFileToolRules(settings as Record<string, unknown>)).toEqual([]);
  });
});

describe('checkFileToolPermissions', () => {
  it('passes when there is no .claude/settings.json', async () => {
    expect((await checkFileToolPermissions(tmpDir)).status).toBe('pass');
  });

  it('passes on unreadable settings.json (owned by Status Line)', async () => {
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(join(tmpDir, '.claude', 'settings.json'), '{ nope');
    expect((await checkFileToolPermissions(tmpDir)).status).toBe('pass');
  });

  it('warns on legacy Tool(*) rules and names each one', async () => {
    writeSettings(['Bash(*)', 'Read(*)', 'Edit(*)', 'mcp__moflo']);
    const result = await checkFileToolPermissions(tmpDir);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('Read(*)');
    expect(result.message).toContain('Edit(*)');
    expect(result.message).not.toContain('Bash(*)');
    expect(result.fix).toContain('file-permissions');
  });

  it('passes on bare names and leaves scoped rules alone', async () => {
    writeSettings(['Bash(*)', 'Read', 'Edit(./src/**)', 'MultiEdit(*)']);
    expect((await checkFileToolPermissions(tmpDir)).status).toBe('pass');
  });
});

describe('autoFixCheck repairs legacy file-tool rules', () => {
  it('rewrites to bare names in place, preserving order and other rules', async () => {
    const settingsPath = writeSettings([
      'Bash(*)', 'Read(*)', 'Edit(*)', 'Write(*)', 'MultiEdit(*)', 'Glob(*)', 'Grep(*)', 'Read(./src/**)', 'mcp__moflo',
    ]);
    expect(await autoFixCheck(fixCheck)).toBe(true);
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(settings.permissions.allow).toEqual([
      'Bash(*)', 'Read', 'Edit', 'Write', 'MultiEdit(*)', 'Glob', 'Grep', 'Read(./src/**)', 'mcp__moflo',
    ]);
    expect(settings.permissions.deny).toEqual(['Read(./.env)']);
    expect((await checkFileToolPermissions(tmpDir)).status).toBe('pass');
  });

  it('dedupes when the bare name already exists', async () => {
    const settingsPath = writeSettings(['Read', 'Read(*)', 'Grep(*)']);
    await autoFixCheck(fixCheck);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.allow).toEqual(['Read', 'Grep']);
  });
});
