#!/usr/bin/env node
/**
 * Index guidance files into claude-flow memory with full RAG linked segments
 *
 * Strategy:
 * - Full documents stored as `doc-{name}` for complete retrieval
 * - Semantic chunks stored as `chunk-{name}-{n}` for precise search
 * - FULL RAG LINKING:
 *   - parentDoc: link to full document
 *   - prevChunk/nextChunk: forward/backward navigation
 *   - siblings: all chunk keys from same document
 *   - children: sub-chunks for hierarchical headers (h2 -> h3)
 *   - contextBefore/contextAfter: overlapping text for context continuity
 * - Chunking based on markdown headers (## and ###) for natural boundaries
 * - After indexing, generates embeddings for semantic search (HNSW)
 *
 * Usage:
 *   node node_modules/moflo/bin/index-guidance.mjs                 # Index all + generate embeddings
 *   flo-index --force                                        # Force reindex all
 *   flo-index --file X                                       # Index specific file
 *   flo-index --no-embeddings                                # Skip embedding generation
 *   flo-index --overlap 20                                   # Set context overlap % (default: 15)
 */

import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, relative, dirname, basename, extname, sep } from 'path';
import { fileURLToPath } from 'url';
import { memoryDbPath, findProjectRoot } from './lib/moflo-paths.mjs';
import { openBackend } from './lib/get-backend.mjs';
import { applyIncrementalChunks } from './lib/incremental-write.mjs';
import { resolveMofloBin } from './lib/resolve-bin.mjs';
import { createProcessManager } from './lib/process-manager.mjs';
import { readGuidanceConfig } from './lib/guidance-config.mjs';


const __dirname = dirname(fileURLToPath(import.meta.url));

const projectRoot = findProjectRoot();

// Locate the moflo package root (for bundled guidance that ships with moflo)
const mofloRoot = resolve(__dirname, '..');

const NAMESPACE = 'guidance';
const DB_PATH = memoryDbPath(projectRoot);

// ============================================================================
// Load guidance directories from moflo.yaml, falling back to defaults
// ============================================================================

/**
 * Absolute path to the project's SDD specs directory (default `.moflo/specs`).
 *
 * Validation MUST match `specsRoot()` in `src/cli/sdd/artifacts.ts` exactly, or
 * the indexer and the CLI would disagree on where specs live: reject absolute /
 * drive-letter / parent-escape values and fall back to the default.
 *
 * Cross-platform (Rule #1): split the /-written config value and re-join with
 * `path.resolve`, never hardcode a separator.
 */
function resolveSpecsDir(specsDirConfig) {
  const raw = specsDirConfig || '.moflo/specs';
  let rel = raw.split(/[\\/]+/).filter(Boolean);
  const escapes = rel.length === 0
    || rel.includes('..')
    || /^([a-zA-Z]:|~)$/.test(rel[0])
    || raw.startsWith('/')
    || raw.startsWith('\\');
  if (escapes) rel = ['.moflo', 'specs'];
  return resolve(projectRoot, ...rel);
}

/** Used below for skills and for moflo's own documents. */
const RESERVED_PREFIXES = ['skill', 'skill-bundled', 'moflo-bundled'];

