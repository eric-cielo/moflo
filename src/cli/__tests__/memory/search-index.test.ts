/**
 * Memory search through the real bridge and a real database.
 *
 * Search ignored its index for months and every test stayed green: the index tests
 * switched the bridge off, and the tool tests replaced the search. Nothing is replaced
 * here except the embedding model, so a search that goes back to reading the whole
 * store, or ranks worse, fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { _resetProjectRootForTest, shutdownBridge } from '../../memory/bridge-core.js';
import { setBridgeEmbedderForTest } from '../../memory/bridge-embedder.js';
import { bridgeDeleteEntry, bridgeStoreEntry } from '../../memory/memory-bridge.js';
import { searchEntries } from '../../memory/entries-read.js';
import { MemorySearchIndex, tokenize } from '../../memory/search-index.js';
import { checkMemorySearchIndex } from '../../commands/doctor-checks-memory.js';
import { memoryTools } from '../../mcp-tools/memory-tools.js';

/** Topics the stand-in model understands; any other text means nothing to it. */
const TOPICS: Record<string, number> = { car: 1, automobile: 1, vehicle: 1, bread: 2, bakery: 2 };
let embedded: string[] = [];
const embedder = {
  model: 'test', dimensions: 384,
  async embed(text: string) {
    embedded.push(text);
    const vector = new Float32Array(384);
    const topics = (text.toLowerCase().match(/[a-z]+/g) ?? []).filter((word) => TOPICS[word]);
    for (const word of topics) vector[TOPICS[word]] += 1;
    // Unknown text gets a direction of its own, so it resembles nothing else.
    if (topics.length === 0) for (const char of text) vector[10 + ((char.codePointAt(0)! * 31 + vector.length) % 370)] += 1;
    return vector;
  },
};

let dir: string;
let dbPath: string;
let savedEnv: Record<string, string | undefined>;

async function store(namespace: string, entries: Record<string, string>) {
  for (const [key, value] of Object.entries(entries)) {
    const stored = await bridgeStoreEntry({ key, value, namespace, upsert: true });
    expect(stored).toMatchObject({ success: true });
  }
}
async function search(query: string, namespace = 'all', threshold = 0) {
  const result = await searchEntries({ query, namespace, limit: 10, threshold });
  expect(result.success).toBe(true);
  return { ...result, keys: result.results.map((r) => r.key) };
}
/** Write as another process would: through its own connection. */
function elsewhere(sql: string, ...params: Array<string | number>) {
  const other = new DatabaseSync(dbPath);
  try { other.prepare(sql).run(...params); } finally { other.close(); }
}

/** Many entries at once; the bridge limits how fast one process may store. */
async function fill(count: number, text: (i: number) => string) {
  await store('learnings', { k0: text(0) });
  for (let i = 1; i < count; i++) {
    elsewhere(`INSERT INTO memory_entries (id, key, namespace, content, created_at, updated_at, status) VALUES (?, ?, 'learnings', ?, 1, 1, 'active')`, `fill-${i}`, `k${i}`, text(i));
  }
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'moflo-search-'));
  fs.mkdirSync(path.join(dir, '.moflo'));
  dbPath = path.join(dir, '.moflo', 'moflo.db');
  savedEnv = { CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, MOFLO_DISABLE_DAEMON_ROUTING: process.env.MOFLO_DISABLE_DAEMON_ROUTING };
  process.env.CLAUDE_PROJECT_DIR = dir;
  process.env.MOFLO_DISABLE_DAEMON_ROUTING = '1';
  await shutdownBridge();
  _resetProjectRootForTest();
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
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the store is read once', () => {
  it('reads nothing on the second search, and only what changed after that', async () => {
    await store('code-map', { one: 'first entry', two: 'second entry', three: 'third entry' });
    expect((await search('entry')).rowsRead).toBe(3);
    expect((await search('something else')).rowsRead).toBe(0);
    await store('code-map', { four: 'fourth entry' });
    const after = await search('fourth');
    expect(after.rowsRead).toBe(1);
    expect(after.keys[0]).toBe('four');
  });

  it('keeps the index when the bridge reopens the database', async () => {
    await store('code-map', { one: 'first entry', two: 'second entry' });
    await search('entry');
    await shutdownBridge();
    expect((await search('entry')).rowsRead).toBe(0);
  });

  it('does not check the store again because a search recorded its own usage', async () => {
    await store('learnings', { one: 'first entry' });
    const refresh = vi.spyOn(MemorySearchIndex.prototype as unknown as { refreshNamespace(): number }, 'refreshNamespace');
    await search('entry');
    const other = new DatabaseSync(dbPath);
    expect(other.prepare('SELECT SUM(access_count) AS n FROM memory_entries').get()).toEqual({ n: 1 });
    other.close();
    refresh.mockClear();
    await search('entry');
    expect(refresh).not.toHaveBeenCalled();
    refresh.mockRestore();
  });

  it('embeds a repeated question once', async () => {
    await store('code-map', { one: 'first entry' });
    await store('patterns', { two: 'second entry' });
    embedded = [];
    await search('same question', 'code-map');
    await search('same question', 'patterns');
    expect(embedded).toEqual(['same question']);
  });
});

