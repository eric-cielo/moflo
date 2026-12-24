#!/usr/bin/env node
/**
 * Index the patterns a project already follows into the `patterns` namespace.
 *
 *   pattern:helper:{path}#{name} — a function or class several files share
 *   pattern:together:{path}      — files that usually change with this one
 *
 * See lib/code-patterns.mjs for how they are found. Patterns that you or Claude
 * saved live in the same namespace and are never touched: this script removes
 * only the kinds of entry that moflo generates.
 *
 * Usage:
 *   node node_modules/moflo/bin/index-patterns.mjs             # Incremental
 *   node node_modules/moflo/bin/index-patterns.mjs --force     # Full reindex
 *   node node_modules/moflo/bin/index-patterns.mjs --verbose   # Detailed logging
 *   node node_modules/moflo/bin/index-patterns.mjs --stats     # Print stats and exit
 *   node node_modules/moflo/bin/index-patterns.mjs --no-embeddings  # Leave the vectors to a later step
 *   flo-patterns                                           # Via PATH
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { resolveMofloBin } from './lib/resolve-bin.mjs';
import { memoryDbPath, MOFLO_DIR, findProjectRoot } from './lib/moflo-paths.mjs';
import { openBackend } from './lib/get-backend.mjs';
import { applyIncrementalChunks, schemeTaggedContentHash } from './lib/incremental-write.mjs';
import { createProcessManager } from './lib/process-manager.mjs';
import { listScopedSourceFiles } from './lib/source-scope.mjs';
import { findHelpers, findCompanions, readHistory, currentCommit } from './lib/code-patterns.mjs';

const projectRoot = findProjectRoot();
const NAMESPACE = 'patterns';
/** Bump when the entries change shape, so an upgrade rebuilds them once. */
const SCHEME_VERSION = 2;
/**
 * Marks the entries moflo generates, which are the only ones this script may
 * delete: its own, and what older versions and `hooks pretrain` left behind.
 * Go by tag as well as key, because people pick keys like `pattern:helper:retry`.
 */
const GENERATED_TAG = /"(?:generated|file-pattern|class-pattern|route-pattern|pretrain)"/;
const GENERATED_KEY = /^pattern[:-]/;
/** The same, minus what comes from git history. */
const GENERATED_KEY_EXCEPT_HISTORY = /^pattern(?!:together:)[:-]/;
const DB_PATH = memoryDbPath(projectRoot);
const HASH_CACHE_PATH = resolve(projectRoot, MOFLO_DIR, 'patterns-hash.txt');

const args = process.argv.slice(2);
const force = args.includes('--force');
const skipEmbeddings = args.includes('--no-embeddings');
const verbose = args.includes('--verbose') || args.includes('-v');
const statsOnly = args.includes('--stats');

function log(msg) { console.log(`[index-patterns] ${msg}`); }
function debug(msg) { if (verbose) console.log(`[index-patterns]   ${msg}`); }

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs'];

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

