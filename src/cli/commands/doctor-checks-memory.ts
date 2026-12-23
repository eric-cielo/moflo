/**
 * Memory + embeddings + semantic-search checks for `flo doctor`.
 *
 * `checkEmbeddings` is exported for the #639 stale-cache regression test
 * (src/cli/__tests__/commands/doctor-stale-vector-stats.test.ts).
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { memoryDbCandidatePaths } from '../services/moflo-paths.js';
import { errorDetail } from '../shared/utils/error-detail.js';
import { openDaemonDatabase } from '../memory/daemon-backend.js';
import type { HealthCheck } from './doctor-types.js';
import { resolveStateRoot } from '../services/project-root.js';
import { hasMemoryEntriesTable } from '../services/cherry-pick-learnings.js';
import { LEARNINGS_NAMESPACE } from '../services/durable-key-rules.js';
import { readReviewedCount } from '../memory/learnings-audit-state.js';

/** Skew (cached / live count delta) above which the cache is treated as stale. */
const VECTOR_STATS_SKEW_WARN_THRESHOLD = 0.2;

/**
 * Open `dbPath` via the unified node:sqlite factory and return the count of
 * memory_entries rows that have an embedding. Returns null on any error
 * (corrupt DB, missing column, schema mismatch) — every error is treated as
 * "unknown truth", letting the caller fall back to the cached stats rather
 * than masking a healthy DB as broken.
 */