describe('results stay current', () => {
  it('sees an entry changed in place, and drops a deleted one', async () => {
    await store('learnings', { a: 'about postgres', b: 'about redis' });
    await search('postgres');
    await store('learnings', { a: 'about kafka' });
    expect((await search('kafka', 'learnings', 0.5)).keys).toEqual(['a']);
    expect((await search('postgres', 'learnings', 0.5)).keys).toEqual([]);
    await bridgeDeleteEntry({ key: 'b', namespace: 'learnings' });
    expect((await search('redis')).keys).not.toContain('b');
  });

  it('sees what another process adds, changes and removes', async () => {
    await store('learnings', { a: 'about postgres', b: 'about redis' });
    await search('postgres');
    elsewhere(`INSERT INTO memory_entries (id, key, namespace, content, created_at, updated_at, status) VALUES ('x1', 'c', 'other', 'about kafka', 1, 1, 'active')`);
    expect((await search('kafka', 'all', 0.5)).keys).toEqual(['c']);
    elsewhere(`UPDATE memory_entries SET content = 'about nginx', updated_at = 2 WHERE id = 'x1'`);
    expect((await search('nginx', 'all', 0.5)).keys).toEqual(['c']);
    elsewhere(`DELETE FROM memory_entries WHERE id = 'x1'`);
    expect((await search('nginx')).keys).not.toContain('c');
  });

  it('stays correct after many entries were replaced', async () => {
    await fill(120, (i) => `old text ${i}`);
    await search('old');
    elsewhere(`UPDATE memory_entries SET content = 'fresh words', updated_at = updated_at + 1 WHERE CAST(substr(key, 2) AS INTEGER) < 60`);
    await search('fresh');
    await store('learnings', { k1: 'unique zebra' });
    expect((await search('zebra', 'learnings', 0.5)).keys).toEqual(['k1']);
    expect((await searchEntries({ query: 'old text', namespace: 'learnings', limit: 500, threshold: 0 })).results).toHaveLength(120);
  });
});

