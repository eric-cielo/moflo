/**
 * Bridge embedder — single source of truth for embedding generation
 * inside the sql.js bridge path (`bridgeStoreEntry`, `bridgeGenerateEmbedding`,
 * `bridgeAddToHNSW`).
 *
 * Pre-#648 the bridge read `ctx.mofloDb.embedder`, which is undefined on the
 * `SqlJsHandle` shape — every "successful embed" branch was unreachable, so
 * every store inserted a null-embedded row tagged with the schema default
 * (`'local'`). The successful-path label (`'Xenova/all-MiniLM-L6-v2'`) was
 * dead code. See issue #648 / story #649.
 *
 * This module owns the lazily-initialized `FastembedEmbeddingService` and
 * exposes the canonical model label (`'fast-all-MiniLM-L6-v2'`) so every
 * write path tags rows the same way the indexer (`bin/build-embeddings.mjs`)
 * does. Failures throw — never silently degrade.
 *
 * @module v3/cli/bridge-embedder
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

// `createEmbeddingService` loaded lazily in getService() — see hooks-tools.ts.
import type { IEmbeddingService } from '../embeddings/types.js';
import {
  CANONICAL_EMBEDDING_DIMENSIONS,
  CANONICAL_EMBEDDING_MODEL,
} from '../embeddings/migration/types.js';
import { toFloat32 } from './controllers/_shared.js';
import { errorDetail } from '../shared/utils/error-detail.js';

/**
 * Canonical model label written into `memory_entries.embedding_model`.
 * Aliased from {@link CANONICAL_EMBEDDING_MODEL} for backward compatibility
 * with bridge-side callers; new code in `services/` and `embeddings/` should
 * import the canonical name directly to avoid sideways `memory/` coupling.
 */
export const BRIDGE_EMBEDDING_MODEL = CANONICAL_EMBEDDING_MODEL;

/** Canonical embedding dimension count for the bridge embedder. */
export const BRIDGE_EMBEDDING_DIMENSIONS = CANONICAL_EMBEDDING_DIMENSIONS;

/**
 * `embedding_model` value for rows where the caller intentionally skipped
 * embedding generation (e.g. `generateEmbeddingFlag: false`). Distinct from
 * the schema default `'local'`, which #649 retired as ambiguous — the doctor
 * check in #651 needs this clean separation to tell intentional skips from
 * silent failures.
 */
export const EMBEDDING_MODEL_OPT_OUT = 'none';

/**
 * The legacy schema default for `memory_entries.embedding_model`. New rows
 * should never be tagged with this value — exported only so audits and the
 * #651 doctor check can detect pre-fix residue without re-typing the literal.
 */
export const EMBEDDING_MODEL_LEGACY_DEFAULT = 'local';

/**
 * Namespaces that skip embedding generation in the bridge write path. Rows
 * land with both `embedding` and `embedding_model` NULL (distinct from the
 * opt-out path which still tags rows with `'none'`).
 *
 * Members:
 * - `hive-mind`     — MCP broadcast traffic (msg:*, agent_join, consensus_propose)
 * - `tasklist`      — Spell run records (sp-*) written by spells/core/runner.ts + daemon-dashboard.ts
 * - `epic-state`    — Epic progress (epic-N, story-M) written by commands/epic.ts
 * - `test-bridge-fix` — Single 2026-04-23 row left over from a one-off test
 * - `swarm-agents`, `swarm-topology`, `swarm-tasks`, `swarm-consensus` —
 *   coordinator state written through by `swarm/swarm-persistence.ts` and
 *   read back by key on hydrate, never by similarity (#1492). Embed-skip
 *   ONLY: they are deliberately absent from the purge sets below, because the
 *   swarm must survive an MCP-server restart (Story #806).
 *
 * The rule is enforced at write time AND at backfill time. The writers leave
 * `embedding` NULL; every backfill selector (`bin/build-embeddings.mjs`, the
 * backlog probe in `bin/lib/embedding-backlog.mjs`, `flo memory rebuild-index`)
 * excludes these rows via {@link backfillExclusionSql} or its `bin/` mirror —
 * otherwise NULL reads as "not embedded yet" and the backfill embeds them
 * anyway (#1492). The `bin/` copy is parity-guarded against this set.
 *
 * Membership is also extended by {@link EPHEMERAL_NAMESPACE_PREFIXES} for
 * dynamic-name namespaces (e.g. `doctor-memprobe-<persona>`). Most callers
 * should use {@link isEphemeralNamespace} which checks both sets.
 *
 * See story #729 for the source-trace and rationale. The session-start
 * launcher only purges {@link PURGE_ON_SESSION_START_NAMESPACES} +
 * {@link PURGE_ON_SESSION_START_PREFIXES} — a strict subset that *excludes*
 * `tasklist`, because the dashboard's Flo Runs tab
 * (`daemon-dashboard.ts handleSpells`) reads tasklist; purging it on every
 * session would empty the tab between sessions (#968).
 *
 * `verify` is deliberately NOT here (decided in #1497): `/verify` Step 0 runs a
 * semantic `memory_search` over that namespace to surface prior verdicts for
 * the area being changed, which needs embeddings. Its size is bounded by
 * {@link VERIFY_RETENTION_CAP} instead.
 */
