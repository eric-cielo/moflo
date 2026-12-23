/**
 * Finds the patterns a project already follows, from its code and git history.
 *
 *   Helpers  — functions and classes that several files share, with what they do
 *              and a real use of each. Answers "do we already have something for X?"
 *   Together — files that usually change with a given file, from git history.
 *              Answers "I am changing this; what else do I have to touch?"
 *
 * No AI calls and no writes: callers decide what to store.
 */
import { execFileSync } from 'child_process';
import { posix } from 'path';
import { isTestFile } from './source-scope.mjs';

const MIN_USERS = 3;
const MAX_HELPERS = 400;
/** Longer files are generated or bundled, and nobody shares helpers from them. */
const MAX_SOURCE_CHARS = 500_000;
const MAX_SAME_NAME = 50;
const MAX_EXAMPLE_FILES = 20;

const MAX_COMMITS = 1500;
/** A commit this wide is a sweep or an import, and says little about any one file. */
const MAX_COMMIT_FILES = 30;
const MIN_TOGETHER = 3;
const MIN_SHARE = 0.6;
const MIN_LIFT = 2;
const MAX_COMPANIONS = 4;
const MAX_TOGETHER = 400;
const GIT_TIMEOUT_MS = 15_000;

/** Changed by nearly every commit, or by tools, so never worth suggesting. */
const NOISE_FILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock|CHANGELOG[^/]*)$/i;

const JS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const PY = /\.pyi?$/i;