describe('ranking', () => {
  // A fixed set of questions with known answers. Raise the bar when ranking improves; never lower it.
  const FILES: Record<string, string> = {
    'file:src/services/daemonLock.ts': 'exports acquireDaemonLock, releaseDaemonLock',
    'file:src/services/daemonDashboard.ts': 'exports startDashboard, renderPage',
    'file:src/services/portResolver.ts': 'exports resolvePort, isPortFree',
    'file:src/auth/loginForm.tsx': 'exports LoginForm, validatePassword',
    'file:src/auth/session_store.ts': 'exports create_session, expire_session',
    'file:src/http/HTTPServer.ts': 'exports HTTPServer, closeServer',
    'file:src/shop/automobile.ts': 'exports automobile',
    'file:src/shop/bakery.ts': 'exports bakery',
    'file:src/util/block.ts': 'exports blocklist, clockwork, flock, padlock',
    'file:src/util/text.ts': 'the lock the port the session the server of the page',
  };
  const QUESTIONS: Array<[string, string]> = [
    ['daemon lock', 'daemonLock.ts'],
    ['release the daemon lock on exit', 'daemonLock.ts'],
    ['render dashboard page', 'daemonDashboard.ts'],
    ['is the port free', 'portResolver.ts'],
    ['login form accepts an empty password', 'loginForm.tsx'],
    ['expire session', 'session_store.ts'],
    ['http server close', 'HTTPServer.ts'],
    ['resolvePort', 'portResolver.ts'],
    ['car', 'automobile.ts'],
    ['bread', 'bakery.ts'],
  ];

  it('puts the right file first for every question', async () => {
    await store('code-map', FILES);
    const wrong: string[] = [];
    for (const [question, answer] of QUESTIONS) {
      const [first] = (await search(question, 'code-map')).keys;
      if (!first?.endsWith(answer)) wrong.push(`${question}: got ${first}, expected ${answer}`);
    }
    expect(wrong).toEqual([]);
  });

  it('scores a full match above 0.8 and an unrelated entry below 0.5', async () => {
    await store('code-map', FILES);
    const { results } = await search('daemon lock', 'code-map');
    expect(results[0].score).toBeGreaterThanOrEqual(0.8);
    expect(results.every((r) => r.score <= 1)).toBe(true);
    expect((await search('bread', 'code-map', 0.5)).keys).toEqual(['file:src/shop/bakery.ts']);
  });

  it('still finds entries by words when the model fails, and tries the model again next time', async () => {
    await store('code-map', FILES);
    setBridgeEmbedderForTest({ ...embedder, embed: async () => { throw new Error('no model'); } });
    expect((await search('daemon lock', 'code-map')).keys[0]).toContain('daemonLock');
    setBridgeEmbedderForTest(embedder);
    expect((await search('bread', 'code-map')).keys[0]).toContain('bakery');
  });

  it('splits names into words, in any script', () => {
    const words = (text: string) => tokenize(text).sort();
    expect(words('daemonLock')).toEqual(['daemon', 'daemonlock', 'lock']);
    expect(words('daemon-lock HTTPServer v2')).toEqual(['daemon', 'http', 'httpserver', 'lock', 'server', 'v2']);
    expect(words('SQLite')).toContain('sqlite');
    expect(words('Größe пароль')).toEqual(['größe', 'пароль']);
    expect(words('検索機')).toEqual(['検', '検索', '機', '索', '索機'].sort());
    // Marks belong to their letter, however the text encodes them.
    expect(words('ti\u0300m')).toEqual(['tìm']);
    expect(words('हिन्दी')).toEqual(['हिन्दी']);
    // A Latin name directly beside such a script stays whole.
    expect(words('API設定')).toContain('api');
  });

  it('finds a name typed in lowercase or in one piece, and puts its own file first', async () => {
    await store('code-map', {
      'file:a/createProject.ts': 'exports createProject, SQLiteStore',
      'file:a/other.ts': 'create create project project create project files, create a project',
      'file:a/oauth.ts': 'exports OAuthClient on macOS',
    });
    for (const [query, file] of [['createProject', 'createProject'], ['createproject', 'createProject'], ['sqlitestore', 'createProject'], ['sqlite', 'createProject'], ['oauth', 'oauth'], ['macos', 'oauth']]) {
      expect((await search(query, 'code-map', 0.3)).keys[0], query).toContain(file);
    }
  });

  it('does not call a word that most entries contain a confident match', async () => {
    await fill(60, (i) => `update number ${i}`);
    expect((await search('update', 'learnings', 0.8)).keys).toEqual([]);
  });

  it('finds other forms of a word, but prefers the exact one', async () => {
    await store('learnings', { plural: 'hooks run early', exact: 'one hook runs early', other: 'nothing here' });
    expect((await search('hook', 'learnings', 0.5)).keys).toEqual(['exact', 'plural']);
    expect((await search('hooks', 'learnings', 0.5)).keys).toEqual(['plural', 'exact']);
  });

  it('finds a single character in scripts written without spaces', async () => {
    await store('learnings', { a: '死锁问题', b: '其他' });
    expect((await search('锁', 'learnings', 0.5)).keys).toEqual(['a']);
  });
});

