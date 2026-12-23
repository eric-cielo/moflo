/**
 * In-memory index behind memory search.
 *
 * Search used to read every row of the store and JSON.parse every embedding on
 * each call. This keeps the decoded vectors and a keyword index in memory, and
 * asks SQLite only for what changed since the last search.
 *
 * Every vector is compared, not an approximate subset: for the store sizes moflo
 * sees that takes milliseconds, and the approximate graph missed about half of
 * the true best matches.
 *
 * @module cli/memory/search-index
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execRows, searchCandidateCap } from './bridge-core.js';
import type { SqlJsLikeDatabase } from './daemon-backend.js';
import { phrasesOf } from './search-phrases.js';

const K1 = 1.2;
const B = 0.75;
/** What a word can score at most, however often it appears. */
const MAX_WORD_SCORE = K1 + 1;
/** How much of an entry a search returns; `memory_retrieve` gives the rest. */
const PREVIEW_CHARS = 700;
/** Rows fetched per statement; SQLite limits the number of parameters. */
const FETCH_CHUNK = 400;
/** Shorter words match only exactly; too many longer ones start with them. */
const MIN_STEM = 4;
/** Rebuild once this share of a namespace is removed or replaced rows. */
const MAX_DEAD_SHARE = 0.25;

const STOPWORDS = new Set(
  'the an and or of to in on for from with is are be not no when that this it its by as at'.split(' '),
);
/** Scripts written without spaces between words. */
const UNSPACED = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}';
const WORD = new RegExp(`[${UNSPACED}]+|(?:(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}])+`, 'gu');
const STARTS_UNSPACED = new RegExp(`^[${UNSPACED}]`, 'u');

/**
 * The words of a text. `whole` keeps names in one piece (`daemonLock` → `daemonlock`),
 * and `parts` has their pieces (`daemon`, `lock`), so a name is found exactly and by
 * the words in it. A run without spaces gives its characters and pairs of characters.
 */
function split(text: string): { whole: string[]; parts: string[] } {
  const whole: string[] = [];
  const parts: string[] = [];
  for (const [word] of text.normalize('NFC').matchAll(WORD)) {
    if (STARTS_UNSPACED.test(word)) {
      const chars = [...word];
      whole.push(...chars, ...chars.slice(1).map((char, i) => chars[i] + char));
      continue;
    }
    const pieces = word
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .toLowerCase()
      .split(' ')
      .filter((piece) => piece.length > 1);
    if (word.length > 1) whole.push(word.toLowerCase());
    if (pieces.length > 1) parts.push(...pieces);
  }
  return { whole, parts };
}

export function tokenize(text: string): string[] {
  const { whole, parts } = split(text);
  return [...whole, ...parts];
}

function toUnitVector(json: unknown): Float32Array | null {
  if (!json) return null;
  try {
    const vector = Float32Array.from(JSON.parse(String(json)) as number[]);
    return normalize(vector);
  } catch {
    return null;
  }
}

/** Scale to length 1, in place. Null when there is no direction to keep. */
function normalize(vector: Float32Array): Float32Array | null {
  let sum = 0;
  for (const x of vector) sum += x * x;
  const length = Math.sqrt(sum);
  if (!(length > 0) || !Number.isFinite(length)) return null;
  for (let i = 0; i < vector.length; i++) vector[i] /= length;
  return vector;
}

interface Doc {
  id: string;
  key: string;
  createdAt: number;
  /** Changes whenever the row does. */
  stamp: string;
  vector: Float32Array | null;
  words: number;
  /** Set on a search phrase: the entry it finds, and its text. */
  phrase?: { of: string; text: string };
}

class NamespaceIndex {
  docs: Array<Doc | null> = [];
  position = new Map<string, number>();
  /** word → [position, count, position, count, …] */
  postings = new Map<string, number[]>();
  /** In entries. Phrases are left out, so they change no score of an entry without them. */
  totalWords = 0;
  /** Entry → the ids of its search phrases, which are matched like entries of their own. */
  private phrases = new Map<string, string[]>();
  private phraseCount = 0;

  /** Everything a query is compared with: entries and their phrases. */
  get size(): number {
    return this.position.size;
  }

  hasPhrases(id: string): boolean {
    return this.phrases.has(id);
  }

  get entryCount(): number {
    return this.size - this.phraseCount;
  }

