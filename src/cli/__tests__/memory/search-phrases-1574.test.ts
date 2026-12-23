/**
 * Search phrases (#1574): an entry covering several facts is found by each of them.
 *
 * Runs through the real bridge, database, MCP tool, sync and `flo memory curate`. Only
 * the embedding model is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { _resetProjectRootForTest, shutdownBridge } from '../../memory/bridge-core.js';
import { setBridgeEmbedderForTest } from '../../memory/bridge-embedder.js';
import { searchEntries } from '../../memory/entries-read.js';
import { deleteEntry, storeEntry } from '../../memory/entries-write.js';
import { MAX_PHRASES, MAX_PHRASE_CHARS } from '../../memory/search-phrases.js';
import { openDaemonDatabase } from '../../memory/daemon-backend.js';
import { phraseSimilarities } from '../../memory/phrase-vectors.js';
import { MEMORY_SCHEMA_V3 } from '../../memory/schema.js';
import { memoryTools } from '../../mcp-tools/memory-tools.js';
import { curateCommand } from '../../commands/memory-curate.js';
import { exportTeamArtifact, importTeamArtifact } from '../../services/team-artifact-sync.js';
import { reconcileDurableStores } from '../../services/durable-sync.js';
import { output } from '../../output.js';
import type { CommandContext } from '../../types.js';

/** Words the stand-in model knows; each is a direction of its own. */
const TOPICS = ['car', 'bread', 'river', 'violin', 'glacier', 'tax'];
let embedded: string[] = [];
const embedder = {
  model: 'test', dimensions: 384,
  async embed(text: string) {
    embedded.push(text);
    const vector = new Float32Array(384);
    for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
      const topic = TOPICS.indexOf(word);
      if (topic >= 0) vector[topic] += 1;
    }
    if (!vector.some(Boolean)) vector[383] = 1;
    return vector;
  },
};

let dir: string;
let savedEnv: Record<string, string | undefined>;
const ENV = ['CLAUDE_PROJECT_DIR', 'MOFLO_DISABLE_DAEMON_ROUTING', 'MOFLO_DURABLE_PATH', 'MOFLO_TEAM_ARTIFACT'];