const baseName = (file) => posix.basename(file).replace(/\.[^.]+$/, '');
const isTest = (file) => isTestFile(file) || /(^|\/)(__tests__|tests?|spec)\//.test(file);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** What each language calls a shareable definition. Group 1 is always the name. */
const DEFINITIONS = [
  [JS, /^export\s+(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const)\s+([A-Za-z_$][\w$]*)/gm],
  [PY, /^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm],
  [/\.go$/i, /^func\s+([A-Z]\w*)\s*[([]/gm],
  [/\.rs$/i, /^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct)\s+(\w+)/gm],
];

/** Names a file brings in from elsewhere, with where they come from. */
function importedNames(file, text) {
  const out = [];
  const add = (list, from) => {
    for (const part of list.split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+|\s*:\s*/)[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.push([name, from]);
    }
  };
  if (JS.test(file)) {
    for (const m of text.matchAll(/\bimport\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) add(m[1], m[2]);
    for (const m of text.matchAll(/\bimport\s+([\w$]+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"]([^'"]+)['"]/g)) add(m[1], m[2]);
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*(?:await\s+import|require)\(\s*['"]([^'"]+)['"]/g)) add(m[1], m[2]);
  } else if (PY.test(file)) {
    for (const m of text.matchAll(/^[ \t]*from[ \t]+(\S+)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#]+))/gm)) {
      add((m[2] ?? m[3]).replace(/#[^\n]*/g, ''), m[1].replace(/\./g, '/'));
    }
  }
  return out;
}

const withoutExt = (path) => path.replace(/\.(?:[mc]?[tj]sx?|pyi?)$/i, '');
const isPackageFile = (path) => /(^|\/)(index|__init__)$/.test(path);

/** What an import would call this file: `src/users/index.ts` is `src/users`. */
function moduleOf(file) {
  const path = withoutExt(file);
  return isPackageFile(path) ? posix.dirname(path) : path;
}

/**
 * The definition that `import { name } from 'from'` in `file` refers to, or
 * null for a library and for anything ambiguous.
 */
function resolveImport(defs, file, name, from) {
  const { byName, byModule, byStem } = defs;
  if (from.startsWith('.')) {
    const exact = byModule.get(`${name}\0${moduleOf(posix.join(posix.dirname(file), from))}`);
    // Not defined there: an index file re-exports it, so a lone definition is the one.
    const all = byName.get(name);
    return exact ?? (all?.length === 1 ? all[0] : null);
  }
  // `@/x`, `~/x`, `#x` and `@scope/x` may be ours. A bare `path` or `lodash/x` in JavaScript is a library.
  const alias = /^(?:@[^/]*\/|~\/?|#\/?)(.+)$/.exec(from);
  if (!alias && !PY.test(file)) return null;
  const target = moduleOf(alias ? alias[1] : from.replace(/^\/+/, ''));
  const near = byStem.get(`${name}\0${posix.basename(target)}`);
  if (!near || near.length > MAX_SAME_NAME) return null;
  const match = near.filter((d) => `/${moduleOf(d.file)}`.endsWith(`/${target}`));
  return match.length === 1 ? match[0] : null;
}

/**
 * Names a Go or Rust file uses, with the package in front of a Go name. They
 * import packages, not symbols. `err.Error()` is a method, not our `Error`.
 */
function* usedNames(file, text) {
  if (/\.go$/i.test(file)) {
    for (const m of text.matchAll(/(?:(\w+|\))\.)?\b([A-Z]\w{3,})[ \t]*[([]/g)) yield [m[2], m[1]];
  } else {
    for (const m of text.matchAll(/(\.)?\b([A-Za-z_]\w{3,})/g)) if (!m[1]) yield [m[2], undefined];
  }
}

/** The comment directly above (or, in Python, the docstring below) a definition. */
function descriptionOf(file, text, start) {
  let raw = '';
  if (PY.test(file)) {
    raw = /^[^\n]*(?:\([^)]*\))?[^\n]*:\s*\n\s*(?:"""|''')([\s\S]*?)(?:"""|''')/.exec(text.slice(start, start + 2000))?.[1] ?? '';
  } else {
    const above = text.slice(Math.max(0, start - 3000), start).trimEnd();
    if (above.endsWith('*/')) {
      raw = above.slice(above.lastIndexOf('/*')).replace(/^\/\*+|\*\/$/g, '').replace(/^\s*\*? ?/gm, '');
    } else {
      const lines = above.split('\n');
      let i = lines.length;
      while (i > 0 && /^\s*\/\//.test(lines[i - 1])) i--;
      raw = lines.slice(i).map((l) => l.replace(/^\s*\/{2,3} ?/, '')).join('\n');
    }
  }
  const about = raw
    .replace(/^\s*@\w[\s\S]*/m, '')
    .replace(/\{@link\s+([^}]+)\}/g, '$1')
    .replace(/[-=─]{4,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clip(about, 400);
}

function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = cut.lastIndexOf('. ');
  return end > max / 3 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

function signatureAt(text, start) {
  const line = text.slice(start, start + 400).split('\n')[0].trim();
  return clip(line.replace(/\s*[{(=:]\s*$/, ''), 200);
}

/** A short line from `text` that uses `name`, or null. Imports and comments do not count. */
function usageIn(text, name) {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const use = new RegExp(`(?<![\\w$.])${literal}\\s*[(<]|new\\s+${literal}(?![\\w$])`);
  let best = null;
  for (const line of text.split('\n')) {
    if (!line.includes(name) || line.length > 200) continue;
    const t = line.trim();
    if (/^(import|export\s+\{|from|\/\/|\*|\/\*|#)/.test(t) || !use.test(t)) continue;
    if (!best || t.length < best.length) best = t;
  }
  return best;
}

/** Rounded down, so one more user does not rewrite (and re-embed) the entry. */
function roughly(count) {
  if (count < 10) return String(count);
  const step = count < 100 ? 10 : 50;
  return `${Math.floor(count / step) * step}+`;
}

/**
 * @param {Map<string,string>} sources - repo-relative forward-slash path → text
 * @returns {Array<{key:string, content:string, tags:string[], file:string, name:string, users:number}>}
 */
export function findHelpers(sources) {
  const defs = { byName: new Map(), byModule: new Map(), byStem: new Map() };
  const push = (map, key, def) => { if (map.has(key)) map.get(key).push(def); else map.set(key, [def]); };
  const readable = [...sources].filter(([, text]) => text.length <= MAX_SOURCE_CHARS);
  const all = [];
  for (const [file, text] of readable) {
    const lang = DEFINITIONS.find(([ext]) => ext.test(file));
    if (!lang) continue;
    const seen = new Set();
    for (const m of text.matchAll(lang[1])) {
      // Overloads repeat the name in one file; the first carries the comment.
      if (seen.has(m[1])) continue;
      seen.add(m[1]);
      const def = { file, name: m[1], start: m.index, users: new Set() };
      all.push(def);
      push(defs.byName, def.name, def);
      const module = moduleOf(file);
      defs.byModule.set(`${def.name}\0${module}`, def);
      push(defs.byStem, `${def.name}\0${posix.basename(module)}`, def);
    }
  }

  for (const [file, text] of readable) {
    if (JS.test(file) || PY.test(file)) {
      for (const [name, from] of importedNames(file, text)) {
        const def = defs.byName.has(name) && resolveImport(defs, file, name, from);
        if (def && def.file !== file) def.users.add(file);
      }
    } else {
      for (const [name, pkg] of usedNames(file, text)) {
        const named = defs.byName.get(name);
        if (named?.length !== 1) continue;
        const [def] = named;
        if (def.file === file || posix.extname(def.file) !== posix.extname(file)) continue;
        if (!pkg || pkg === posix.basename(posix.dirname(def.file))) def.users.add(file);
      }
    }
  }

  const shared = all
    .filter((d) => d.users.size >= MIN_USERS)
    .sort((a, b) => b.users.size - a.users.size || (a.file + a.name < b.file + b.name ? -1 : 1))
    .slice(0, MAX_HELPERS);

  return shared.map((d) => {
    const text = sources.get(d.file);
    const about = descriptionOf(d.file, text, d.start);
    let example = null;
    for (const user of [...d.users].sort().slice(0, MAX_EXAMPLE_FILES)) {
      const line = usageIn(sources.get(user), d.name);
      if (line) { example = `Example, from ${user}: ${line}`; break; }
    }
    return {
      key: `pattern:helper:${d.file}#${d.name}`,
      content: [
        `# Shared helper: ${d.name}`,
        about,
        `Defined in ${d.file}, used by ${roughly(d.users.size)} files. Use it instead of writing another.`,
        signatureAt(text, d.start),
        example,
      ].filter(Boolean).join('\n'),
      tags: ['generated', 'helper'],
      file: d.file,
      name: d.name,
      users: d.users.size,
    };
  });
}

// ---------------------------------------------------------------------------
// Files that change together
// ---------------------------------------------------------------------------

/** Git output, or null when git, the repository or the history is not there. */
function git(projectRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: projectRoot, encoding: 'utf-8', maxBuffer: 128 * 1024 * 1024, windowsHide: true,
      timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
      // A partial clone would otherwise download history from the server.
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
  } catch {
    return null;
  }
}

/** The checked-out commit, or null without git or before the first commit. */
export function currentCommit(projectRoot) {
  return git(projectRoot, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
}

/**
 * One entry per change that reached the main line, newest first. A merged pull
 * request counts once, as a whole.
 *
 * @param {string} projectRoot
 * @returns {string[][] | null} the files each change added or modified; empty
 *   when there is no history, null when there is but git could not read it
 */
export function readHistory(projectRoot) {
  const raw = git(projectRoot, [
    '-c', 'core.quotepath=off', 'log', `--max-count=${MAX_COMMITS}`, '--first-parent', '-m',
    '--relative', '--no-renames', '--diff-filter=AM', '--format=%x01', '--name-only',
  ]);
  if (raw === null) return currentCommit(projectRoot) ? null : [];
  return raw.split('\x01').slice(1)
    .map((block) => block.split(/\r?\n/).filter((file) => file && !NOISE_FILE.test(file)))
    .filter((files) => files.length > 0);
}

/**
 * For each source file, the other files that usually change with it. Tests are
 * left out because the `tests` namespace already links them to their source.
 *
 * @param {string[]} files - source files that exist now
 * @param {string[][]} history - from {@link readHistory}
 * @param {(file: string) => boolean} exists - is this path still in the project?
 * @returns {Array<{key:string, content:string, tags:string[], file:string, companions:string[]}>}
 */
export function findCompanions(files, history, exists) {
  const changes = new Map();
  const together = new Map(files.map((file) => [file, new Map()]));
  for (const commit of history) {
    if (commit.length > MAX_COMMIT_FILES) continue;
    for (const file of commit) {
      changes.set(file, (changes.get(file) ?? 0) + 1);
      const others = together.get(file);
      if (!others) continue;
      for (const other of commit) {
        if (other !== file) others.set(other, (others.get(other) ?? 0) + 1);
      }
    }
  }

  const found = [];
  for (const [file, others] of together) {
    const total = changes.get(file);
    const usual = [...others]
      .filter(([other, n]) => n >= MIN_TOGETHER && n / total >= MIN_SHARE
        // Skip a file that changes in most commits anyway.
        && n / total >= MIN_LIFT * (changes.get(other) / history.length)
        && !isTest(other) && exists(other))
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, MAX_COMPANIONS);
    if (usual.length === 0) continue;
    // Sorted by name, so a changed count does not reorder (and re-embed) the entry.
    const companions = usual.map(([other]) => other).sort();
    found.push({
      key: `pattern:together:${file}`,
      content: [
        `# When you change ${file}`,
        'These files usually change with it, so check whether they need the same change:',
        ...companions.map((other) => `- ${other}`),
      ].join('\n'),
      tags: ['generated', 'together'],
      file,
      companions,
      strength: usual[0][1],
    });
  }
  return found
    .sort((a, b) => b.strength - a.strength || (a.file < b.file ? -1 : 1))
    .slice(0, MAX_TOGETHER);
}