  addPhrases(entry: Omit<Doc, 'words'>, texts: string[]): void {
    if (texts.length === 0) return;
    const ids = texts.map((_, n) => `${entry.id}#${n}`);
    texts.forEach((text, n) => {
      this.add({ ...entry, id: ids[n], key: '', vector: null, phrase: { of: entry.id, text } }, text);
    });
    this.phrases.set(entry.id, ids);
    this.phraseCount += ids.length;
  }

  add(doc: Omit<Doc, 'words'>, content: string): void {
    this.remove(doc.id);
    const counts = new Map<string, number>();
    const words = tokenize(`${doc.key} ${content}`);
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
    const at = this.docs.push({ ...doc, words: words.length }) - 1;
    this.position.set(doc.id, at);
    if (!doc.phrase) this.totalWords += words.length;
    for (const [word, count] of counts) {
      const list = this.postings.get(word);
      if (list) list.push(at, count);
      else this.postings.set(word, [at, count]);
    }
  }

  remove(id: string): void {
    const at = this.position.get(id);
    if (at === undefined) return;
    if (!this.docs[at]!.phrase) this.totalWords -= this.docs[at]!.words;
    this.docs[at] = null;
    this.position.delete(id);
    const phrases = this.phrases.get(id);
    if (!phrases) return;
    this.phrases.delete(id);
    this.phraseCount -= phrases.length;
    for (const phrase of phrases) this.remove(phrase);
  }

  /**
   * Where `word` occurs, as [position, count, …]. A longer word that starts with it
   * counts half: `hook` also finds `hooks`, and `hooks` finds `hook`.
   */
  occurrences(word: string): number[] {
    const exact = this.postings.get(word) ?? [];
    const stem = word.length > MIN_STEM && word.endsWith('s') ? word.slice(0, -1) : word;
    if (stem.length < MIN_STEM) return exact;
    const counts = new Map<number, number>();
    for (const [other, list] of this.postings) {
      if (!other.startsWith(stem)) continue;
      const weight = other === word ? 1 : 0.5;
      for (let i = 0; i < list.length; i += 2) counts.set(list[i], (counts.get(list[i]) ?? 0) + weight * list[i + 1]);
    }
    return [...counts].flat();
  }

  get mostlyDead(): boolean {
    return this.docs.length > 100 && 1 - this.size / this.docs.length > MAX_DEAD_SHARE;
  }
}

// #1262 lever #1 (dedup-by-source): collapse multiple representations of the
// SAME underlying source to one result slot. Dogfooding showed a dense query's
// top-8 is routinely ~40% duplicates — e.g. one file indexed in code-map as
// `file:<path>` AND in patterns as `pattern:file:<path>` (before a reindex clears those), or a test surfaced as
// both `file:<path>` and `test-file:<path>`. Path-bearing keys reduce to their
// path; symbol/chunk/learning keys keep their own identity (a `pattern:class:X`
// symbol view is NOT the same source as the file, so it survives separately).
// Operates purely on logical DB keys (always forward-slash), so platform-agnostic.
export function sourceIdOf(key: string): string {
  const pathMatch = key.match(/^(?:pattern:)?(?:file|test-file|dir):(.+)$/);
  if (pathMatch) return `src:${pathMatch[1]}`;
  return key.startsWith('pattern:') ? key.slice('pattern:'.length) : key;
}

export function preview(content: string, max = PREVIEW_CHARS): string {
  return content.length > max ? `${content.slice(0, max)}...` : content;
}

export interface IndexHit {
  id: string;
  key: string;
  namespace: string;
  score: number;
  /** Similarity of meaning, 0 to 1. Zero without an embedding. */
  semantic: number;
  /** Share of the query's words found, weighted by how rare each one is. */
  keyword: number;
}

/** 1 means every query word appears as often as is usual for one entry. */
function keywordScore(ratio: number): number {
  return ratio <= 1 ? 0.9 * ratio : 0.9 + (0.1 * (ratio - 1)) / (MAX_WORD_SCORE - 1);
}

/** `code-map` keys of single source files, relative to the project root. */
const CODE_NAMESPACE = 'code-map';
const FILE_KEY = 'file:';
/** Longer files are generated or data; reading them would drown the rest. */
const MAX_SOURCE_BYTES = 512 * 1024;
const SOURCE_CHECK_INTERVAL_MS = 10_000;
/** In a very large project, later searches read the files this one had no time for. */
const SOURCE_READ_BUDGET_MS = 1_500;

/**
 * The words inside the project's source files. The store holds only the names a file
 * declares, which cannot answer a question about what the code does.
 */