function ensureDbDir() {
  const dir = dirname(DB_PATH);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

async function getDb() {
  ensureDbDir();
  // Lazy: hash-cache-match and no-source-files early-exits in main() never
  // reach this, and the backend cold-load (sql.js wasm ~400ms, node:sqlite
  // WAL init ~20ms) is otherwise wasted on the no-op path.
  const db = await openBackend(projectRoot, { create: true });
  db.run(`
    CREATE TABLE IF NOT EXISTS memory_entries (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      namespace TEXT DEFAULT 'default',
      content TEXT NOT NULL,
      type TEXT DEFAULT 'semantic',
      embedding TEXT,
      embedding_model TEXT DEFAULT 'local',
      embedding_dimensions INTEGER,
      tags TEXT,
      metadata TEXT,
      owner_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
      expires_at INTEGER,
      last_accessed_at INTEGER,
      access_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      UNIQUE(namespace, key)
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_memory_key_ns ON memory_entries(key, namespace)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_memory_namespace ON memory_entries(namespace)`);
  return db;
}

function saveDb(db) {
  db.save();
}

function countNamespace(db) {
  const stmt = db.prepare(`SELECT COUNT(*) as cnt FROM memory_entries WHERE namespace = ?`);
  stmt.bind([NAMESPACE]);
  let count = 0;
  if (stmt.step()) count = stmt.getAsObject().cnt;
  stmt.free();
  return count;
}

// ---------------------------------------------------------------------------
// File collection
// ---------------------------------------------------------------------------

/**
 * In-scope source files (#1497), repo-relative with forward slashes. Shares
 * code-map's scope: `code_map.directories` minus `code_map.exclude`, never
 * gitignored, never a test file.
 */
function collectSourceFiles() {
  return listScopedSourceFiles(projectRoot, { extensions: SOURCE_EXTENSIONS });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const startTime = Date.now();

  // Stats mode
  if (statsOnly) {
    const db = await getDb();
    const count = countNamespace(db);
    const files = collectSourceFiles();
    log(`${files.length} source files, ${count} chunks in patterns namespace`);
    db.close();
    return;
  }

  // Collect files
  const files = collectSourceFiles();
  log(`Found ${files.length} source files`);
  if (files.length === 0 && !existsSync(DB_PATH)) return;

  // Hash check for incremental — content-based (#746). Spurious mtime drift
  // from git checkout / npm install / IDE save-on-focus no longer forces a
  // re-extract; only real content edits invalidate the cache.
  const currentHash = `${schemeTaggedContentHash(files.map((f) => resolve(projectRoot, f)), SCHEME_VERSION)}:${currentCommit(projectRoot)}`;

  if (!force && existsSync(HASH_CACHE_PATH)) {
    const cached = readFileSync(HASH_CACHE_PATH, 'utf-8').trim();
    if (cached === currentHash) {
      log('No changes detected (use --force to reindex)');
      return;
    }
  }

  const sources = new Map();
  for (const file of files) {
    try { sources.set(file, readFileSync(resolve(projectRoot, file), 'utf-8')); } catch { /* deleted meanwhile */ }
  }
  const helpers = findHelpers(sources);
  const history = readHistory(projectRoot);
  if (!history) log('Could not read git history, so files that change together keep their last known entries');
  const companions = history
    ? findCompanions([...sources.keys()], history, (file) => existsSync(resolve(projectRoot, file)))
    : [];
  for (const helper of helpers) debug(`helper ${helper.name} (${helper.users} files)`);
  for (const entry of companions) debug(`${entry.file} -> ${entry.companions.join(', ')}`);
  const entries = [...helpers, ...companions];
  log(`Found ${helpers.length} shared helpers and ${companions.length} files with usual companions`);

  // Write to database — content-aware diff so unchanged rows keep their
  // embeddings (#745). Wipe-and-rebuild used to null every row's embedding
  // and force build-embeddings to re-vectorise the whole namespace each
  // session.
  const db = await getDb();
  const counts = applyIncrementalChunks(db, NAMESPACE, entries, {
    keyPattern: history ? GENERATED_KEY : GENERATED_KEY_EXCEPT_HISTORY,
    tagPattern: GENERATED_TAG,
  });

  if (counts.inserted + counts.updated + counts.removed > 0) {
    saveDb(db);
  }
  db.close();

  log(
    `Diff: ${counts.inserted} new, ${counts.updated} updated, ` +
    `${counts.unchanged} unchanged, ${counts.removed} removed`,
  );

  // Save hash
  writeFileSync(HASH_CACHE_PATH, currentHash, 'utf-8');

  // Trigger embedding generation in background. Register with the shared
  // ProcessManager (#886) so doctor's zombie scan allowlists it and the
  // session-end / smoke-teardown drain reaps it.
  //
  // The label is namespace-scoped on purpose, and it does NOT dedupe against
  // the sibling index steps or index-all's own `build-embeddings` — `pm.spawn`
  // matches labels exactly, so those are four distinct labels. A shared label
  // would dedupe, but by *skipping* the later run rather than queueing it,
  // which would leave that namespace's rows unembedded until something else
  // triggered a pass. The overlap is instead made safe at the point it
  // actually hurts: `syncHnswSidecar` serialises sidecar writers (#1388).
  try {
    const embeddingScript = resolveMofloBin(
      projectRoot, 'flo-embeddings', 'build-embeddings.mjs', { includeDevFallback: true },
    );
    if (embeddingScript && !skipEmbeddings) {
      const pm = createProcessManager(projectRoot);
      const result = pm.spawn('node', [embeddingScript, '--namespace', NAMESPACE], `build-embeddings-${NAMESPACE}`);
      if (result.skipped) {
        debug(`Embedding generation already running (PID: ${result.pid})`);
      } else if (result.pid) {
        debug(`Embedding generation started in background (PID: ${result.pid})`);
      }
    }
  } catch { /* ignore */ }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  log(`Done in ${elapsed}s — ${entries.length} patterns`);
}

main().catch(err => {
  log(`Error: ${err.message}`);
  process.exit(1);
});