describe('memory_search tool', () => {
  const tool = memoryTools.find((t) => t.name === 'memory_search')!;
  type Reply = { error?: string; results: Array<{ key: string; namespace: string; value: string }> };

  it('searches several namespaces in one call and gives each its share', async () => {
    await store('guidance', Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`g${i}`, `deploy deploy deploy ${i}`])));
    await store('code-map', { 'file:deploy.ts': 'exports deploy' });
    await store('tests', { 'other.test.ts': 'deploy' });
    const reply = await tool.handler({ query: 'deploy', namespaces: ['guidance', 'code-map'] }) as Reply;
    const count = (ns: string) => reply.results.filter((r) => r.namespace === ns).length;
    expect([count('guidance'), count('code-map'), count('tests')]).toEqual([5, 1, 0]);
  });

  it('keeps the better copy of a file found in two namespaces', async () => {
    await store('code-map', { 'file:src/a.ts': 'deploy and a lot of other words that make this a weaker match for it' });
    await store('patterns', { 'pattern:file:src/a.ts': 'deploy' });
    const reply = await tool.handler({ query: 'deploy', namespaces: ['code-map', 'patterns'] }) as Reply;
    expect(reply.results.map((r) => r.key)).toEqual(['pattern:file:src/a.ts']);
    // The better copy ranks below another file and gets no slot; the file itself must not vanish.
    await store('patterns', { 'pattern:file:src/b.ts': 'deploy deploy deploy' });
    const one = await tool.handler({ query: 'deploy', namespaces: ['code-map', 'patterns'], limit: 1 }) as Reply;
    expect(one.results.map((r) => r.key.replace('pattern:', '')).sort()).toEqual(['file:src/a.ts', 'file:src/b.ts']);
  });

  it('puts the best result first, whichever namespace it is in', async () => {
    await store('guidance', { weak: 'deploy among many other words that have nothing to do with the question asked here' });
    await store('code-map', { strong: 'deploy' });
    const reply = await tool.handler({ query: 'deploy', namespaces: ['guidance', 'code-map'] }) as Reply;
    expect(reply.results.map((r) => r.key)).toEqual(['strong', 'weak']);
  });

  describe('without a namespace, lessons are not crowded out', () => {
    const docs = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`g${i}`, `deploy release ${i}`]));
    const weaker = (i: number) => `deploy with one of many other words that make this lesson a weaker match ${i}`;
    const lessonsIn = (reply: Reply) => reply.results.filter((r) => r.namespace === 'learnings').length;
    const lessons = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`lesson${i}`, weaker(i)]));
    const ask = async (extra: Record<string, unknown> = {}) => await tool.handler({ query: 'deploy release', threshold: 0, ...extra }) as Reply;

    it('adds up to 4 lessons to the 8 results, best first', async () => {
      await store('guidance', docs(12));
      await store('learnings', lessons(6));
      const reply = await ask();
      expect([reply.results.length, lessonsIn(reply)]).toEqual([12, 4]);
      expect(reply.results.slice(0, 8).every((r) => r.namespace === 'guidance')).toBe(true);
      expect(lessonsIn(await ask({ namespace: 'all' }))).toBe(4);
    });

    it('lists a lesson once when it already ranked among the results', async () => {
      await store('guidance', docs(2));
      await store('learnings', { top: 'deploy release', ...lessons(1) });
      expect((await ask()).results.map((r) => r.key).sort()).toEqual(['g0', 'g1', 'lesson0', 'top']);
    });

    it('adds no lesson that does not match', async () => {
      await store('guidance', docs(9));
      await store('learnings', { bread: 'how the bakery makes bread' });
      expect(lessonsIn(await ask({ threshold: undefined }))).toBe(0);
    });

    it('keeps a small limit small', async () => {
      await store('guidance', docs(12));
      await store('learnings', lessons(6));
      expect((await ask({ limit: 1 })).results).toHaveLength(1);
      expect((await ask({ limit: 4 })).results).toHaveLength(6);
    });

    it('adds nothing when the caller names what to search', async () => {
      await store('guidance', docs(12));
      await store('learnings', lessons(6));
      expect(lessonsIn(await ask({ namespace: 'guidance' }))).toBe(0);
      expect(lessonsIn(await ask({ namespaces: ['guidance', 'code-map'] }))).toBe(0);
    });

    it('counts only the lessons it showed as used', async () => {
      await store('guidance', docs(12));
      await store('learnings', lessons(10));
      const shown = (await ask()).results.filter((r) => r.namespace === 'learnings').map((r) => r.key).sort();
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const used = db.prepare(`SELECT key FROM memory_entries WHERE namespace = 'learnings' AND access_count > 0 ORDER BY key`).all();
        expect(used.map((r) => r.key)).toEqual(shown);
      } finally { db.close(); }
    });
  });

  it('counts a lesson as used when merged copies of a file moved it up', async () => {
    await store('code-map', { 'file:src/a.ts': 'deploy release' });
    await store('patterns', { 'pattern:file:src/a.ts': 'deploy release' });
    await store('learnings', { lesson: 'deploy with many other words that make this a weaker match' });
    const reply = await tool.handler({ query: 'deploy release', namespaces: ['all', 'tests'], threshold: 0, limit: 2 }) as Reply;
    expect(reply.results.map((r) => r.key)).toEqual(['file:src/a.ts', 'lesson']);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(Number(db.prepare(`SELECT access_count n FROM memory_entries WHERE key = 'lesson'`).get()!.n)).toBeGreaterThan(0);
    } finally { db.close(); }
  });

  it('returns enough text to act on for the best three, and a glimpse of the rest', async () => {
    await store('learnings', Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`l${i}`, `deploy ${'x'.repeat(2000)} ${i}`])));
    const reply = await tool.handler({ query: 'deploy', namespace: 'learnings', threshold: 0 }) as Reply;
    expect(reply.results.map((r) => r.value.length)).toEqual([703, 703, 703, 163, 163]);
  });
});