class SourceWords extends NamespaceIndex {
  private nextCheckAt = -Infinity;

  constructor(private readonly root: string) { super(); }

  emptied(): SourceWords { return new SourceWords(this.root); }

  /** Reread the files that changed since the last look. */
  refresh(keys: Iterable<string>, force: boolean): void {
    const startedAt = Date.now();
    if (!force && startedAt < this.nextCheckAt) return;
    const deadline = startedAt + SOURCE_READ_BUDGET_MS;
    let unread = false;
    const live = new Set<string>();
    for (const key of keys) {
      const file = path.resolve(this.root, key.slice(FILE_KEY.length));
      if (!file.startsWith(this.root + path.sep)) continue;
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) continue;
        live.add(key);
        const stamp = `${stat.mtimeMs}|${stat.size}`;
        const at = this.position.get(key);
        if (at !== undefined && this.docs[at]!.stamp === stamp) continue;
        if (Date.now() > deadline) {
          unread = true;
          continue;
        }
        this.add({ id: key, key: '', createdAt: 0, stamp, vector: null }, `${key}\n${fs.readFileSync(file, 'utf8')}`);
      } catch {
        // Gone or unreadable: its names are still searched.
      }
    }
    for (const key of [...this.position.keys()]) if (!live.has(key)) this.remove(key);
    // Looking at every file takes longer in a larger project, so do it less often there.
    const took = Date.now() - startedAt;
    this.nextCheckAt = unread ? -Infinity : startedAt + Math.max(SOURCE_CHECK_INTERVAL_MS, 100 * took);
  }
}

/**
 * How well each entry of `indexes` matches the words, 0 to 1. One list per index, by
 * position.
 */
function matchWords(indexes: NamespaceIndex[], query: { whole: string[]; parts: string[] }, floor: number): Float64Array[] {
  const found = indexes.map((index) => new Float64Array(index.docs.length));
  // Rarity counts entries, not phrases: a word in all of one entry's phrases is still rare.
  const total = indexes.reduce((sum, index) => sum + index.entryCount, 0);
  if (total === 0) return found;
  const averageWords = Math.max(1, indexes.reduce((sum, index) => sum + index.totalWords, 0) / total);
  const words = [...new Set([...query.whole, ...query.parts])].filter((word) => !STOPWORDS.has(word));
  let bestPossible = 0;
  for (const word of words) {
    const lists = indexes.map((index) => index.occurrences(word));
    let inDocs = 0;
    lists.forEach((list, s) => {
      const withPhrases = new Set<string>();
      for (let i = 0; i < list.length; i += 2) {
        const doc = indexes[s].docs[list[i]];
        const entry = doc?.phrase?.of ?? doc?.id;
        if (entry === undefined) continue;
        if (indexes[s].hasPhrases(entry)) withPhrases.add(entry);
        else inDocs++;
      }
      inDocs += withPhrases.size;
    });
    // A name nobody wrote in one piece says nothing against entries with its parts.
    if (inDocs === 0 && query.parts.length > 0 && !query.parts.includes(word)) continue;
    const rarity = Math.log((total - inDocs + 0.5) / (inDocs + 0.5) + 1);
    bestPossible += rarity;
    lists.forEach((list, s) => {
      for (let i = 0; i < list.length; i += 2) {
        const doc = indexes[s].docs[list[i]];
        if (!doc) continue;
        const count = list[i + 1];
        found[s][list[i]] += rarity * (count * MAX_WORD_SCORE) / (count + K1 * (1 - B + B * (doc.words / averageWords)));
      }
    });
  }
  if (bestPossible === 0) return found;
  // Matching a word that most entries contain proves little: enough to be listed, not
  // enough to look certain.
  const strength = Math.min(1, Math.max(floor, bestPossible / (0.5 * Math.log(total + 1))));
  return found.map((scores) => scores.map((score) => strength * keywordScore(score / bestPossible)));
}

export class MemorySearchIndex {
  private namespaces = new Map<string, NamespaceIndex>();
  /** Namespace → database version it was last compared with. */
  private checked = new Map<string, string>();
  private connection: SqlJsLikeDatabase | null = null;
  private source: SourceWords | null;

  /** `projectRoot`: where the files named in `code-map` are. Null to search names only. */
  constructor(projectRoot: string | null = null) {
    this.source = projectRoot ? new SourceWords(projectRoot) : null;
  }