export const EPHEMERAL_NAMESPACES: ReadonlySet<string> = new Set([
  'hive-mind',
  'tasklist',
  'epic-state',
  'test-bridge-fix',
  'swarm-agents',
  'swarm-topology',
  'swarm-tasks',
  'swarm-consensus',
]);

/**
 * Prefix patterns that extend {@link EPHEMERAL_NAMESPACES} for namespaces
 * whose suffix is generated at runtime. Any namespace beginning with one of
 * these prefixes is treated as ephemeral (skips embedding).
 *
 * NOTE — design distinction from {@link PURGE_ON_SESSION_START_PREFIXES}:
 * a namespace can be auto-purgeable WITHOUT being skip-embed. For example,
 * `doctor-memprobe-<persona>` rows are intentionally purged on every
 * session start (the cleanup is best-effort and accumulates across
 * sessions) but MUST still get embeddings — the probe's whole purpose is
 * to validate the embedder is wired (`Memory Access Functional` check
 * asserts `hasEmbedding=true`). Skipping embedding for those rows breaks
 * the doctor check. Put a prefix here only when both properties apply.
 *
 * Currently empty — there's no namespace today that needs both skip-embed
 * AND prefix-match. Kept as an explicit export so the bridge embedder's
 * call site is uniform and future skip-embed prefixes have an obvious
 * home.
 */
export const EPHEMERAL_NAMESPACE_PREFIXES: ReadonlySet<string> = new Set([]);

/**
 * Subset of {@link EPHEMERAL_NAMESPACES} that the session-start launcher
 * hard-purges via `services/ephemeral-namespace-purge.ts`. Excludes
 * `tasklist` — those rows back the dashboard's "Flo Runs" tab and are
 * trimmed by row-count retention instead of bulk purge (#968).
 */
export const PURGE_ON_SESSION_START_NAMESPACES: ReadonlySet<string> = new Set([
  'hive-mind',
  'epic-state',
  'test-bridge-fix',
]);

/**
 * Prefix patterns purged alongside {@link PURGE_ON_SESSION_START_NAMESPACES}
 * by the session-start launcher.
 *
 * Members:
 * - `doctor-memprobe-` — `flo healer`'s `Memory Access` round-trip probe
 *   writes a sentinel into `doctor-memprobe-<persona>` (persona is one of
 *   `subagent`, `swarm-agent`, `hive-mind-worker`, plus test variants).
 * - `doctor-neighbors-` — `flo healer`'s neighbor-traversal probe creates a
 *   fresh `doctor-neighbors-<timestamp>` namespace for each run and seeds
 *   three chunk rows. Unlike memprobe (fixed personas), every healer run
 *   spawns a NEW namespace, so namespace pollution grows linearly with
 *   healer-run count if cleanup races fail.
 *
 * Both probes register an explicit cleanup via `safeDelete`. Post-#1166
 * the doctor also runs an in-process namespace sweep over these prefixes
 * inside `checkMemoryAccessFunctional`'s finally block, so a healthy
 * doctor run leaves zero rows behind. The session-start launcher's
 * prefix-purge is now strictly a safety net for crashed-process residue
 * (the doctor never reached its finally) or pre-#1166 consumer DBs that
 * still carry accumulated probe rows. Auto-purging matches the pattern
 * for `hive-mind`/`epic-state`/`test-bridge-fix`. These rows MUST still
 * get embeddings (see {@link EPHEMERAL_NAMESPACE_PREFIXES} for why) —
 * only their persistence across sessions is curtailed.
 */