const tool = (name: string) => memoryTools.find((t) => t.name === name)!;
/** Store it whether or not that works; `put` insists. */
const tryPut = async (input: Record<string, unknown>) => await tool('memory_store').handler({ namespace: 'learnings', ...input }) as { success: boolean; error?: string };
const put = async (input: Record<string, unknown>) => { expect(await tryPut(input)).toMatchObject({ success: true }); };
const get = async (key: string) => await tool('memory_retrieve').handler({ namespace: 'learnings', key }) as { value: string; triggers?: string[]; metadata: unknown };
const dbFile = (root = dir) => path.join(root, '.moflo', 'moflo.db');
async function find(query: string) {
  const result = await searchEntries({ query, namespace: 'learnings', limit: 10, threshold: 0 });
  expect(result.success).toBe(true);
  return result.results;
}
function rows<T>(sql: string, root = dir): T[] {
  const db = new DatabaseSync(dbFile(root));
  try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
}
/** Work in another project, as a teammate or a second worktree would. */
async function useProject(root: string) {
  await shutdownBridge();
  process.env.CLAUDE_PROJECT_DIR = root;
  _resetProjectRootForTest();
}
function makeProject(name: string): string {
  const root = path.join(dir, name);
  fs.mkdirSync(path.join(root, '.moflo'), { recursive: true });
  const db = new DatabaseSync(dbFile(root));
  db.exec(MEMORY_SCHEMA_V3);
  db.close();
  return root;
}

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'moflo-phrases-')));
  fs.mkdirSync(path.join(dir, '.moflo'));
  savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  delete process.env.MOFLO_DURABLE_PATH;
  delete process.env.MOFLO_TEAM_ARTIFACT;
  process.env.MOFLO_DISABLE_DAEMON_ROUTING = '1';
  await useProject(dir);
  setBridgeEmbedderForTest(embedder);
  embedded = [];
});
afterEach(async () => {
  await shutdownBridge();
  _resetProjectRootForTest();
  setBridgeEmbedderForTest(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('matching', () => {
  it('ranks an entry by its best phrase and returns it once', async () => {
    await put({ key: 'other', value: 'car river' });
    await put({ key: 'merged', value: 'violin glacier tax river', triggers: ['car', 'car car', 'bread'] });
    const hits = await find('car');
    expect(hits.map((h) => h.key)).toEqual(['merged', 'other']);
    expect(hits[0].content).toBe('violin glacier tax river');
  });

  it('embeds each phrase on its own, once, and keeps the vectors when the process restarts', async () => {
    await put({ key: 'merged', value: 'tax', triggers: ['car', 'bread'] });
    await find('river');
    expect(embedded).toContain('car');
    expect(embedded).toContain('bread');
    expect(rows<{ phrase: string }>('SELECT phrase FROM search_phrase_vectors ORDER BY phrase').map((r) => r.phrase)).toEqual(['bread', 'car']);
    embedded = [];
    // A copy of the store has an index of its own, as a new process would.
    await shutdownBridge();
    const copy = makeProject('copy');
    fs.copyFileSync(dbFile(), dbFile(copy));
    await useProject(copy);
    expect((await find('car'))[0].key).toBe('merged');
    expect(embedded).not.toContain('bread');
  });

  it('changes no score of a store without phrases', async () => {
    await put({ key: 'a', value: 'car bread' });
    await put({ key: 'b', value: 'river car', metadata: { note: 'mentions "triggers" only as text' } });
    const before = (await find('car')).map((h) => [h.key, h.score]);
    await put({ key: 'c', value: 'tax', triggers: ['violin'] });
    await find('violin');
    await put({ key: 'c', value: 'tax', triggers: [] });
    await deleteEntry({ key: 'c', namespace: 'learnings' });
    expect((await find('car')).map((h) => [h.key, h.score])).toEqual(before);
  });

  it('drops the vectors of phrases no entry has any more', async () => {
    await put({ key: 'a', value: 'tax', triggers: ['violin', 'bread'] });
    await find('river');
    await put({ key: 'a', value: 'tax', triggers: ['bread', 'glacier'] });
    await find('river');
    expect(rows<{ phrase: string }>('SELECT phrase FROM search_phrase_vectors ORDER BY phrase').map((r) => r.phrase)).toEqual(['bread', 'glacier']);
  });

  it('leaves the scores of other entries alone when one gets long phrases', async () => {
    await put({ key: 'a', value: 'tax' });
    await put({ key: 'b', value: 'river car' });
    const before = (await find('river')).find((h) => h.key === 'b')!.score;
    await put({ key: 'a', value: 'tax', triggers: ['glacier '.repeat(100), 'violin '.repeat(100)] });
    expect((await find('river')).find((h) => h.key === 'b')!.score).toBe(before);
  });

  it('is found by its phrases without the index too', async () => {
    await put({ key: 'a', value: 'tax', triggers: ['car'] });
    await put({ key: 'b', value: 'river car' });
    await find('bread');
    const db = openDaemonDatabase(dbFile());
    const similarities = phraseSimilarities(db, Array.from(await embedder.embed('car')));
    db.close();
    expect(similarities.get('car')).toBeCloseTo(1);
  });

  it('counts a word in many phrases of one entry as one entry with the word', async () => {
    for (let i = 0; i < 20; i++) await put({ key: `noise-${i}`, value: `nothing special ${i}` });
    await put({ key: 'a', value: 'xylograph' });
    const alone = (await find('xylograph'))[0];
    await put({ key: 'a', value: 'xylograph', triggers: Array.from({ length: 20 }, (_, i) => `xylograph case ${i}`) });
    const many = (await find('xylograph'))[0];
    expect(many.key).toBe('a');
    expect(many.score).toBeGreaterThanOrEqual(alone.score - 0.02);
  });

  it('notices phrases that change while the text stays the same', async () => {
    await put({ key: 'one', value: 'tax', triggers: ['car'] });
    await put({ key: 'two', value: 'tax', triggers: ['bread'] });
    expect((await find('car'))[0].key).toBe('one');
    await put({ key: 'two', value: 'tax', triggers: ['car car'] });
    await put({ key: 'one', value: 'tax', triggers: [] });
    expect((await find('car'))[0].key).toBe('two');
  });
});

describe('storing', () => {
  it('returns them, apart from the metadata', async () => {
    await put({ key: 'a', value: 'tax', triggers: [' car ', 'car', 'bread'], metadata: { note: 1 } });
    expect(await get('a')).toMatchObject({ value: 'tax', triggers: ['car', 'bread'], metadata: { note: 1 } });
  });

  it('keeps them when an update does not mention them, and removes them on request', async () => {
    await put({ key: 'a', value: 'tax', triggers: ['car'] });
    await put({ key: 'a', value: 'tax, corrected' });
    expect(await get('a')).toMatchObject({ value: 'tax, corrected', triggers: ['car'] });
    await put({ key: 'a', value: 'tax, corrected', triggers: [] });
    expect((await get('a')).triggers).toBeUndefined();
  });

  it('does not report success when a plain store would drop new triggers', async () => {
    await put({ key: 'a', value: 'tax', triggers: ['car'] });
    expect(await tryPut({ key: 'a', value: 'tax', triggers: ['bread'], upsert: false })).toMatchObject({ success: false });
    expect(await tryPut({ key: 'a', value: 'tax', upsert: false })).toMatchObject({ success: true });
    expect((await get('a')).triggers).toEqual(['car']);
  });

  it('refuses what cannot be stored, and says why', async () => {
    expect(await tryPut({ key: 'a', value: 'x', triggers: 'car' })).toMatchObject({ success: false, error: expect.stringContaining('list of strings') });
    expect(await tryPut({ key: 'a', value: 'x', triggers: ['y'.repeat(MAX_PHRASE_CHARS + 1)] })).toMatchObject({ success: false, error: expect.stringContaining(String(MAX_PHRASE_CHARS)) });
    expect(await tryPut({ key: 'a', value: 'x', triggers: Array.from({ length: MAX_PHRASES + 1 }, (_, i) => `p${i}`) })).toMatchObject({ success: false, error: expect.stringContaining('Split the entry') });
    expect(await tryPut({ key: 'a', value: 'x', triggers: ['ok",\n<parameter name="tags">["a"]'] })).toMatchObject({ success: false, error: expect.stringContaining('markup') });
  });
});

describe('sharing', () => {
  it('survives team export and import, also when only the phrases changed', async () => {
    const mate = makeProject('mate');
    const artifactPath = path.join(dir, 'shared');
    await put({ key: 'a', value: 'tax' });
    await shutdownBridge();
    exportTeamArtifact({ projectRoot: dir, artifactPath });
    importTeamArtifact({ projectRoot: mate, artifactPath });

    await new Promise((resolve) => setTimeout(resolve, 5));
    await put({ key: 'a', value: 'tax', triggers: ['car'] });
    await shutdownBridge();
    expect(exportTeamArtifact({ projectRoot: dir, artifactPath }).updated).toBe(1);
    expect(importTeamArtifact({ projectRoot: mate, artifactPath }).updated).toBe(1);
    // Agreement: neither side has anything more to say.
    expect(exportTeamArtifact({ projectRoot: mate, artifactPath }).wrote).toBe(false);

    await useProject(mate);
    expect((await get('a')).triggers).toEqual(['car']);
    expect((await find('car'))[0].key).toBe('a');
  });

  describe('with a teammate whose moflo does not know triggers', () => {
    let mate: string;
    let artifactPath: string;
    const metadataOf = (root: string) => rows<{ metadata: string }>(`SELECT metadata FROM memory_entries WHERE key = 'a'`, root)[0].metadata;
    const setRow = (root: string, sql: string) => {
      const db = new DatabaseSync(dbFile(root));
      try { db.exec(sql); } finally { db.close(); }
    };
    beforeEach(async () => {
      mate = makeProject('mate');
      artifactPath = path.join(dir, 'shared');
      await put({ key: 'a', value: 'tax', triggers: ['car'] });
      await shutdownBridge();
      exportTeamArtifact({ projectRoot: dir, artifactPath });
      importTeamArtifact({ projectRoot: mate, artifactPath });
      // What the older version leaves behind.
      setRow(mate, `UPDATE memory_entries SET metadata = '{"sharedFrom":"team-artifact","note":1}', embedding = '[1]'`);
    });

    it('gives them the triggers when they upgrade, and keeps the vector of unchanged text', () => {
      expect(importTeamArtifact({ projectRoot: mate, artifactPath }).updated).toBe(1);
      expect(JSON.parse(metadataOf(mate)).triggers).toEqual(['car']);
      expect(rows<{ embedding: string }>('SELECT embedding FROM memory_entries', mate)[0].embedding).toBe('[1]');
      expect(importTeamArtifact({ projectRoot: mate, artifactPath }).updated).toBe(0);
    });

    it('takes over nothing but the triggers when their entry is newer', () => {
      setRow(mate, `UPDATE memory_entries SET tags = '["newer"]', updated_at = updated_at + 1000`);
      importTeamArtifact({ projectRoot: mate, artifactPath });
      expect(JSON.parse(metadataOf(mate))).toEqual({ sharedFrom: 'team-artifact', note: 1, triggers: ['car'] });
      expect(rows<{ tags: string }>('SELECT tags FROM memory_entries', mate)[0].tags).toBe('["newer"]');
    });

    it('does not bring triggers back that were removed', async () => {
      const file = path.join(artifactPath, 'learnings', fs.readdirSync(path.join(artifactPath, 'learnings'))[0]);
      importTeamArtifact({ projectRoot: mate, artifactPath });
      const line = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete line.triggers;
      fs.writeFileSync(file, JSON.stringify(line));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await put({ key: 'a', value: 'tax', triggers: [] });
      await shutdownBridge();
      exportTeamArtifact({ projectRoot: dir, artifactPath });
      expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')))).toEqual(['namespace', 'key', 'content', 'type', 'tags', 'triggers', 'created_at', 'updated_at', 'provenance']);
      importTeamArtifact({ projectRoot: mate, artifactPath });
      expect(JSON.parse(metadataOf(mate)).triggers).toEqual([]);
      exportTeamArtifact({ projectRoot: mate, artifactPath });
      importTeamArtifact({ projectRoot: dir, artifactPath });
      expect(JSON.parse(metadataOf(dir)).triggers).toEqual([]);
    });

    it('does not import triggers with captured markup', () => {
      const file = path.join(artifactPath, 'learnings', fs.readdirSync(path.join(artifactPath, 'learnings'))[0]);
      const line = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...line, triggers: ['ok",\n<parameter name="tags">["a"]'] }));
      expect(importTeamArtifact({ projectRoot: mate, artifactPath })).toMatchObject({ skippedCorrupt: 1, updated: 0 });
    });

    it('keeps the triggers when they correct the text', async () => {
      setRow(mate, `UPDATE memory_entries SET content = 'tax, corrected', updated_at = updated_at + 1000`);
      const file = path.join(artifactPath, 'learnings', fs.readdirSync(path.join(artifactPath, 'learnings'))[0]);
      const line = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete line.triggers;
      fs.writeFileSync(file, JSON.stringify({ ...line, content: 'tax, corrected', updated_at: line.updated_at + 1000 }));
      expect(importTeamArtifact({ projectRoot: dir, artifactPath }).updated).toBe(1);
      expect(await get('a')).toMatchObject({ value: 'tax, corrected', triggers: ['car'] });
      await shutdownBridge();
      // The next export puts them back for everyone, once.
      expect(exportTeamArtifact({ projectRoot: dir, artifactPath }).updated).toBe(1);
      expect(exportTeamArtifact({ projectRoot: dir, artifactPath }).wrote).toBe(false);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).triggers).toEqual(['car']);
    });
  });

  it('removes triggers for everyone when someone removes them', async () => {
    const mate = makeProject('mate');
    const artifactPath = path.join(dir, 'shared');
    await put({ key: 'a', value: 'tax', triggers: ['car'] });
    await shutdownBridge();
    exportTeamArtifact({ projectRoot: dir, artifactPath });
    importTeamArtifact({ projectRoot: mate, artifactPath });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await put({ key: 'a', value: 'tax', triggers: [] });
    await shutdownBridge();
    exportTeamArtifact({ projectRoot: dir, artifactPath });
    importTeamArtifact({ projectRoot: mate, artifactPath });
    await useProject(mate);
    expect((await get('a')).triggers).toBeUndefined();
  });

  it('survives worktree sharing', async () => {
    const other = makeProject('other');
    await put({ key: 'a', value: 'tax', triggers: ['car'] });
    await shutdownBridge();
    reconcileDurableStores(dbFile(), dbFile(other));
    await useProject(other);
    expect((await get('a')).triggers).toEqual(['car']);
  });
});

