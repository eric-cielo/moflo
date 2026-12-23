/**
 * A read that stops before its last row must not stay open.
 *
 * Both statement wrappers dropped their cursor without closing it, so the read
 * transaction outlived `free()`. Two symptoms followed: the `-wal` file grew
 * without bound, and once another connection committed, every write on the
 * reading connection failed at once with "database is locked" (errcode 517).
 *
 * Shared behaviour runs against both twins, so a fix to one cannot miss the
 * other. reset() and the one-shot reads exist only in daemon-backend.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDaemonDatabase, WAL_SIZE_LIMIT_BYTES as WAL_LIMIT } from '../../memory/daemon-backend.js';
import { SqliteBackend } from '../../memory/sqlite-backend.js';
import { logBridgeError } from '../../memory/bridge-core.js';
// @ts-expect-error — plain .mjs twin, no type declarations by design.
import { openBackendSync, WAL_SIZE_LIMIT_BYTES as limitMjs } from '../../../../bin/lib/get-backend.mjs';

type Db = ReturnType<typeof openDaemonDatabase>;

const TWINS: Array<[string, (file: string) => Db]> = [
  ['daemon-backend.ts', (file) => openDaemonDatabase(file)],
  ['bin/lib/get-backend.mjs', (file) => openBackendSync(path.dirname(file), { dbPath: file }) as Db],
];

const ROWS = 50;
let dir: string;
let file: string;
let open: Db[];
let held: unknown[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moflo-open-read-'));
  file = path.join(dir, 'test.db');
  open = [];
  held = [];
});

afterEach(() => {
  for (const db of open) {
    try { db.close(); } catch { /* closed by the test */ }
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function track(db: Db): Db {
  open.push(db);
  return db;
}

function seed(db: Db): void {
  db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, n INTEGER DEFAULT 0)');
  db.run('BEGIN');
  for (let i = 0; i < ROWS; i++) db.run('INSERT INTO t (v) VALUES (?)', ['x'.repeat(2000)]);
  db.run('COMMIT');
}

/** Rewrite every row. Values must differ: SQLite skips a page that did not change. */
function churn(db: Db, rounds: number): void {
  for (let round = 0; round < rounds; round++) {
    db.run('BEGIN IMMEDIATE');
    for (let id = 1; id <= ROWS; id++) {
      db.run('UPDATE t SET v = ? WHERE id = ?', [`${round}-${id}-`.padEnd(2000, 'y'), id]);
    }
    db.run('COMMIT');
  }
}

describe.each(TWINS)('unfinished reads in %s', (name, openDb) => {
  // Each returns its statement: a collected one closes its own read and hides the bug.
  const reads: Array<[string, (db: Db) => unknown]> = [
    ['step() then free()', (db) => {
      const stmt = db.prepare('SELECT * FROM t WHERE id = ?');
      stmt.bind([1]);
      expect(stmt.step()).toBe(true);
      stmt.free();
      return stmt;
    }],
    ['step() then bind()', (db) => {
      const stmt = db.prepare('SELECT * FROM t WHERE id = ?');
      stmt.bind([1]);
      expect(stmt.step()).toBe(true);
      stmt.bind([2]);
      return stmt;
    }],
  ];
  if (name === 'daemon-backend.ts') {
    reads.push(
      ['step() then reset()', (db) => {
        const stmt = db.prepare('SELECT * FROM t');
        expect(stmt.step()).toBe(true);
        stmt.reset();
        return stmt;
      }],
      ['getAsObject(params) without free()', (db) => {
        const stmt = db.prepare('SELECT * FROM t WHERE id = ?');
        expect(stmt.getAsObject([1]).id).toBe(1);
        return stmt;
      }],
      ['get(params) without free()', (db) => {
        const stmt = db.prepare('SELECT id FROM t WHERE id = ?');
        expect(stmt.get([1])).toEqual([1]);
        return stmt;
      }],
      ['getAsObject(params) then getColumnNames()', (db) => {
        const stmt = db.prepare('SELECT * FROM t WHERE id = ?');
        stmt.getAsObject([1]);
        expect(stmt.getColumnNames()).toEqual(['id', 'v', 'n']);
        return stmt;
      }],
    );
  }

  it.each(reads)('%s leaves the connection able to write', (_label, read) => {
    const reader = track(openDb(file));
    seed(reader);
    const other = track(openDb(file));
    held.push(read(reader));
    churn(other, 1);
    expect(() => reader.run('UPDATE t SET n = n + 1 WHERE id = ?', [1])).not.toThrow();
  });

  it('does not stop the WAL from being reused', () => {
    const reader = track(openDb(file));
    seed(reader);
    const other = track(openDb(file));
    held.push(reads[0]![1](reader));
    churn(other, 150);
    expect(fs.statSync(`${file}-wal`).size).toBeLessThan(WAL_LIMIT);
  }, 30_000);

  it('cuts an oversized WAL back to the limit once it is reusable', () => {
    const reader = track(openDb(file));
    seed(reader);
    const other = track(openDb(file));
    const held = reader.prepare('SELECT * FROM t');
    expect(held.step()).toBe(true);
    churn(other, 150);
    expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(WAL_LIMIT);
    held.free();
    churn(other, 40);
    expect(fs.statSync(`${file}-wal`).size).toBeLessThanOrEqual(WAL_LIMIT);
  }, 30_000);

  it('free() after the database closed does not throw', () => {
    const db = track(openDb(file));
    seed(db);
    const stmt = db.prepare('SELECT * FROM t');
    expect(stmt.step()).toBe(true);
    db.close();
    expect(() => stmt.free()).not.toThrow();
  });

  it('a statement can be read again after free()', () => {
    const db = track(openDb(file));
    seed(db);
    const stmt = db.prepare('SELECT id FROM t ORDER BY id');
    expect(stmt.step()).toBe(true);
    stmt.free();
    let count = 0;
    while (stmt.step()) count++;
    expect(count).toBe(ROWS);
  });
});

it('step() after a one-shot read continues from the second row', () => {
  const db = track(openDaemonDatabase(file));
  seed(db);
  const stmt = db.prepare('SELECT id FROM t WHERE id > ? ORDER BY id');
  expect(stmt.get([10])).toEqual([11]);
  expect(stmt.step()).toBe(true);
  expect(stmt.get()).toEqual([12]);
  stmt.free();
});

it('SqliteBackend sets the same WAL limit', async () => {
  const backend = new SqliteBackend({ databasePath: file });
  await backend.initialize();
  try {
    const { db } = backend as unknown as { db: DatabaseSync };
    expect(db.prepare('PRAGMA journal_size_limit').get()).toEqual({ journal_size_limit: WAL_LIMIT });
  } finally {
    await backend.shutdown();
  }
});

it('both twins use the same WAL limit', () => {
  expect(limitMjs).toBe(WAL_LIMIT);
});

describe('logBridgeError', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['the SQLite code', Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 }), 'code 517, '],
    ['the Node code when there is no SQLite code', Object.assign(new Error('database is not open'), { code: 'ERR_INVALID_STATE' }), 'code ERR_INVALID_STATE, '],
    ['only the time when there is no code', new Error('plain'), ''],
    ['only the time for a non-object', null, ''],
  ])('logs %s with a timestamp', (_label, err, code) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logBridgeError('op failed', err, { alwaysLog: true });
    const line = String(spy.mock.calls[0]![0]);
    expect(line.startsWith('[moflo] op failed: ')).toBe(true);
    expect(line).toMatch(new RegExp(`\\(${code}\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z\\)$`));
  });
});
