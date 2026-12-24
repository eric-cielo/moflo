/**
 * Indexing the tests and library docs again keeps the entries people saved in those
 * namespaces, and still removes its own entries whose source is gone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDaemonDatabase } from '../../src/cli/memory/daemon-backend.js';

const BIN = resolve(__dirname, '../../bin');
let root: string;

function index(script: string): void {
  const run = spawnSync(process.execPath, [join(BIN, script), '--force', '--no-embeddings'], {
    cwd: root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    encoding: 'utf8',
  });
  expect(run.status, run.stderr).toBe(0);
}

function withDb<T>(work: (db: ReturnType<typeof openDaemonDatabase>) => T): T {
  const db = openDaemonDatabase(join(root, '.moflo', 'moflo.db'));
  try { return work(db); } finally { db.close(); }
}
const save = (namespace: string) => withDb((db) => db.run(
  `INSERT INTO memory_entries (id, key, namespace, content, tags, status) VALUES (?, 'my-note', ?, 'mine', '["source:manual"]', 'active')`,
  [`note-${namespace}`, namespace],
));
const keys = (namespace: string): string[] => withDb((db) => {
  const rows = db.exec('SELECT key FROM memory_entries WHERE namespace = ? ORDER BY key', [namespace]);
  return (rows[0]?.values ?? []).map((row) => String(row[0]));
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'keep-saved-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { one: '1.0.0', two: '1.0.0' } }));
  mkdirSync(join(root, 'tests'));
  for (const name of ['one', 'two']) {
    writeFileSync(join(root, 'tests', `${name}.test.js`), `import { it } from 'vitest'; it('does ${name}', () => {});`);
    mkdirSync(join(root, 'node_modules', name), { recursive: true });
    writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    writeFileSync(join(root, 'node_modules', name, 'README.md'), `# ${name}\n\n## Usage\n\nCall ${name}() to start it, then read the result it returns.\n`);
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.each([
  ['tests', 'index-tests.mjs', () => rmSync(join(root, 'tests', 'two.test.js'))],
  ['reference', 'index-reference.mjs', () => writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { one: '1.0.0' } }))],
])('the %s namespace', (namespace, script, removeSecond) => {
  it('keeps saved entries and drops its own outdated ones', () => {
    index(script);
    save(namespace);
    expect(keys(namespace).some((key) => key.includes('two'))).toBe(true);

    removeSecond();
    index(script);

    expect(keys(namespace)).toContain('my-note');
    expect(keys(namespace).some((key) => key.includes('one'))).toBe(true);
    expect(keys(namespace).some((key) => key.includes('two'))).toBe(false);
  });
});