  /**
   * Bring `namespace` (or all of them) up to date and return how many rows had to
   * be read. Zero when nothing changed.
   */
  refresh(db: SqlJsLikeDatabase, namespace: string): number {
    if (this.connection !== db) {
      // The version below is only comparable within one connection.
      this.connection = db;
      this.checked.clear();
    }
    const rowsRead = this.refreshEntries(db, namespace);
    if (namespace === 'all' || namespace === CODE_NAMESPACE) this.refreshSource(rowsRead > 0);
    return rowsRead;
  }

  private refreshSource(force: boolean): void {
    if (!this.source) return;
    if (this.source.mostlyDead) this.source = this.source.emptied();
    const keys = (this.namespaces.get(CODE_NAMESPACE)?.docs ?? []).flatMap((doc) => (doc?.key.startsWith(FILE_KEY) ? [doc.key] : []));
    this.source.refresh(keys, force);
  }

  private refreshEntries(db: SqlJsLikeDatabase, namespace: string): number {
    const version = databaseVersion(db);
    if (this.checked.get(namespace) === version) return 0;

    let names = [namespace];
    if (namespace === 'all') {
      names = execRows(db, `SELECT DISTINCT namespace FROM memory_entries WHERE status = 'active'`).map((r) => String(r.namespace));
      for (const known of this.namespaces.keys()) if (!names.includes(known)) this.namespaces.delete(known);
    }
    let rowsRead = 0;
    for (const name of names) {
      if (this.checked.get(name) !== version) rowsRead += this.refreshNamespace(db, name);
      this.checked.set(name, version);
    }
    this.checked.set(namespace, version);
    return rowsRead;
  }

  /**
   * Run a write that changes nothing the index holds, such as usage counts, without
   * making the next search check every entry again.
   */
  ignoringOwnWrite(db: SqlJsLikeDatabase, write: () => void): void {
    const before = databaseVersion(db);
    write();
    const after = databaseVersion(db);
    // Another process wrote at the same moment: let the next search find out what.
    if (before.split('|')[0] !== after.split('|')[0]) return;
    for (const [name, version] of this.checked) if (version === before) this.checked.set(name, after);
  }

  private refreshNamespace(db: SqlJsLikeDatabase, name: string): number {
    // Newest first, so the newest entries are the ones kept past the cap.
    const current = execRows(db, `
      SELECT id, updated_at, octet_length(content) AS c, octet_length(embedding) AS e, octet_length(metadata) AS m
      FROM memory_entries
      WHERE status = 'active' AND namespace = ?
      ORDER BY created_at DESC
      LIMIT ${searchCandidateCap()}
    `, [name]);
    let index = this.namespaces.get(name) ?? new NamespaceIndex();
    if (index.mostlyDead) index = new NamespaceIndex();
    this.namespaces.set(name, index);

    const stamps = new Map(current.map((r) => [String(r.id), `${r.updated_at}|${r.c}|${r.e}|${r.m}`]));
    for (const doc of [...index.docs]) if (doc && !doc.phrase && !stamps.has(doc.id)) index.remove(doc.id);
    const changed = [...stamps].filter(([id, stamp]) => {
      const at = index.position.get(id);
      return at === undefined || index.docs[at]!.stamp !== stamp;
    });
    for (let i = 0; i < changed.length; i += FETCH_CHUNK) {
      const chunk = changed.slice(i, i + FETCH_CHUNK).map(([id]) => id);
      const rows = execRows(db, `
        SELECT id, key, content, embedding, metadata, created_at FROM memory_entries
        WHERE id IN (${chunk.map(() => '?').join(',')})
      `, chunk);
      for (const row of rows) {
        const id = String(row.id);
        const doc = {
          id,
          // Fallback id-prefix when the key is missing (#845).
          key: row.key ? String(row.key) : id.substring(0, 15),
          createdAt: Number(row.created_at) || 0,
          stamp: stamps.get(id)!,
          vector: toUnitVector(row.embedding),
        };
        index.add(doc, String(row.content ?? ''));
        index.addPhrases(doc, phrasesOf(row.metadata));
      }
    }
    return changed.length;
  }

  /** How many entries a search of `namespace` compares. */
  count(namespace: string): number {
    if (namespace !== 'all') return this.namespaces.get(namespace)?.entryCount ?? 0;
    return [...this.namespaces.values()].reduce((sum, index) => sum + index.entryCount, 0);
  }

