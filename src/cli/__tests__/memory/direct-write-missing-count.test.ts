/**
 * The bridge-less write path keeps its own copy of the vector-stats refresh.
 * It counted ephemeral and opted-out rows as `missing` after #1492 had taught
 * the backfill to leave them alone, so the reported gap could never close.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../memory/bridge-loader.js', () => ({
  getBridge: async () => null,
  isBridgeLoaded: () => false,
}));

import { openDaemonDatabase } from '../../memory/daemon-backend.js';
import { storeEntry } from '../../memory/entries-write.js';
import { MEMORY_SCHEMA_V3 } from '../../memory/memory-initializer.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'moflo-direct-missing-'));
  mkdirSync(join(root, '.moflo'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('counts only rows waiting for a vector as missing', async () => {
  const dbPath = join(root, '.moflo', 'moflo.db');
  const db = openDaemonDatabase(dbPath);
  db.run(MEMORY_SCHEMA_V3);
  const insert = `INSERT INTO memory_entries (id, key, namespace, content, embedding_model, status)
                  VALUES (?, ?, ?, 'c', ?, 'active')`;
  db.run(insert, ['1', 'pending', 'learnings', null]);
  db.run(insert, ['2', 'sp-1', 'tasklist', null]);
  db.close();

  const result = await storeEntry({
    key: 'opted-out', value: 'v', namespace: 'learnings', generateEmbeddingFlag: false, dbPath,
  });
  expect(result.success).toBe(true);

  const stats = JSON.parse(readFileSync(join(root, '.moflo', 'vector-stats.json'), 'utf8'));
  expect(stats.missing).toBe(1);
});