export const PURGE_ON_SESSION_START_PREFIXES: ReadonlySet<string> = new Set([
  'doctor-memprobe-',
  'doctor-neighbors-',
]);

/**
 * Return `true` if a namespace is ephemeral — either an exact member of
 * {@link EPHEMERAL_NAMESPACES} or one whose name begins with a prefix in
 * {@link EPHEMERAL_NAMESPACE_PREFIXES}. Callers checking embedding-skip
 * behavior should use this helper rather than `.has()` on the Set directly.
 */
export function isEphemeralNamespace(namespace: string): boolean {
  if (EPHEMERAL_NAMESPACES.has(namespace)) return true;
  for (const prefix of EPHEMERAL_NAMESPACE_PREFIXES) {
    if (namespace.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * SQL match for a namespace set: exact `names` or any `prefixes` (as
 * `LIKE 'p%'`). Returned parenthesised with positional bindings so callers can
 * wrap it in `NOT (...)` or use it as a positive filter; an empty set matches
 * nothing.
 */
export function namespaceMatchSql(
  names: Iterable<string>,
  prefixes: Iterable<string>,
): { sql: string; params: string[] } {
  const exact = [...names];
  const likes = [...prefixes].map((p) => `${p}%`);
  const clauses: string[] = [];
  // Bare column, not COALESCE'd, so positive filters (the session-start purge)
  // keep using the namespace index. Negate via `NOT COALESCE(match, 0)`.
  if (exact.length > 0) clauses.push(`namespace IN (${exact.map(() => '?').join(', ')})`);
  for (let i = 0; i < likes.length; i++) clauses.push('namespace LIKE ?');
  return {
    sql: clauses.length > 0 ? `(${clauses.join(' OR ')})` : '(0)',
    params: [...exact, ...likes],
  };
}

/** {@link namespaceMatchSql} over the ephemeral (embed-skip) namespaces. */
export function ephemeralNamespaceSql(): { sql: string; params: string[] } {
  return namespaceMatchSql(EPHEMERAL_NAMESPACES, EPHEMERAL_NAMESPACE_PREFIXES);
}

/**
 * `AND ...` fragment every embedding backfill appends to its selector (#1492):
 * skip ephemeral namespaces and rows a writer explicitly opted out of
 * (`embedding_model = 'none'`). Both write a NULL `embedding` that means
 * "deliberately unembedded", which the backfill must not read as "pending".
 * Mirrored in `bin/lib/embedding-backlog.mjs` (parity-guarded).
 */
export function backfillExclusionSql(): { sql: string; params: string[] } {
  const ephemeral = ephemeralNamespaceSql();
  return {
    // COALESCE: `namespace` is nullable and `NOT (NULL IN (...))` is NULL,
    // which would silently drop a NULL-namespace row from the backfill.
    sql: `AND NOT COALESCE(${ephemeral.sql}, 0) AND COALESCE(embedding_model, '') <> ?`,
    params: [...ephemeral.params, EMBEDDING_MODEL_OPT_OUT],
  };
}

/**
 * Count of active rows still waiting for a vector: the `missing` field of
 * `.moflo/vector-stats.json`. Shared by both TS writers of that file so they
 * agree with `bin/build-embeddings.mjs`, which already leaves deliberately
 * unembedded rows out. Counting those reports a gap no backfill can close.
 */
export function missingEmbeddingCountSql(): { sql: string; params: string[] } {
  const exclusion = backfillExclusionSql();
  return {
    sql: `SELECT COUNT(*) AS c FROM memory_entries WHERE status = 'active' AND (embedding IS NULL OR embedding = '') ${exclusion.sql}`,
    params: exclusion.params,
  };
}

/**
 * Return `true` if a namespace should be hard-purged on session start —
 * either an exact member of {@link PURGE_ON_SESSION_START_NAMESPACES} or one
 * whose name begins with a prefix in
 * {@link PURGE_ON_SESSION_START_PREFIXES}.
 */
export function shouldPurgeOnSessionStart(namespace: string): boolean {
  if (PURGE_ON_SESSION_START_NAMESPACES.has(namespace)) return true;
  for (const prefix of PURGE_ON_SESSION_START_PREFIXES) {
    if (namespace.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Maximum number of `tasklist` rows kept across session restarts. The
 * session-start retention pass deletes oldest rows beyond this cap, so the
 * dashboard's "Flo Runs" tab shows recent history without unbounded growth
 * (#968). Sized for ~2 weeks of /flo activity at typical use.
 */
export const TASKLIST_RETENTION_CAP = 200;

/**
 * Namespace holding `/verify`'s per-run verdict records (`verify:<slug>:<UTC time>` keys).
 *
 * These used to land in `learnings` (#1375). They are audit exhaust, not
 * distilled insight: each names one commit, one issue, and a criteria list that
 * never applies again, yet they were the LARGEST rows in `learnings` and made
 * up ~30% of it — so every bounded `learnings` search spent slots on them.
 * `learnings` is what an agent searches to find a reusable lesson; a verdict
 * record is never that answer.
 *
 * The verify-before-done gate does NOT read this namespace — `gate.cjs`'s
 * `record-verify-outcome` keys on the `verify:` KEY prefix and takes the
 * verdict from the store call's `metadata`, so moving the rows here left
 * #1332's gate contract untouched.
 */
export const VERIFY_RECORD_NAMESPACE = 'verify';

/**
 * Maximum number of {@link VERIFY_RECORD_NAMESPACE} rows kept across session
 * restarts, trimmed by the same session-start retention pass as `tasklist`.
 *
 * Records are keyed per attempt, so a rerun cannot overwrite an earlier FAIL —
 * growth tracks *attempts*, which is unbounded over a repo's life. Moving unbounded growth from `learnings` into a new namespace
 * and calling it fixed would just relocate the problem, so the cap ships with
 * the move. 200 leaves room for reruns and is still well past the point where an older verdict is still worth
 * consulting: nobody checks issue #200's criteria while working on #1400.
 */
export const VERIFY_RETENTION_CAP = 200;

/**
 * Minimal contract the bridge needs from an embedder. Tests inject a stub
 * via `setBridgeEmbedderForTest`. `embed()` MUST throw on failure — silent
 * `null` returns are what story #649 is fixing.
 *
 * `embedBatch()` is optional so existing test stubs that only implement
 * `embed()` keep working — callers fall back to N x embed() when absent
 * (see `bridgeEmbedAll()` below).
 */
export interface BridgeEmbedder {
  readonly model: string;
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array>;
  embedBatch?(texts: string[]): Promise<Float32Array[]>;
}

let cachedEmbedder: BridgeEmbedder | null = null;
let testOverride: BridgeEmbedder | null = null;

class LazyFastembedBridgeEmbedder implements BridgeEmbedder {
  readonly model = BRIDGE_EMBEDDING_MODEL;
  readonly dimensions = BRIDGE_EMBEDDING_DIMENSIONS;

  // Cache the init promise so concurrent embed() callers all await the same
  // createEmbeddingService rather than racing duplicate instances.
  private servicePromise: Promise<IEmbeddingService> | null = null;

  private getService(): Promise<IEmbeddingService> {
    if (!this.servicePromise) {
      this.servicePromise = (async () => {
        const { createEmbeddingService } = await import('../embeddings/embedding-service.js');
        return createEmbeddingService({
          provider: 'fastembed',
          dimensions: BRIDGE_EMBEDDING_DIMENSIONS,
        });
      })();
    }
    return this.servicePromise;
  }

  async embed(text: string): Promise<Float32Array> {
    const service = await this.getService();
    const result = await service.embed(text);
    return this.assertDim(toFloat32((result as { embedding: Float32Array | number[] }).embedding));
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const service = await this.getService();
    const result = await service.embedBatch(texts);
    const raws = (result as { embeddings: Array<Float32Array | number[]> }).embeddings;
    return raws.map((raw, idx) => this.assertDim(toFloat32(raw), idx));
  }

  private assertDim(vector: Float32Array, idx?: number): Float32Array {
    if (vector.length !== this.dimensions) {
      const where = idx === undefined ? '' : ` at index ${idx}`;
      throw new Error(
        `bridge embedder produced ${vector.length}-dim vector${where}, expected ${this.dimensions}`,
      );
    }
    return vector;
  }
}

/**
 * Resolve the row's embedding fields from either a precomputed vector or a
 * live `embedder.embed()` call. Returns `{ ok: false }` on embedder failure
 * so callers can translate the error into their own result shape — bridge
 * stores return from the function, bulk stores push to a results array.
 */
export type ResolvedEmbedding =
  | { ok: true; json: string; dimensions: number; model: string }
  | { ok: true; json: null; dimensions: 0; model: string | null }
  | { ok: false; reason: string };

/**
 * Build the `embedding` field of a store-entry response from a resolved
 * embedding. Returns `undefined` for skip paths (opt-out and ephemeral) so
 * the caller can pass it straight through.
 */
export function embeddingResponseFrom(
  resolved: Extract<ResolvedEmbedding, { ok: true }>,
): { dimensions: number; model: string } | undefined {
  // json !== null narrows to the embedded variant where model is `string`.
  return resolved.json !== null
    ? { dimensions: resolved.dimensions, model: resolved.model }
    : undefined;
}

export async function resolveBridgeEmbedding(
  value: string,
  precomputed: Float32Array | number[] | undefined,
  generateEmbeddingFlag: boolean | undefined,
  namespace?: string,
): Promise<ResolvedEmbedding> {
  // Ephemeral namespaces (run-tracking, never user knowledge) skip embeddings
  // unconditionally — even precomputed vectors are dropped. Result row has
  // `embedding IS NULL` and `embedding_model IS NULL`. See #729.
  if (namespace && isEphemeralNamespace(namespace)) {
    return { ok: true, json: null, dimensions: 0, model: null };
  }
  const wantsEmbedding = generateEmbeddingFlag !== false && value.length > 0;
  if (!wantsEmbedding) {
    return { ok: true, json: null, dimensions: 0, model: EMBEDDING_MODEL_OPT_OUT };
  }
  const embedder = getBridgeEmbedder();
  if (precomputed) {
    const vector = toFloat32(precomputed);
    return { ok: true, json: JSON.stringify(Array.from(vector)), dimensions: vector.length, model: embedder.model };
  }
  try {
    const vector = await embedder.embed(value);
    return { ok: true, json: JSON.stringify(Array.from(vector)), dimensions: vector.length, model: embedder.model };
  } catch (err) {
    return { ok: false, reason: errorDetail(err) };
  }
}

/**
 * Default chunk size for {@link bridgeEmbedAll}. fastembed processes a batch
 * serially under the hood, so the only thing a giant single call buys is
 * higher peak memory and worse error granularity. 256 keeps peak memory at
 * ~256 x 384 floats x 4B = 384 KiB while staying well above per-call overhead.
 */
export const BRIDGE_EMBED_CHUNK_SIZE = 256;

/**
 * Embed a batch of texts using the active bridge embedder. Internally chunks
 * to {@link BRIDGE_EMBED_CHUNK_SIZE} so callers don't have to think about
 * batch limits — ~50 texts is one chunk; a hypothetical 10k
 * caller does 40 chunks with bounded peak memory.
 *
 * Uses `embedBatch()` when the embedder implements it (one model call per
 * chunk), otherwise falls back to N sequential `embed()` calls so test stubs
 * without batch support still work.
 */
export async function bridgeEmbedAll(
  texts: string[],
  chunkSize: number = BRIDGE_EMBED_CHUNK_SIZE,
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const embedder = getBridgeEmbedder();
  const size = Math.max(1, chunkSize);
  const out: Float32Array[] = new Array(texts.length);

  if (typeof embedder.embedBatch === 'function') {
    for (let start = 0; start < texts.length; start += size) {
      const chunk = texts.slice(start, start + size);
      const vecs = await embedder.embedBatch(chunk);
      for (let i = 0; i < vecs.length; i++) out[start + i] = vecs[i];
    }
    return out;
  }

  for (let i = 0; i < texts.length; i++) out[i] = await embedder.embed(texts[i]);
  return out;
}

/**
 * Resolve the bridge embedder. Returns the test override if one was
 * installed via `setBridgeEmbedderForTest`, otherwise the lazily-built
 * fastembed singleton.
 */
export function getBridgeEmbedder(): BridgeEmbedder {
  if (testOverride) return testOverride;
  if (!cachedEmbedder) cachedEmbedder = new LazyFastembedBridgeEmbedder();
  return cachedEmbedder;
}

/**
 * Install a stub embedder for tests. Pass `null` to clear and fall back to
 * the production fastembed implementation.
 */
export function setBridgeEmbedderForTest(impl: BridgeEmbedder | null): void {
  testOverride = impl;
}

/**
 * Drop the cached production embedder — exposed so tests that exercised
 * the real fastembed path can reset it without leaking state into the next
 * test.
 */
export function _resetBridgeEmbedderCacheForTest(): void {
  cachedEmbedder = null;
}