describe('flo memory curate', () => {
  let printed: string;
  async function curate(plan: unknown, apply = false) {
    const file = path.join(dir, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(plan));
    printed = '';
    for (const method of ['writeln', 'printError', 'printInfo', 'printWarning', 'printSuccess'] as const) {
      vi.spyOn(output, method).mockImplementation(((text = '') => { printed += `${text}\n`; }) as never);
    }
    vi.spyOn(output, 'printTable').mockImplementation(() => {});
    const result = await curateCommand.action!({ flags: { plan: file, apply }, args: [] } as unknown as CommandContext);
    return result as { success: boolean; data?: { before: { places: number[] }; after: { places: number[] } | null; backup?: string } };
  }
  const live = () => rows<{ key: string }>(`SELECT key FROM memory_entries WHERE status = 'active' ORDER BY key`).map((r) => r.key);
  const leftovers = () => fs.readdirSync(path.join(dir, '.moflo')).filter((name) => name.startsWith('curate-'));

  beforeEach(async () => {
    await put({ key: 'cars', value: 'car car', tags: ['wheels'] });
    await put({ key: 'baking', value: 'bread bread', tags: ['food'], triggers: ['violin'] });
    for (let i = 0; i < 9; i++) await put({ key: `noise-${i}`, value: `tax glacier car number ${i}` });
  });
  const merge = { into: 'both', from: ['cars', 'baking'], value: 'river' };
  const queries = [{ query: 'car', expect: ['cars'] }, { query: 'bread', expect: ['baking'] }, { query: 'violin', expect: ['baking'] }];

  it('tries the plan on a copy and changes nothing', async () => {
    const result = await curate({ queries, merge: [merge] });
    expect(result).toMatchObject({ success: true, data: { before: { places: [1, 1, 1] }, after: { places: [1, 1, 1] } } });
    expect(live()).toContain('cars');
    expect(live()).not.toContain('both');
    expect(leftovers()).toEqual([]);
  });

  it('applies it with the wording, phrases and tags of the lessons it removes', async () => {
    const result = await curate({ queries, merge: [merge] }, true);
    expect(result.success).toBe(true);
    expect(live()).toContain('both');
    expect(live()).not.toContain('cars');
    expect((await get('both')).triggers).toEqual(['cars: car car', 'violin', 'baking: bread bread']);
    expect((await get('both') as unknown as { tags: string[] }).tags).toEqual(expect.arrayContaining(['wheels', 'food']));
    expect((await find('violin'))[0].key).toBe('both');
    expect(fs.existsSync(result.data!.backup!)).toBe(true);
  });

  it('keeps the end of a long lesson too, and embeds everything before it finishes', async () => {
    const long = `${'word '.repeat(450)}violin at the very end`;
    await put({ key: 'cars', value: long });
    expect((await curate({ queries: [{ query: 'bread', expect: ['baking'] }], merge: [merge] }, true)).success).toBe(true);
    const triggers = (await get('both')).triggers!;
    expect(triggers.slice(0, 3).join(' ')).toBe(`cars: ${long}`);
    expect(triggers.every((t) => t.length <= MAX_PHRASE_CHARS)).toBe(true);
    expect(rows<{ n: number }>('SELECT COUNT(*) AS n FROM search_phrase_vectors')[0].n).toBe(triggers.length);
  });

  it('refuses a plan after which fewer searches find their lesson', async () => {
    const result = await curate({ queries, rewrite: [{ key: 'cars', value: 'nothing to see' }] }, true);
    expect(result.success).toBe(false);
    expect(printed).toContain('Fewer searches find their lesson');
    expect((await get('cars')).value).toBe('car car');
    expect(leftovers()).toEqual([]);
  });

  it('gives an earlier merge the wording of lessons that are already deleted', async () => {
    await put({ key: 'both', value: 'river' });
    await deleteEntry({ key: 'cars', namespace: 'learnings' });
    const result = await curate({ queries: [{ query: 'car', expect: ['both'] }], merge: [{ into: 'both', from: ['cars'] }] }, true);
    expect(result.success).toBe(true);
    expect((await get('both')).triggers).toEqual(['cars: car car']);
  });

  it('keeps the wording of a lesson that ends in captured markup, without the markup', async () => {
    const bad = 'glacier car lesson.",\n<parameter name="tags">["a"]';
    const db = new DatabaseSync(dbFile());
    db.prepare(`UPDATE memory_entries SET content = ? WHERE key = 'cars'`).run(bad);
    db.close();
    const result = await curate({ queries, merge: [merge] }, true);
    expect(result.success).toBe(true);
    const [first] = (await get('both')).triggers!;
    expect(first).toContain('glacier car lesson');
    expect(first).not.toContain('<parameter');
  });

  it.each([
    [{ queries: [] }, 'needs "queries"'],
    [{ queries, merge: [{ into: 'both', from: ['nope'], value: 'x' }] }, 'no lesson "nope"'],
    [{ queries, merge: [{ into: 'both', from: ['cars'] }] }, 'needs a "value"'],
    [{ queries, merge: [merge], retire: ['cars'] }, 'appears twice'],
    [{ queries, merge: [{ ...merge, triggers: 'EACCES' }] }, 'must be lists'],
    [{ queries: [{ query: 'car', expect: ['cars'] }], retire: ['cars'] }, 'expects only lessons the plan retires'],
  ])('rejects a plan that cannot be right: %j', async (plan, message) => {
    const before = live();
    expect((await curate(plan, true)).success).toBe(false);
    expect(printed).toContain(message);
    expect(live()).toEqual(before);
  });

  it('can be run again after it was interrupted', async () => {
    const plan = { queries, merge: [merge], retire: ['noise-0', 'noise-1'] };
    await put({ key: 'both', value: 'river', triggers: ['cars: car car', 'violin', 'baking: bread bread'] });
    for (const key of ['cars', 'baking', 'noise-0']) await deleteEntry({ key, namespace: 'learnings' });
    expect((await curate(plan, true)).success).toBe(true);
    expect(live()).not.toContain('noise-1');
    expect((await get('both')).triggers).toEqual(['cars: car car', 'violin', 'baking: bread bread']);
  });

  it.each(['cars', 'baking', 'noise-0'])('does not overwrite or delete a lesson another session changed while it measured: %s', async (key) => {
    const plan = { queries, rewrite: [{ key: 'baking', value: 'bread', triggers: ['violin'] }], merge: [{ into: 'both', from: ['cars'], value: 'car' }], retire: ['noise-0'] };
    const report = curate(plan, true);
    vi.spyOn(output, 'printTable').mockImplementation(() => {
      const db = new DatabaseSync(dbFile());
      db.exec(`UPDATE memory_entries SET content = 'car, newer' WHERE key = '${key}'`);
      db.close();
    });
    expect((await report).success).toBe(false);
    expect(printed).toContain('another session changed');
    expect((await get(key)).value).toBe('car, newer');
    expect(live()).not.toContain('both');
  });

  it('says which merges no search asks about', async () => {
    await curate({ queries: [{ query: 'glacier', expect: ['noise-1'] }], merge: [merge] });
    expect(printed).toMatch(/not measured: both/);
  });

  it('measures the store as it is when the plan only has searches', async () => {
    expect(await curate({ queries })).toMatchObject({ success: true, data: { before: { places: [1, 1, 1] }, after: null } });
  });
});

it('stores phrases through storeEntry with metadata as text', async () => {
  await storeEntry({ key: 'a', value: 'tax', namespace: 'learnings', metadata: JSON.stringify({ triggers: ['car'] }), upsert: true });
  expect((await find('car'))[0].key).toBe('a');
});
