/**
 * `flo memory rebuild-index` and `refresh`: every row ends up with a vector, and the
 * saved count matches the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const embed = vi.hoisted(() => vi.fn());
vi.mock('../../memory/memory-initializer.js', async (original) => ({
  ...(await original<typeof import('../../memory/memory-initializer.js')>()),
  generateEmbedding: embed,
}));

import { memoryCommand } from '../../commands/memory.js';
import { openDaemonDatabase } from '../../memory/daemon-backend.js';
import { MEMORY_DB_FILE, MOFLO_DIR } from '../../services/moflo-paths.js';
import type { CommandContext } from '../../types.js';

const VECTOR = { embedding: Array.from({ length: 384 }, (_, i) => Math.sin(i + 1)), dimensions: 384, model: 'test' };
let cwd: string;
let dbPath: string;

function sql<T = Record<string, unknown>>(run: (db: ReturnType<typeof openDaemonDatabase>) => T): T {
  const db = openDaemonDatabase(dbPath);
  try { return run(db); } finally { db.close(); }
}
const insert = (id: string) => sql((db) => db.run(
  `INSERT INTO memory_entries (id, key, namespace, content, status, created_at, updated_at) VALUES (?, ?, 'tests', ?, 'active', 1, 1)`,
  [id, id, `text of ${id}`],
));
const command = (name: string) => memoryCommand.subcommands!.find((c) => c.name === name)!;
const context = (flags: Record<string, unknown>): CommandContext => ({ args: [], flags: { _: [], ...flags }, cwd, interactive: false });
const stats = () => JSON.parse(fs.readFileSync(path.join(cwd, MOFLO_DIR, 'vector-stats.json'), 'utf8'));

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-refresh-'));
  fs.mkdirSync(path.join(cwd, MOFLO_DIR));
  dbPath = path.join(cwd, MOFLO_DIR, MEMORY_DB_FILE);
  sql((db) => db.run(`CREATE TABLE memory_entries (
    id TEXT PRIMARY KEY, key TEXT NOT NULL, namespace TEXT, content TEXT NOT NULL, type TEXT, embedding TEXT,
    embedding_model TEXT, embedding_dimensions INTEGER, tags TEXT, metadata TEXT, owner_id TEXT, created_at INTEGER,
    updated_at INTEGER, expires_at INTEGER, last_accessed_at INTEGER, access_count INTEGER DEFAULT 0,
    status TEXT DEFAULT 'active', UNIQUE(namespace, key))`));
  embed.mockReset().mockResolvedValue(VECTOR);
});

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe('flo memory refresh', () => {
  it('skips the indexes that moflo.yaml turns off, also from a subfolder', async () => {
    fs.writeFileSync(path.join(cwd, 'moflo.yaml'), 'auto_index:\n  tests: false\n  patterns: false\n  reference: false\n');
    fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
    const sub = path.join(cwd, 'src');
    fs.mkdirSync(sub);
    vi.stubEnv('CLAUDE_PROJECT_DIR', cwd);
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((text) => { lines.push(String(text)); return true; });
    try {
      await command('refresh').action!({ ...context({ skipGuidance: true, skipCodeMap: true }), cwd: sub });
    } finally {
      write.mockRestore();
      vi.unstubAllEnvs();
    }
    for (const name of ['Test Index', 'Patterns', 'Library Docs']) {
      expect(lines.join('')).toMatch(new RegExp(`${name}: .*Skipped`));
    }
  });
});

describe('flo memory refresh, while another session is indexing', () => {
  it('fails when entries were added after it embedded everything', async () => {
    insert('a');
    fs.writeFileSync(path.join(cwd, 'moflo.yaml'), 'auto_index:\n  tests: false\n  patterns: false\n  reference: false\n');
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      lines.push(String(text));
      if (String(text).includes('Vacuum Database')) insert('late');
      return true;
    });
    let result;
    try {
      result = await command('refresh').action!(context({ skipGuidance: true, skipCodeMap: true }));
    } finally {
      write.mockRestore();
    }
    expect(result).toMatchObject({ success: false });
    expect(lines.join('')).toContain('1 entries have no vector');
    expect(stats()).toMatchObject({ vectorCount: 1, missing: 1 });
  });
});

describe('flo memory rebuild-index', () => {
  it('embeds rows that another index run replaced while it was working', async () => {
    insert('a');
    insert('b');
    embed.mockImplementationOnce(async () => {
      sql((db) => db.run('DELETE FROM memory_entries'));
      insert('a2');
      insert('b2');
      return VECTOR;
    });

    const result = await command('rebuild-index').action!(context({ force: true }));

    expect(result).toMatchObject({ success: true });
    expect(stats()).toMatchObject({ vectorCount: 2, missing: 0 });
  });

  it('fails, and saves the real count, when rows end up without a vector', async () => {
    insert('a');
    insert('b');
    embed.mockRejectedValueOnce(new Error('no model'));

    const result = await command('rebuild-index').action!(context({ force: true }));

    expect(result).toMatchObject({ success: false, message: '1 entries have no vector' });
    expect(stats()).toMatchObject({ vectorCount: 1, missing: 1 });
    expect(embed).toHaveBeenCalledTimes(2);
  });

  it('corrects an old saved count when there is nothing to embed', async () => {
    insert('a');
    await command('rebuild-index').action!(context({}));
    fs.writeFileSync(path.join(cwd, MOFLO_DIR, 'vector-stats.json'), JSON.stringify({ vectorCount: 21384, updatedAt: Date.now() }));

    await command('rebuild-index').action!(context({}));

    expect(stats()).toMatchObject({ vectorCount: 1, missing: 0 });
  });
});
