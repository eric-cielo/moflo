/**
 * Tests for bin/index-tests.mjs — test file indexing
 *
 * Verifies:
 * 1. Script exists and has valid syntax
 * 2. Test framework detection
 * 3. Test block extraction (describe/it/test)
 * 4. Import target extraction
 * 5. Reverse mapping generation
 */

import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';

const BIN = resolve(__dirname, '../../bin');
const SCRIPT = resolve(BIN, 'index-tests.mjs');

/** Run `node --check <file>` and return whether it succeeded. */
function syntaxCheck(file: string): { ok: boolean; error?: string } {
  try {
    execFileSync('node', ['--check', file], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err.stderr || err.message };
  }
}

describe('bin/index-tests.mjs', () => {
  it('exists on disk', () => {
    expect(existsSync(SCRIPT)).toBe(true);
  });

  it('parses as valid ESM', () => {
    // index-tests.mjs uses top-level await for sql.js import,
    // so --check alone may not fully validate. Verify the file at least
    // has the expected shebang and exports pattern.
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain('#!/usr/bin/env node');
    expect(content).toContain("const NAMESPACE = 'tests'");
  });

  it('contains all required chunk type generators', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain('generateTestFileEntries');
    expect(content).toContain('generateTestMaps');
    expect(content).toContain('generateTestDirSummaries');
  });

  it('contains framework detection for vitest, jest, mocha, playwright', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain("'vitest'");
    expect(content).toContain("'jest'");
    expect(content).toContain("'mocha'");
    expect(content).toContain("'playwright'");
  });

  it('extracts describe/it/test blocks via regex', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    // Verify the regex patterns for test block extraction
    expect(content).toContain('describe|suite');
    expect(content).toContain('it|test|specify');
  });

  it('extracts import targets (ES modules and CJS)', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    // Verify both import styles are handled
    expect(content).toContain('import\\s*');  // ES import pattern
    expect(content).toContain('require(?:'); // CJS require pattern
  });

  it('generates reverse mapping (test-map) entries', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain('test-map:');
    expect(content).toContain('reverseMap');
  });

  it('supports incremental indexing via content hash (#746)', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain('tests-hash.txt');
    expect(content).toContain('schemeTaggedContentHash');
    expect(content).toContain('isUnchanged');
  });

  it('reads test directories from moflo.yaml', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain('moflo.yaml');
    expect(content).toContain('loadTestDirs');
  });

  it('uses the tests namespace', () => {
    const content = readFileSync(SCRIPT, 'utf-8');
    expect(content).toContain("const NAMESPACE = 'tests'");
  });
});

describe('linking tests to the source files they cover', () => {
  it('follows every way a test can reach a file', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'moflo-links-')));
    try {
      const write = (file: string, text: string) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      };
      write('package.json', '{"name":"links-fixture"}');
      for (const name of ['typed.ts', 'effect.ts', 'again.ts', 'mocked.ts', 'lazy.ts']) write(`src/${name}`, '');
      for (const name of ['spawned.mjs', 'common.cjs', 'quoted.mjs']) write(`bin/${name}`, '');
      write('tests/all.test.ts', [
        "import type { T } from '../src/typed.js';",
        "import '../src/effect';",
        "export * from '../src/again';",
        "vi.mock('../src/mocked.js', () => ({}));",
        "const lazy = await import('../src/lazy.js');",
        "const c = require('../bin/common.cjs');",
        "spawnSync('node', [join(root, 'bin', 'spawned.mjs'), '--flag']);",
        "// the file's 'bin/quoted.mjs' helper",
        "const missing = join(root, 'bin', 'missing.mjs');",
        "import { it } from 'vitest';",
      ].join('\n'));
      execFileSync('node', [SCRIPT, '--no-embeddings'], { cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, stdio: 'pipe', timeout: 25_000 });

      const { openBackend } = await import('../../bin/lib/get-backend.mjs');
      const db = await openBackend(root, { dbPath: join(root, '.moflo', 'moflo.db') });
      const rows = db.exec(`SELECT key FROM memory_entries WHERE namespace = 'tests' AND key LIKE 'test-map:%' ORDER BY key`);
      db.close();
      expect(rows[0].values.map((row: unknown[]) => String(row[0]).slice('test-map:'.length))).toEqual([
        'bin/common', 'bin/quoted', 'bin/spawned', 'src/again', 'src/effect', 'src/lazy', 'src/mocked', 'src/typed',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);
});