  private phraseDocs(namespace: string): Doc[] {
    const indexes = namespace === 'all' ? [...this.namespaces.values()] : [this.namespaces.get(namespace)];
    return indexes.flatMap((index) => (index?.docs ?? []).filter((doc): doc is Doc => !!doc?.phrase));
  }

  phrasesWithoutVector(namespace: string): string[] {
    return [...new Set(this.phraseDocs(namespace).filter((doc) => !doc.vector).map((doc) => doc.phrase!.text))];
  }

  /** Phrase → its embedding, as stored. */
  setPhraseVectors(vectors: Map<string, string>): void {
    if (vectors.size === 0) return;
    for (const doc of this.phraseDocs('all')) {
      const json = vectors.get(doc.phrase!.text);
      if (json) doc.vector = toUnitVector(json);
    }
  }

  /** Entries at or above `threshold`, best first. Call {@link refresh} before it. */
  search(query: string, queryVector: ArrayLike<number> | null, options: { namespace: string; limit: number; threshold: number }): IndexHit[] {
    const { namespace, limit, threshold } = options;
    const scope = namespace === 'all'
      ? [...this.namespaces]
      : [...this.namespaces].filter(([name]) => name === namespace);
    const total = this.count(namespace);
    if (total === 0) return [];
    const vector = queryVector ? normalize(Float32Array.from(queryVector)) : null;
    const words = split(query);
    // Without the model, words are all there is to go by.
    const floor = vector ? 0.5 : 1;
    const named = matchWords(scope.map(([, index]) => index), words, floor);
    const inSource = this.source && scope.some(([name]) => name === CODE_NAMESPACE)
      ? matchWords([this.source], words, floor)[0]
      : null;

    const hits: Array<IndexHit & { createdAt: number }> = [];
    scope.forEach(([name, index], s) => {
      /** Entries with phrases, each once, by its best match. */
      const best = new Map<string, IndexHit & { createdAt: number }>();
      index.docs.forEach((doc, at) => {
        if (!doc) return;
        let keyword = named[s][at];
        const sourceAt = inSource && name === CODE_NAMESPACE && !doc.phrase ? this.source!.position.get(doc.key) : undefined;
        // A file is judged by its names and its code alike.
        if (sourceAt !== undefined) keyword = (keyword + inSource![sourceAt]) / 2;
        let semantic = 0;
        if (vector && doc.vector && doc.vector.length === vector.length) {
          for (let i = 0; i < vector.length; i++) semantic += vector[i] * doc.vector[i];
        }
        // Meaning alone scores as it always has, so an entry sharing no word with the
        // query is still found. Matching words close the rest of the gap to 1.
        const base = 0.7 * semantic;
        const score = vector ? base + (1 - base) * keyword : keyword;
        if (score < threshold) return;
        const entry = doc.phrase ? index.docs[index.position.get(doc.phrase.of)!]! : doc;
        const hit = { id: entry.id, key: entry.key, namespace: name, score, semantic, keyword, createdAt: entry.createdAt };
        if (!index.hasPhrases(entry.id)) hits.push(hit);
        else if (score > (best.get(entry.id)?.score ?? -Infinity)) best.set(entry.id, hit);
      });
      hits.push(...best.values());
    });
    hits.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
    return hits.slice(0, limit).map(({ createdAt: _createdAt, ...hit }) => hit);
  }
}

/** Changes after any write: `data_version` sees other connections, `total_changes` this one. */
function databaseVersion(db: SqlJsLikeDatabase): string {
  const [other] = execRows(db, 'PRAGMA data_version');
  const [own] = execRows(db, 'SELECT total_changes() AS n');
  return `${other?.data_version}|${own?.n}`;
}

const indexByPath = new Map<string, MemorySearchIndex>();
const indexByConnection = new WeakMap<object, MemorySearchIndex>();

/** The index for one database, kept when the bridge reopens its connection. */
export function searchIndexFor(db: SqlJsLikeDatabase, dbPath: string): MemorySearchIndex {
  // Every in-memory database has the same path.
  const store = dbPath === ':memory:' ? indexByConnection : indexByPath;
  const key = (dbPath === ':memory:' ? db : dbPath) as never;
  let index = store.get(key);
  if (!index) {
    // The store is always <project>/.moflo/moflo.db.
    const inProject = path.basename(path.dirname(dbPath)) === '.moflo';
    store.set(key, (index = new MemorySearchIndex(inProject ? path.dirname(path.dirname(path.resolve(dbPath))) : null)));
  }
  return index;
}
