/**
 * The stored half of search phrases (#1574): keeping them when an entry is rewritten,
 * and their vectors. See search-phrases.ts for what they are.
 *
 * @module cli/memory/phrase-vectors
 */
import { cosineSim, execRows } from './bridge-core.js';
import { bridgeEmbedAll, getBridgeEmbedder } from './bridge-embedder.js';
import type { SqlJsLikeDatabase } from './daemon-backend.js';
import type { MemorySearchIndex } from './search-index.js';
import { PHRASES_MARK, statedPhrases, withPhrases } from './search-phrases.js';

const TABLE_DDL = `CREATE TABLE IF NOT EXISTS search_phrase_vectors (
  model TEXT NOT NULL,
  phrase TEXT NOT NULL,
  embedding TEXT NOT NULL,
  PRIMARY KEY (model, phrase)
)`;
const SQL_CHUNK = 400;
const EMBED_CHUNK = 16;

function storedPhrases(db: SqlJsLikeDatabase, namespace: string, key: string): string[] | undefined {
  const [row] = execRows(db, `SELECT metadata FROM memory_entries WHERE namespace = ? AND key = ? AND status = 'active'`, [namespace, key]);
  return statedPhrases(row?.metadata);
}

/** Whether `metadataJson` asks for other phrases than the entry has. */
export function changesPhrases(db: SqlJsLikeDatabase, namespace: string, key: string, metadataJson: string): boolean {
  const stated = statedPhrases(metadataJson);
  return stated !== undefined && JSON.stringify(stated) !== JSON.stringify(storedPhrases(db, namespace, key) ?? []);
}

/**
 * The metadata to write over an existing entry. A writer that says nothing about
 * phrases keeps the ones there, so correcting a lesson's text does not hide it again;
 * an empty list removes them.
 */
export function keepPhrases(db: SqlJsLikeDatabase, namespace: string, key: string, metadataJson: string): string {
  if (statedPhrases(metadataJson)) return metadataJson;
  const present = storedPhrases(db, namespace, key);
  return present ? JSON.stringify(withPhrases(metadataJson, present)) : metadataJson;
}

function hasTable(db: SqlJsLikeDatabase): boolean {
  return execRows(db, `SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'search_phrase_vectors'`).length > 0;
}

/** Drop the vectors of phrases no entry has any more, and those of another model. */
function sweep(db: SqlJsLikeDatabase, model: string): void {
  db.run(`DELETE FROM search_phrase_vectors WHERE model <> ? OR phrase NOT IN (
    SELECT p.value FROM memory_entries e, json_each(e.metadata, '$.triggers') p
    WHERE e.status = 'active' AND instr(e.metadata, '${PHRASES_MARK}') > 0 AND json_valid(e.metadata) AND p.type = 'text'
  )`, [model]);
}

/** Indexes being filled. A search that arrives meanwhile goes ahead without waiting. */
const filling = new WeakSet<MemorySearchIndex>();

/** How close each phrase with a stored vector is to a question, for searches without the index. */
export function phraseSimilarities(db: SqlJsLikeDatabase, question: number[]): Map<string, number> {
  if (!hasTable(db)) return new Map();
  return new Map(execRows(db, 'SELECT phrase, embedding FROM search_phrase_vectors')
    .map((r) => [String(r.phrase), cosineSim(question, JSON.parse(String(r.embedding)) as number[])]));
}

/**
 * Give the phrases in `index` their vectors: from the table, else from the model, for
 * at most `budgetMs`. The rest wait for the next search and are matched by their words
 * until then.
 */
export async function fillPhraseVectors(db: SqlJsLikeDatabase, index: MemorySearchIndex, namespace: string, budgetMs: number): Promise<void> {
  if (filling.has(index)) return;
  filling.add(index);
  try {
    await fill(db, index, namespace, budgetMs);
  } finally {
    filling.delete(index);
  }
}

async function fill(db: SqlJsLikeDatabase, index: MemorySearchIndex, namespace: string, budgetMs: number): Promise<void> {
  let missing = index.phrasesWithoutVector(namespace);
  if (missing.length === 0) return;
  const deadline = Date.now() + budgetMs;
  const { model } = getBridgeEmbedder();
  if (hasTable(db)) {
    for (let i = 0; i < missing.length; i += SQL_CHUNK) {
      const chunk = missing.slice(i, i + SQL_CHUNK);
      const rows = execRows(db, `SELECT phrase, embedding FROM search_phrase_vectors WHERE model = ? AND phrase IN (${chunk.map(() => '?').join(',')})`, [model, ...chunk]);
      index.setPhraseVectors(new Map(rows.map((r) => [String(r.phrase), String(r.embedding)])));
    }
    missing = index.phrasesWithoutVector(namespace);
  }
  if (missing.length === 0) return;
  for (let i = 0; i < missing.length && Date.now() < deadline; i += EMBED_CHUNK) {
    const chunk = missing.slice(i, i + EMBED_CHUNK);
    const vectors = (await bridgeEmbedAll(chunk)).map((v) => JSON.stringify(Array.from(v)));
    index.setPhraseVectors(new Map(chunk.map((phrase, n) => [phrase, vectors[n]])));
    index.ignoringOwnWrite(db, () => {
      db.run(TABLE_DDL);
      db.run(
        `INSERT OR REPLACE INTO search_phrase_vectors (model, phrase, embedding) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`,
        chunk.flatMap((phrase, n) => [model, phrase, vectors[n]]),
      );
    });
  }
  index.ignoringOwnWrite(db, () => sweep(db, model));
}