async function countEmbeddedRowsFromDb(dbPath: string): Promise<number | null> {
  try {
    const db = openDaemonDatabase(dbPath);
    try {
      const res = db.exec(
        "SELECT COUNT(*) FROM memory_entries WHERE embedding IS NOT NULL AND embedding != ''",
      );
      const cell = res?.[0]?.values?.[0]?.[0];
      return typeof cell === 'number' ? cell : Number(cell ?? 0);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function checkEmbeddings(): Promise<HealthCheck> {
  const liveDbPath = memoryDbCandidatePaths(resolveStateRoot()).find((p) => existsSync(p));

  // 1. Fast path: read cached vector-stats.json if available
  const statsPath = join(resolveStateRoot(), '.moflo', 'vector-stats.json');
  try {
    if (existsSync(statsPath)) {
      const stats = JSON.parse(readFileSync(statsPath, 'utf8'));
      const count = stats.vectorCount ?? 0;
      const updatedAt = typeof stats.updatedAt === 'number' ? stats.updatedAt : 0;
      const hasHnsw = stats.hasHnsw ?? false;
      const dbSizeKB = stats.dbSizeKB ?? 0;

      // Skew check (#639): cross-check the cached vectorCount against the actual
      // DB; if they differ by more than VECTOR_STATS_SKEW_WARN_THRESHOLD, surface
      // a stale-cache warning rather than displaying a wrong number on the
      // statusline. Cheap signals first — opening memory.db via sql.js loads the
      // whole file. Skip the open when the cache was clearly written after the
      // last DB mutation (mtime check) AND the cached count is non-zero. The
      // count===0 case keeps the open because that's the observed #639 failure
      // mode (cache silently clobbered to zero).
      let dbMtimeMs = 0;
      if (liveDbPath) {
        try { dbMtimeMs = statSync(liveDbPath).mtimeMs; } catch { /* missing — handled below */ }
      }
      const cacheNewerThanDb = updatedAt > 0 && dbMtimeMs > 0 && updatedAt >= dbMtimeMs;
      if (liveDbPath && (count === 0 || !cacheNewerThanDb)) {
        const liveCount = await countEmbeddedRowsFromDb(liveDbPath);
        if (liveCount !== null) {
          const denom = Math.max(liveCount, 1);
          const skew = Math.abs(liveCount - count) / denom;
          if (skew > VECTOR_STATS_SKEW_WARN_THRESHOLD) {
            return {
              name: 'Embeddings',
              status: 'warn',
              message: `vector-stats cache is stale (cached ${count}, DB has ${liveCount} embedded rows — ${Math.round(skew * 100)}% skew)`,
              fix: 'node node_modules/moflo/bin/build-embeddings.mjs',
            };
          }
        }
      }

      if (count === 0) {
        return {
          name: 'Embeddings',
          status: 'warn',
          message: `Memory DB exists (${dbSizeKB} KB) but 0 vectors indexed — documents not embedded`,
          fix: 'npx moflo memory init --force && npx moflo embeddings init',
        };
      }

      const hnswLabel = hasHnsw ? ', HNSW' : '';
      return {
        name: 'Embeddings',
        status: 'pass',
        message: `${count} vectors indexed (${dbSizeKB} KB${hnswLabel})`,
      };
    }
  } catch {
    // Stats file unreadable — fall through to DB check
  }

  // 2. Check if memory DB file exists at all (reuse liveDbPath from above)
  const foundDbPath = liveDbPath ?? null;

  if (!foundDbPath) {
    return {
      name: 'Embeddings',
      status: 'warn',
      message: 'No memory database — embeddings not initialized',
      fix: 'npx moflo memory init --force',
    };
  }

  // 3. DB exists but no stats cache — try querying the DB for entry count
  try {
    const { checkMemoryInitialization } = await import('../memory/memory-initializer.js');
    const info = await checkMemoryInitialization(foundDbPath);
    if (!info.initialized) {
      return {
        name: 'Embeddings',
        status: 'warn',
        message: 'Memory DB exists but not properly initialized',
        fix: 'npx moflo memory init --force',
      };
    }
    const hasVectors = info.features?.vectorEmbeddings ?? false;
    if (!hasVectors) {
      return {
        name: 'Embeddings',
        status: 'warn',
        message: `Memory DB initialized (v${info.version}) but no vector_indexes table`,
        fix: 'npx moflo memory init --force && npx moflo embeddings init',
      };
    }
    return {
      name: 'Embeddings',
      status: 'pass',
      message: `Memory DB initialized (v${info.version}, vectors enabled)`,
    };
  } catch (sqliteError) {
    // node:sqlite open / introspection failed — fall back to file-size heuristic.
    const sqlDetail = errorDetail(sqliteError);
    try {
      const stats = statSync(foundDbPath);
      const sizeMB = (stats.size / 1024 / 1024).toFixed(2);
      return {
        name: 'Embeddings',
        status: 'warn',
        message: `Memory DB exists (${sizeMB} MB) — cannot verify vectors (DB unreadable: ${sqlDetail})`,
        fix: 'npx moflo embeddings init',
      };
    } catch (statError) {
      return { name: 'Embeddings', status: 'warn', message: `Unable to check: DB read failed (${sqlDetail}), stat failed (${errorDetail(statError)})` };
    }
  }
}

export async function checkSemanticQuality(): Promise<HealthCheck> {
  try {
    const { searchEntries } = await import('../memory/memory-initializer.js');
    const result = await searchEntries({
      query: 'test infrastructure health check',
      namespace: 'all',
      limit: 5,
      threshold: 0.1,
    });

    if (!result.success || result.results.length === 0) {
      return {
        name: 'Semantic Quality',
        status: 'warn',
        message: 'No search results (empty database)',
      };
    }

    const scores = result.results.map((r: { score: number }) => r.score);
    const allSame = scores.every((s: number) => s === scores[0]);
    const hasFallback = scores.some((s: number) => s === 0.5);

    if (hasFallback) {
      return {
        name: 'Semantic Quality',
        status: 'fail',
        message: `${scores.length} results, scores include 0.500 fallback (keyword-only, no embeddings)`,
        fix: 'Re-index with: npx moflo embeddings build --force',
      };
    }

    if (allSame && scores.length > 1) {
      return {
        name: 'Semantic Quality',
        status: 'warn',
        message: `${scores.length} results, all scores identical (${scores[0].toFixed(3)}) — degraded search`,
      };
    }

    const topScore = Math.max(...scores);
    return {
      name: 'Semantic Quality',
      status: topScore >= 0.3 ? 'pass' : 'warn',
      message: `${scores.length} results, top ${topScore.toFixed(3)}, varied (semantic search active)`,
    };
  } catch (e) {
    return {
      name: 'Semantic Quality',
      status: 'warn',
      message: `Check failed: ${e instanceof Error ? e.message.split(/\r?\n/)[0] : 'error'}`,
    };
  }
}

/**
 * Prove that a search uses the in-memory index. The same search runs again, through
 * the daemon when there is one, and must not read the store again. It gets three tries,
 * because the indexer may be writing entries at the same time.
 *
 * Results are correct either way, so nothing else notices when the index is bypassed.
 */
export async function checkMemorySearchIndex(): Promise<HealthCheck> {
  const name = 'Memory Search Index';
  try {
    const { searchEntries, getNamespaceCounts } = await import('../memory/memory-initializer.js');
    const { total } = await getNamespaceCounts();
    if (!total) return { name, status: 'pass', message: 'Nothing to search yet' };

    // Threshold 1 returns nothing, so the check does not count as someone using an entry.
    const search = () => searchEntries({ query: 'memory search index check', namespace: 'all', limit: 1, threshold: 1 });
    const first = await search();
    let second = await search();
    // A few rows are normal: something else may have been stored in between.
    const allowed = Math.max(50, total / 10);
    for (let retry = 0; retry < 2 && (second.rowsRead ?? 0) > allowed; retry++) second = await search();
    if (!first.success || !second.success) {
      return { name, status: 'warn', message: `Search failed: ${second.error ?? first.error ?? 'unknown error'}` };
    }
    if (second.rowsRead === undefined) {
      return {
        name,
        status: 'warn',
        message: 'Searches read the whole store each time (the daemon is from an older version)',
        fix: 'npx moflo daemon stop && npx moflo daemon start',
      };
    }
    if (second.rowsRead > allowed) {
      return { name, status: 'fail', message: `A repeated search read ${second.rowsRead} of ${total} entries again, so the index is not used` };
    }
    return { name, status: 'pass', message: `${total} entries, repeated search took ${second.searchTime}ms and read ${second.rowsRead}` };
  } catch (e) {
    return { name, status: 'warn', message: `Check failed: ${errorDetail(e, { firstLineOnly: true })}` };
  }
}

/** Around this many lessons, a relevant one starts to be missing from search results. */
export const LESSONS_BEFORE_REVIEW = 300;

/** Suggests a clean-up once many lessons were added since the last review. */
export async function checkLessonReview(projectRoot: string = resolveStateRoot()): Promise<HealthCheck> {
  const name = 'Lesson Review';
  try {
    const dbPath = memoryDbCandidatePaths(projectRoot).find((p) => existsSync(p));
    if (!dbPath) return { name, status: 'pass', message: 'No lessons yet' };

    const db = openDaemonDatabase(dbPath);
    let total: number;
    try {
      if (!hasMemoryEntriesTable(db)) return { name, status: 'pass', message: 'No lessons yet' };
      const counts = db.exec(
        `SELECT COUNT(*) AS total FROM memory_entries WHERE namespace = ? AND status = 'active'`,
        [LEARNINGS_NAMESPACE],
      );
      total = Number(counts[0]?.values[0]?.[0] ?? 0);
    } finally {
      db.close();
    }

    const reviewed = readReviewedCount(projectRoot);
    const added = Math.max(0, total - (reviewed ?? 0));
    const state = reviewed === undefined ? 'no review recorded here' : `${added} added since the last review`;
    if (added < LESSONS_BEFORE_REVIEW) return { name, status: 'pass', message: `${total} lessons, ${state}` };
    return {
      name,
      status: 'warn',
      message: `${total} lessons, ${state}. Weak ones can hide useful ones in searches`,
      fix: 'Run /optimize-learnings in Claude Code. If they were reviewed in another checkout: flo memory audit-learnings --reviewed',
    };
  } catch (e) {
    return { name, status: 'warn', message: `Check failed: ${errorDetail(e, { firstLineOnly: true })}` };
  }
}