describe('healer check', () => {
  it('passes when searches use the index', async () => {
    await fill(60, (i) => `text ${i}`);
    const check = await checkMemorySearchIndex();
    expect(check.message).toContain('60 entries');
    expect(check.status).toBe('pass');
    const db = new DatabaseSync(dbPath);
    // Checking is not using: these counts decide which learnings look stale.
    expect(db.prepare('SELECT SUM(access_count) AS n FROM memory_entries').get()).toEqual({ n: 0 });
    db.close();
  });

  it('passes on an empty store', async () => {
    expect((await checkMemorySearchIndex()).status).toBe('pass');
  });
});

describe('code-map finds files by what their code says', () => {
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  beforeEach(async () => {
    write('src/a.ts', 'export function run() { retryWithBackoff(); }');
    write('src/b.ts', 'export function stop() { closeSocket(); }');
    await store('code-map', { 'file:src/a.ts': '# a.ts\n\nrun', 'file:src/b.ts': '# b.ts\n\nstop', 'dir:src': '# src\n\nrun, stop' });
  });

  it('finds a word that only the code contains', async () => {
    const found = await search('backoff', 'code-map', 0.3);
    expect(found.keys).toEqual(['file:src/a.ts']);
    expect((await search('backoff', 'all', 0.3)).keys).toEqual(['file:src/a.ts']);
  });

  it('puts the file that declares a name before files that only use it', async () => {
    write('src/c.ts', 'stop(); stop(); stop(); stop(); stop();');
    await store('code-map', { 'file:src/c.ts': '# c.ts' });
    expect((await search('stop', 'code-map')).keys.filter((key) => key.startsWith('file:'))[0]).toBe('file:src/b.ts');
  });

  it('never reads outside the project', async () => {
    const outside = path.join(path.dirname(dir), `${path.basename(dir)}-outside.ts`);
    fs.writeFileSync(outside, 'secretword();');
    try {
      await store('code-map', { [`file:../${path.basename(outside)}`]: '# x' });
      expect((await search('secretword', 'code-map', 0.3)).keys).not.toContain(`file:../${path.basename(outside)}`);
    } finally { fs.rmSync(outside, { force: true }); }
  });

  it('keeps a file first for a word in its name that its code never says', async () => {
    write('src/setup.ts', 'run();');
    write('src/d.ts', 'const setup = 1; ' + 'other(); '.repeat(20));
    await store('code-map', { 'file:src/setup.ts': '# setup.ts (src/setup.ts)', 'file:src/d.ts': '# d.ts' });
    expect((await search('setup', 'code-map')).keys[0]).toBe('file:src/setup.ts');
  });

  it('follows edits and deletions', async () => {
    await search('backoff', 'code-map');
    write('src/b.ts', 'export function stop() { drainQueue(); }');
    fs.rmSync(path.join(dir, 'src/a.ts'));
    const soon = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      expect((await search('drain queue', 'code-map')).keys[0]).toBe('file:src/b.ts');
      expect((await search('backoff', 'code-map', 0.3)).keys).toEqual([]);
    } finally { soon.mockRestore(); }
  });

  it('leaves other namespaces alone', async () => {
    await store('learnings', { 'file:src/a.ts': 'a note' });
    expect((await search('backoff', 'learnings', 0.3)).keys).toEqual([]);
  });
});