function loadGuidanceDirs() {
  const dirs = [];

  // 1. Read moflo.yaml / moflo.config.json for user-configured directories.
  //     Delegated to lib/guidance-config.mjs so the step GATE fingerprints
  //     exactly the directories this indexer walks — they disagreed before
  //     #1323, which left every non-default directory permanently stale.
  //     #1294 — specs_dir comes from the same read so step 6 can honor it and
  //     skip a double-index when it sits inside a guidance dir.
  const { directories: configDirs, specsDir: specsDirConfig } = readGuidanceConfig(projectRoot);

  // Use config dirs or fall back to defaults
  // Each directory gets a unique prefix derived from its path to avoid key collisions
  // when multiple directories contain files with the same name.
  const userDirs = configDirs || ['.claude/guidance', 'docs/guides'];
  for (const d of userDirs) {
    const prefix = d.replace(/\\/g, '/')
      .replace(/^\.claude\//, '')
      .replace(/^back-office\/api\/\.claude\//, 'bo-api-')
      .replace(/^back-office\/ui\/\.claude\//, 'bo-ui-')
      .replace(/[^a-zA-Z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'guidance';
    const taken = (p) => RESERVED_PREFIXES.includes(p) || dirs.some(dir => dir.prefix === p);
    let unique = prefix;
    for (let n = 2; taken(unique); n++) unique = `${prefix}-${n}`;
    dirs.push({ path: d, prefix: unique });
  }

  // 2. Include moflo's own bundled guidance (ships with the package)
  //    Only when running inside a consumer project (not moflo itself)
  //    Shipped guidance lives in .claude/guidance/shipped/ — internal/ is excluded from npm
  const bundledShippedDir = resolve(mofloRoot, '.claude/guidance/shipped');
  const bundledGuidanceDir = existsSync(bundledShippedDir)
    ? bundledShippedDir
    : resolve(mofloRoot, '.claude/guidance');
  const projectGuidanceDir = resolve(projectRoot, '.claude/guidance');

  // Detect self-reference: if the project IS the moflo package, skip bundled scan
  // to avoid double-indexing the same files under two prefixes.
  let isSelfRef = false;
  try {
    const projPkg = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf-8'));
    const mofloPkg = JSON.parse(readFileSync(resolve(mofloRoot, 'package.json'), 'utf-8'));
    isSelfRef = projPkg.name === mofloPkg.name;
  } catch { /* ignore — defaults to false */ }

  if (
    !isSelfRef &&
    existsSync(bundledGuidanceDir) &&
    resolve(bundledGuidanceDir) !== resolve(projectGuidanceDir) &&
    resolve(bundledGuidanceDir) !== resolve(projectGuidanceDir, 'shipped')
  ) {
    // #1497 — session-start syncs every shipped doc into `.claude/guidance/`,
    // so once that copy exists the bundled one is a byte-identical twin that
    // halves the distinct docs per search. Shadow it — but only when the
    // project's `.claude/guidance` is itself a configured directory; otherwise
    // the synced copy is never indexed and the bundled one is the only copy.
    const projectGuidanceIndexed = userDirs.some(d => resolve(projectRoot, d) === projectGuidanceDir);
    dirs.push({
      path: bundledGuidanceDir,
      prefix: 'moflo-bundled',
      absolute: true,
      shadowDir: projectGuidanceIndexed ? projectGuidanceDir : null,
    });
  }

  // 3. CLAUDE.md files are NOT indexed — Claude loads them into context automatically.
  //    Indexing them wastes vectors and creates duplicate keys across subprojects.

  // 4. Project skills — index .claude/skills/<name>/SKILL.md
  const projectSkillsDir = resolve(projectRoot, '.claude/skills');
  if (existsSync(projectSkillsDir)) {
    dirs.push({ path: '.claude/skills', prefix: 'skill', fileFilter: ['SKILL.md'], kind: 'skill' });
  }

  // 5. Bundled moflo skills — gated by isSelfRef to prevent double-indexing
  const bundledSkillsDir = resolve(mofloRoot, '.claude/skills');
  if (!isSelfRef && existsSync(bundledSkillsDir) && resolve(bundledSkillsDir) !== resolve(projectSkillsDir)) {
    // #1497 — skills synced into `.claude/skills/<name>/` are indexed by step 4;
    // index a bundled skill only when the project holds no copy of it (e.g. a
    // skill excluded by a `skills: categories` selection).
    dirs.push({
      path: bundledSkillsDir,
      prefix: 'skill-bundled',
      fileFilter: ['SKILL.md'],
      kind: 'skill',
      absolute: true,
      shadowDir: projectSkillsDir,
    });
  }

  // 6. SDD spec/plan artifacts are NOT indexed.
  //
  //    They were (Epic #1269, kind: 'spec'), into this same `guidance` namespace.
  //    That was wrong on both axes:
  //
  //    - Signal: a spec is PRE-implementation intent for one unit of work, not a
  //      project rule. Once implemented it is stale-by-construction, and a
  //      superseded approach surfacing at high similarity alongside real guidance
  //      is worse than absent. Specs accumulate without bound, so the guidance
  //      namespace degraded monotonically with project age.
  //    - Value: the active spec's path is already known (the `flo sdd` CLI just
  //      returned it) — reading it beats chunked retrieval of a doc you hold the
  //      path to. Cross-session discovery is served by `flo sdd list`, and the
  //      durable post-implementation signal already lands in `learnings` /
  //      `verify`.
  //
  //    So the specs directory is EXCLUDED from the walk rather than merely
  //    skipped. Exclusion (not just dropping the step-6 entry) is what makes this
  //    correct for the config `moflo-sdd.md` recommends for reviewable specs —
  //    a tracked `specs_dir` INSIDE a guidance dir, where the step-1 scan would
  //    otherwise pick spec.md/plan.md up as ordinary guidance markdown and
  //    reintroduce the pollution under a guidance prefix.
  const specsDir = resolveSpecsDir(specsDirConfig);

  return { dirs, excludeRoots: [specsDir] };
}

const { dirs: GUIDANCE_DIRS, excludeRoots: EXCLUDE_ROOTS } = loadGuidanceDirs();

// Chunking config - optimized for Claude's retrieval
// Part of every document's stored hash. Raise it when the chunks change shape, so that
// unchanged documents are split again after an upgrade.
const CHUNK_SCHEME = 3;
const MAX_CHUNK_SIZE = 4000;  // Larger chunks for code-heavy docs (fits context better)
const FORCE_CHUNK_THRESHOLD = 6000; // Force paragraph-split if file > this and < 3 chunks

// Parse args
const args = process.argv.slice(2);
const force = args.includes('--force');
const specificFile = args.includes('--file') ? args[args.indexOf('--file') + 1] : null;
const verbose = args.includes('--verbose') || args.includes('-v');
const skipEmbeddings = args.includes('--no-embeddings');

function log(msg) {
  console.log(`[index-guidance] ${msg}`);
}

function debug(msg) {
  if (verbose) console.log(`[index-guidance]   ${msg}`);
}

function ensureDbDir() {
  const dir = dirname(DB_PATH);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

async function getDb() {
  ensureDbDir();
  const db = await openBackend(projectRoot, { create: true });

  // Ensure table exists with unique constraint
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

function hashContent(content) {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(16);
}

// #1053 S4: doc-* entries retired. Doc-level skip check now reads
// docContentHash off chunk-0 (every chunk carries it).
function getDocHashFromChunkZero(db, chunkPrefix) {
  const stmt = db.prepare('SELECT metadata FROM memory_entries WHERE key = ? AND namespace = ?');
  stmt.bind([`${chunkPrefix}-0`, NAMESPACE]);
  const entry = stmt.step() ? stmt.getAsObject() : null;
  stmt.free();
  if (entry?.metadata) {
    try {
      const meta = JSON.parse(entry.metadata);
      return meta.docContentHash;
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * The numbers of the lines inside fenced code blocks, where `#` starts a comment and not
 * a heading. A fence nobody closed is ignored, or it would hide every later heading.
 */
function fencedLines(lines) {
  const fenced = new Set();
  for (let start = 0; start < lines.length; start++) {
    const open = lines[start].match(/^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/);
    if (!open || (open[1][0] === '`' && open[2].includes('`'))) continue;
    const isClose = (line) => {
      const close = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})\s*$/);
      return close && close[1][0] === open[1][0] && close[1].length >= open[1].length;
    };
    let end = start + 1;
    while (end < lines.length && !isClose(lines[end])) end++;
    if (end === lines.length) continue;
    for (let n = start; n <= end; n++) fenced.add(n);
    start = end;
  }
  return fenced;
}

/** The document's own title: its first `# ` heading, or else its file name. */
function documentTitle(content, fileName) {
  const lines = content.split(/\r?\n/);
  const fenced = fencedLines(lines);
  const heading = lines.find((line, n) => !fenced.has(n) && /^# \S/.test(line));
  return heading ? heading.slice(2).trim() : fileName;
}

/**
 * Split markdown content into semantic chunks based on headers
 * Returns array of { title, content, level, headerLine, section }
 *
 * `section` is the `##` heading a `###` chunk belongs to. A section with nothing but
 * subsections gets no chunk of its own; its title reaches the reader through them.
 */
function chunkMarkdown(content, fileName) {
  const lines = content.split(/\r?\n/);
  const fenced = fencedLines(lines);
  const chunks = [];
  let section = null;
  let currentChunk = { title: fileName, content: [], level: 0, headerLine: 0, section: null };

  const flush = () => {
    const text = currentChunk.content.join('\n').trim();
    const body = currentChunk.level === 0 ? text.replace(/^# .+$/m, '') : text.replace(/^.*$/m, '');
    if (/[\p{L}\p{N}]/u.test(body)) chunks.push({ ...currentChunk, content: text });
  };

  lines.forEach((line, lineNum) => {
    const header = fenced.has(lineNum) ? null : line.match(/^(##|###) (.+)$/);
    if (!header) {
      currentChunk.content.push(line);
      return;
    }
    flush();
    const level = header[1].length;
    const title = header[2].trim();
    if (level === 2) section = { title, headerLine: lineNum };
    currentChunk = { title, content: [line], level, headerLine: lineNum, section: level === 3 ? section : null };
  });
  flush();

  // Handle chunks that are too large - split by paragraphs
  const finalChunks = [];
  for (const chunk of chunks) {
    if (chunk.content.length > MAX_CHUNK_SIZE) {
      const paragraphs = chunk.content.split(/\n\n+/);
      let currentPart = [];
      let currentLength = 0;
      let partNum = 1;

      for (const para of paragraphs) {
        if (currentLength + para.length > MAX_CHUNK_SIZE && currentPart.length > 0) {
          finalChunks.push({
            title: `${chunk.title} (part ${partNum})`,
            content: currentPart.join('\n\n'),
            level: chunk.level,
            headerLine: chunk.headerLine,
            section: chunk.section,
            isPart: true,
            partNum
          });
          currentPart = [para];
          currentLength = para.length;
          partNum++;
        } else {
          currentPart.push(para);
          currentLength += para.length;
        }
      }

      if (currentPart.length > 0) {
        finalChunks.push({
          title: partNum > 1 ? `${chunk.title} (part ${partNum})` : chunk.title,
          content: currentPart.join('\n\n'),
          level: chunk.level,
          headerLine: chunk.headerLine,
          section: chunk.section,
          isPart: partNum > 1,
          partNum: partNum > 1 ? partNum : undefined
        });
      }
    } else {
      finalChunks.push(chunk);
    }
  }

  // FORCE CHUNKING: If file is large but resulted in few chunks, split by sections
  const totalContent = finalChunks.reduce((acc, c) => acc + c.content.length, 0);
  if (totalContent > FORCE_CHUNK_THRESHOLD && finalChunks.length < 3) {
    debug(`  Force-chunking: ${totalContent} bytes in ${finalChunks.length} chunks - splitting by sections`);
    const allContent = finalChunks.map(c => c.content).join('\n\n');

    // Split on --- horizontal rules first, then on lines. A `##`
    // still in the text is inside a code block.
    const TARGET_CHUNK_SIZE = 2500;
    const rawSections = allContent.split(/\n---+\n/);
    let sections = [];

    for (const raw of rawSections) {
      if (raw.length > TARGET_CHUNK_SIZE) {
        let chunk = '';
        for (const line of raw.split('\n')) {
          if (chunk.length + line.length > TARGET_CHUNK_SIZE && chunk.length > 100) {
            sections.push(chunk.trim());
            chunk = line;
          } else {
            chunk += (chunk ? '\n' : '') + line;
          }
        }
        if (chunk.trim()) sections.push(chunk.trim());
      } else if (raw.trim()) {
        sections.push(raw.trim());
      }
    }

    // Now group sections into chunks
    const forcedChunks = [];
    let currentGroup = [];
    let currentLength = 0;
    let groupNum = 1;

    const flushGroup = () => {
      if (currentGroup.length === 0) return;
      const firstLine = currentGroup[0].split('\n')[0].trim();
      const title = firstLine.startsWith('#')
        ? firstLine.replace(/^#+\s*/, '').slice(0, 60)
        : `${fileName} Section ${groupNum}`;

      forcedChunks.push({
        title,
        content: currentGroup.join('\n\n'),
        level: 2,
        headerLine: 0,
        section: null,
        isForced: true,
        forceNum: groupNum
      });
      groupNum++;
      currentGroup = [];
      currentLength = 0;
    };

    for (const section of sections) {
      if (currentLength + section.length > TARGET_CHUNK_SIZE && currentGroup.length > 0) {
        flushGroup();
      }
      currentGroup.push(section);
      currentLength += section.length;
    }
    flushGroup();

    // Always use force-chunked results if we got multiple chunks
    if (forcedChunks.length >= 2) {
      debug(`  Force-chunking produced ${forcedChunks.length} chunks (was ${finalChunks.length})`);
      return forcedChunks;
    }
  }

  return finalChunks;
}

/**
 * Build hierarchical relationships between chunks
 * H2 chunks are parents of subsequent H3 chunks
 */
function buildHierarchy(chunks, chunkPrefix) {
  const hierarchy = {};
  let currentH2Index = null;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const chunkKey = `${chunkPrefix}-${i}`;

    hierarchy[chunkKey] = {
      parent: null,
      children: []
    };

    if (chunk.level === 2) {
      if (!(chunk.isPart && chunk.partNum > 1)) currentH2Index = i;
    } else if (chunk.level === 3 && currentH2Index !== null && chunks[currentH2Index].headerLine === chunk.section?.headerLine) {
      const parentKey = `${chunkPrefix}-${currentH2Index}`;
      hierarchy[chunkKey].parent = parentKey;
      hierarchy[parentKey].children.push(chunkKey);
    }
  }

  return hierarchy;
}

function indexFile(db, filePath, keyPrefix, options = {}) {
  const fileName = options.docName || basename(filePath, extname(filePath));
  const docKey = `doc-${keyPrefix}-${fileName}`;
  const chunkPrefix = `chunk-${keyPrefix}-${fileName}`;
  const extraMetadata = options.extraMetadata || {};
  const extraTags = options.extraTags || [];

  try {
    const content = readFileSync(filePath, 'utf-8');
    const contentHash = `v${CHUNK_SCHEME}:${hashContent(content)}`;

    // Check if content changed (skip if same hash unless --force).
    // #1053 S4: doc-* retired — read docContentHash off chunk-0 instead.
    if (!force) {
      const existingHash = getDocHashFromChunkZero(db, chunkPrefix);
      if (existingHash === contentHash) {
        return { docKey, status: 'unchanged', chunks: 0 };
      }
    }

    const stats = statSync(filePath);
    const relativePath = '/' + relative(projectRoot, filePath).replace(/\\/g, '/');

    // #1053 S4: drop any legacy doc-* row left over from a pre-S4 install.
    // The chunker stopped emitting these and the audit found zero production
    // readers; safe one-time cleanup as part of the per-doc re-index.
    db.run(`DELETE FROM memory_entries WHERE namespace = ? AND key = ?`, [NAMESPACE, docKey]);

    // #1053 S4: Chunker no longer writes doc-* entries. Audit found zero
    // production readers — they duplicated chunk semantic territory and
    // ate ~13% of search slots without unique signal. parentDoc on chunks
    // remains as an identifier/grouping label; callers needing the source
    // file Read parentPath, per shipped/moflo-memory-protocol.md.

    // Chunk and store semantic pieces with full RAG linking
    const docTitle = documentTitle(content, fileName);
    const chunks = chunkMarkdown(content, fileName);

    // Build hierarchy and sibling list
    const hierarchy = buildHierarchy(chunks, chunkPrefix);
    const siblings = chunks.map((_, i) => `${chunkPrefix}-${i}`);

    // #1057: route chunk writes through applyIncrementalChunks so an
    // unchanged chunk (~95% of the time when only one section of a doc
    // edited) keeps its embedding column. Pre-#1057 this loop used raw
    // INSERT OR REPLACE after a blanket deleteByPrefix — every re-index
    // wiped every chunk's embedding and forced build-embeddings to
    // re-vectorise the whole doc on every save. See
    // feedback_indexer_preserve_embeddings.md.
    const chunkRows = chunks.map((chunk, i) => {
      const chunkKey = `${chunkPrefix}-${i}`;
      const prevChunk = i > 0 ? `${chunkPrefix}-${i - 1}` : null;
      const nextChunk = i < chunks.length - 1 ? `${chunkPrefix}-${i + 1}` : null;
      const hierInfo = hierarchy[chunkKey];

      const chunkMetadata = {
        ...extraMetadata,
        type: 'chunk',
        ragVersion: '2.0',

        // Document relationship — parentDoc is an identifier/grouping label
        // only after #1053 S4; the actual source doc is at parentPath.
        // docContentHash is the file-level hash, used by the skip-if-unchanged
        // check (the chunker reads it off chunk-0 to decide whether to re-index).
        parentDoc: docKey,
        parentPath: relativePath,
        docContentHash: contentHash,

        // Sequential navigation (forward/backward links)
        chunkIndex: i,
        totalChunks: chunks.length,
        prevChunk,
        nextChunk,

        // Sibling awareness
        siblings,

        // Hierarchical relationships (h2 -> h3)
        hierarchicalParent: hierInfo.parent,
        hierarchicalChildren: hierInfo.children.length > 0 ? hierInfo.children : null,

        // Chunk info
        chunkTitle: chunk.title,
        headerLevel: chunk.level,
        headerLine: chunk.headerLine,
        isPart: chunk.isPart || false,
        partNum: chunk.partNum || null,

        // Content metadata
        contentLength: chunk.content.length,
        contentHash: hashContent(chunk.content),
        indexedAt: new Date().toISOString(),
      };

      // Where the chunk sits in its document, then its text. Without the document's title
      // a section such as "Examples" cannot be told from any other document's.
      const place = chunk.level === 0 ? [docTitle] : [docTitle, chunk.section?.title, chunk.title];
      const searchableContent = `# ${place.filter(Boolean).join(' › ')}\n\n${chunk.content}`;

      return {
        key: chunkKey,
        content: searchableContent,
        metadata: chunkMetadata,
        tags: [
          keyPrefix,
          'chunk',
          `level-${chunk.level}`,
          chunk.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          ...extraTags,
        ],
      };
    });

    // keyPattern is load-bearing, not belt-and-braces: `${chunkPrefix}-%` as a
    // bare LIKE also matches every chunk of any sibling doc whose name extends
    // this one's (indexing `flo` matches `chunk-skill-flo-simplify-0`). Those
    // rows aren't in chunkRows, so the orphan sweep deleted the sibling's whole
    // index whenever THIS doc changed. Anchoring on the numeric chunk suffix
    // confines the sweep to the keys this file actually owns.
    const counts = applyIncrementalChunks(db, NAMESPACE, chunkRows, {
      keyPrefix: `${chunkPrefix}-`,
      keyPattern: new RegExp(`^${chunkPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`),
    });
    if (verbose) {
      debug(`  Doc ${docKey}: inserted=${counts.inserted} updated=${counts.updated} unchanged=${counts.unchanged} removed=${counts.removed}`);
    }

    return { docKey, status: 'indexed', chunks: chunks.length };
  } catch (err) {
    return { docKey, status: 'error', error: err.message, chunks: 0 };
  }
}

/**
 * Recursively collect all .md files under a directory.
 * Skips node_modules, .git, and other non-content directories.
 *
 * `excludeRoots` (absolute paths) prunes whole subtrees — used to keep the SDD
 * specs directory out of the index even when it sits inside a guidance dir.
 * Compares resolved absolute paths, never raw strings, and matches on a
 * `path.sep` boundary so `docs/specs` cannot also prune `docs/specs-guide`.
 */
function walkMdFiles(dir, excludeRoots = []) {
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.reports']);
  // CLAUDE.md is loaded into context by Claude automatically — skip to avoid duplicate vectors
  const SKIP_FILES = new Set(['CLAUDE.md']);
  const files = [];

  const isExcluded = (p) => excludeRoots.some(root => p === root || p.startsWith(root + sep));

  function walk(current) {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !isExcluded(full)) walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md') && !SKIP_FILES.has(entry.name)) {
        if (!isExcluded(full)) files.push(full);
      }
    }
  }

  walk(dir);
  return files;
}

/**
 * True when a bundled file's project-side copy (same relative path under
 * `dirConfig.shadowDir`) exists and is therefore indexed by another entry.
 * Skipping it here also drops it from the run's live prefix set, so the stale
 * sweep removes rows a previous run wrote for the bundled twin.
 */
function isShadowed(dirConfig, dirPath, filePath) {
  if (!dirConfig.shadowDir) return false;
  return existsSync(resolve(dirConfig.shadowDir, relative(dirPath, filePath)));
}

function directoryPath(dirConfig) {
  return dirConfig.absolute ? dirConfig.path : resolve(projectRoot, dirConfig.path);
}

/**
 * Name a document by its path under the configured directory. By file name alone,
 * `api/setup.md` and `web/setup.md` would overwrite each other.
 */
function fileOptions(dirConfig, dirPath, filePath) {
  const named = (p) => relative(dirPath, p).replace(/\\/g, '/');
  if (dirConfig.kind !== 'skill') return { docName: named(filePath).slice(0, -extname(filePath).length) };
  // A skill is named after its folder, not SKILL.md
  const skillName = basename(dirname(filePath));
  return {
    docName: named(dirname(filePath)) || skillName,
    extraMetadata: { kind: 'skill', skill_name: skillName },
    extraTags: ['skill', `skill-${skillName}`],
  };
}

function indexDirectory(db, dirConfig) {
  const dirPath = directoryPath(dirConfig);
  const results = [];

  if (!existsSync(dirPath)) {
    if (verbose) debug(`Directory not found: ${dirConfig.path}`);
    return results;
  }

  const allMdFiles = walkMdFiles(dirPath, EXCLUDE_ROOTS);
  const filtered = (dirConfig.fileFilter
    ? allMdFiles.filter(f => dirConfig.fileFilter.includes(basename(f)))
    : allMdFiles
  ).filter(f => !isShadowed(dirConfig, dirPath, f));

  for (const filePath of filtered) results.push(indexFile(db, filePath, dirConfig.prefix, fileOptions(dirConfig, dirPath, filePath)));

  return results;
}

/**
 * Derive a chunk row's owning doc prefix from its key.
 *
 * Chunk keys are `${chunkPrefix}-${i}`, so stripping the FINAL `-<digits>`
 * recovers the prefix. Only the last segment is stripped, which keeps
 * docs whose filename itself ends in digits intact:
 * `chunk-guidance-issue-1402-0` → `chunk-guidance-issue-1402`, not
 * `chunk-guidance-issue`.
 *
 * Returns null for a key with no numeric suffix — those are not chunk rows
 * this indexer wrote, and the caller leaves them alone rather than guessing.
 */
function chunkPrefixOf(key) {
  const m = key.match(/^(.*)-\d+$/);
  return m ? m[1] : null;
}

/**
 * Remove stale entries for files that no longer exist on disk.
 *
 * Keyed on the chunk prefixes seen during the current run, NOT on `doc-*` rows.
 * The original implementation enumerated `key LIKE 'doc-%'` and treated any doc
 * key absent from the run as a deleted file — but #1053 S4 retired doc rows
 * (the chunker stopped writing them and `purge-doc-entries` deleted the rest),
 * so on any current install that query returns zero rows and the sweep was a
 * silent no-op. Deleting a guidance file left its chunks — embeddings and all —
 * in the namespace permanently, with nothing downstream to detect it. Specs made
 * that visible because they accumulate fastest, but it stranded chunks for every
 * deleted guidance file, skill, and doc.
 *
 * Safety: an empty live set means the run indexed nothing (I/O error, config
 * pointing at a missing tree). Sweeping then would wipe the namespace, so bail
 * and leave the rows for a later healthy run to reconcile.
 */
function cleanStaleEntries(db, currentChunkPrefixes) {
  if (currentChunkPrefixes.size === 0) {
    log('  Skipped: this run indexed no files (refusing to sweep on an empty live set)');
    return 0;
  }

  const chunkStmt = db.prepare(
    `SELECT DISTINCT key FROM memory_entries WHERE namespace = ? AND key LIKE 'chunk-%'`
  );
  chunkStmt.bind([NAMESPACE]);
  const chunkKeys = [];
  while (chunkStmt.step()) chunkKeys.push(chunkStmt.getAsObject().key);
  chunkStmt.free();

  // Group stale chunk keys by prefix so the log reports one line per deleted
  // file rather than one per chunk.
  const stalePrefixes = new Map();
  for (const key of chunkKeys) {
    const prefix = chunkPrefixOf(key);
    if (!prefix || currentChunkPrefixes.has(prefix)) continue;
    stalePrefixes.set(prefix, (stalePrefixes.get(prefix) ?? 0) + 1);
  }

  let staleCount = 0;
  const del = db.prepare(`DELETE FROM memory_entries WHERE namespace = ? AND key = ?`);
  try {
    for (const key of chunkKeys) {
      const prefix = chunkPrefixOf(key);
      if (!prefix || currentChunkPrefixes.has(prefix)) continue;
      del.run([NAMESPACE, key]);
      staleCount++;
    }
  } finally {
    del.free();
  }
  for (const [prefix, count] of stalePrefixes) {
    log(`  Removed ${count} stale entries for deleted file: ${prefix}`);
  }

  // Also clean any orphaned entries not matching doc-/chunk- patterns
  const orphanStmt = db.prepare(
    `SELECT key FROM memory_entries WHERE namespace = ? AND key NOT LIKE 'doc-%' AND key NOT LIKE 'chunk-%'`
  );
  orphanStmt.bind([NAMESPACE]);
  const orphans = [];
  while (orphanStmt.step()) orphans.push(orphanStmt.getAsObject());
  orphanStmt.free();
  for (const { key } of orphans) {
    db.run(`DELETE FROM memory_entries WHERE namespace = ? AND key = ?`, [NAMESPACE, key]);
    staleCount++;
    log(`  Removed orphan entry: ${key}`);
  }

  // Legacy `doc-*` rows from a pre-#1053-S4 install that never ran the
  // purge-doc-entries migration. Unconditional — the chunker has not written
  // one since S4, so any survivor is stale by definition.
  const docStmt = db.prepare(
    `SELECT key FROM memory_entries WHERE namespace = ? AND key LIKE 'doc-%'`
  );
  docStmt.bind([NAMESPACE]);
  const legacyDocs = [];
  while (docStmt.step()) legacyDocs.push(docStmt.getAsObject().key);
  docStmt.free();
  for (const key of legacyDocs) {
    db.run(`DELETE FROM memory_entries WHERE namespace = ? AND key = ?`, [NAMESPACE, key]);
    staleCount++;
    log(`  Removed legacy doc entry: ${key}`);
  }

  return staleCount;
}

// Main
console.log('');
log('Indexing guidance files with FULL RAG linked segments...');
log(`  Directories (${GUIDANCE_DIRS.length}):`);
for (const d of GUIDANCE_DIRS) {
  const dirPath = d.absolute ? d.path : resolve(projectRoot, d.path);
  const exists = existsSync(dirPath);
  log(`    ${exists ? '✓' : '✗'} ${d.absolute ? dirPath : d.path} [${d.prefix}]`);
}
console.log('');

const db = await getDb();
let docsIndexed = 0;
let chunksIndexed = 0;
let unchanged = 0;
let errors = 0;
// Chunk prefixes written by this run — the live set the stale sweep diffs
// against. Populated from every file that indexed OR was skipped as unchanged;
// an unchanged file is very much still on disk.
const currentChunkPrefixes = new Set();

if (specificFile) {
  // Index single file
  const filePath = resolve(projectRoot, specificFile);
  if (!existsSync(filePath)) {
    log(`File not found: ${specificFile}`);
    process.exit(1);
  }

  // Under the same key as a full run, or the document would be stored twice.
  const owner = GUIDANCE_DIRS.find(dir => filePath.startsWith(directoryPath(dir) + sep)
    && (!dir.fileFilter || dir.fileFilter.includes(basename(filePath))));
  const result = owner
    ? indexFile(db, filePath, owner.prefix, fileOptions(owner, directoryPath(owner), filePath))
    : indexFile(db, filePath, 'docs');
  log(`${result.docKey}: ${result.status} (${result.chunks} chunks)`);

  if (result.status === 'indexed') {
    docsIndexed++;
    chunksIndexed += result.chunks;
  } else if (result.status === 'unchanged') {
    unchanged++;
  } else {
    errors++;
  }
} else {
  // Index all directories
  for (const dir of GUIDANCE_DIRS) {
    log(`Scanning ${dir.path}/...`);
    const results = indexDirectory(db, dir);

    for (const result of results) {
      if (result.status === 'indexed' || result.status === 'unchanged') {
        currentChunkPrefixes.add(result.docKey.replace(/^doc-/, 'chunk-'));
      }
      if (result.status === 'indexed') {
        log(`  ✅ ${result.docKey} (${result.chunks} chunks)`);
        docsIndexed++;
        chunksIndexed += result.chunks;
      } else if (result.status === 'unchanged') {
        unchanged++;
      } else {
        log(`  ❌ ${result.docKey}: ${result.error}`);
        errors++;
      }
    }
  }
}

// Clean stale entries for deleted files (unless indexing a specific file)
let staleRemoved = 0;
if (!specificFile) {
  log('Cleaning stale entries for deleted files...');
  staleRemoved = cleanStaleEntries(db, currentChunkPrefixes);
  if (staleRemoved === 0) {
    log('  No stale entries found');
  }
}

// Write changes back to disk
if (docsIndexed > 0 || chunksIndexed > 0 || staleRemoved > 0) saveDb(db);

// Check for entries missing embeddings (e.g. prior background run failed)
let missingEmbeddings = 0;
{
  const stmt = db.prepare(`SELECT COUNT(*) as cnt FROM memory_entries WHERE namespace = ? AND (embedding IS NULL OR embedding = '')`);
  stmt.bind([NAMESPACE]);
  if (stmt.step()) missingEmbeddings = stmt.getAsObject().cnt;
  stmt.free();
}
db.close();

console.log('');
log('═══════════════════════════════════════════════════════════');
log('  FULL RAG INDEXING COMPLETE');
log('═══════════════════════════════════════════════════════════');
log(`  Documents indexed:    ${docsIndexed}`);
log(`  Chunks created:       ${chunksIndexed}`);
log(`  Unchanged:            ${unchanged}`);
log(`  Stale removed:        ${staleRemoved}`);
log(`  Errors:               ${errors}`);
log('');
log('  RAG Features Enabled:');
log(`    • Forward/backward links (prevChunk/nextChunk)`);
log(`    • Sibling awareness (all chunks from same doc)`);
log(`    • Hierarchical links (h2 -> h3 parent/children)`);
log('═══════════════════════════════════════════════════════════');

// Generate embeddings for new entries or backfill missing ones
// Runs in BACKGROUND to avoid blocking startup
const needsEmbeddings = (docsIndexed > 0 || chunksIndexed > 0 || missingEmbeddings > 0);
if (!skipEmbeddings && needsEmbeddings) {
  if (missingEmbeddings > 0 && docsIndexed === 0 && chunksIndexed === 0) {
    log(`${missingEmbeddings} entries missing embeddings — backfilling...`);
  }
  console.log('');
  log('Spawning embedding generation in background...');

  const embeddingScript = resolveMofloBin(
    projectRoot, 'flo-embeddings', 'build-embeddings.mjs', { includeDevFallback: true },
  );

  if (embeddingScript) {
    // Register the spawn with the shared ProcessManager (#886). Stdout/stderr
    // route through `.moflo/logs/background.log` (pm.spawn default) so the
    // registry, dedup, and session-end drain stay consistent with every other
    // tracked spawn.
    const pm = createProcessManager(projectRoot);
    const result = pm.spawn('node', [embeddingScript, '--namespace', NAMESPACE], `build-embeddings-${NAMESPACE}`);
    if (result.skipped) {
      log(`Background embedding already running (PID: ${result.pid})`);
    } else if (result.pid) {
      log(`Background embedding started (PID: ${result.pid})`);
      log(`Log file: .moflo/logs/background.log`);
    } else {
      log('⚠️  Failed to spawn background embedding');
    }
  } else {
    log('⚠️  Embedding script not found, skipping embedding generation');
  }
} else if (skipEmbeddings) {
  log('Skipping embedding generation (--no-embeddings)');
} else {
  log('No new content indexed, skipping embedding generation');
}

if (errors > 0) {
  process.exit(1);
}
