/**
 * What the `patterns` namespace holds: helpers that several files share, files
 * that usually change together, and whatever a person or Claude saved there.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { findCompanions, findHelpers, readHistory } from '../../bin/lib/code-patterns.mjs';
import { computeStepFingerprint } from '../../bin/lib/index-fingerprint.mjs';
import { openBackend } from '../../bin/lib/get-backend.mjs';

const BIN = resolve(__dirname, '../../bin');
const sources = (files: Record<string, string>) => new Map(Object.entries(files));
const helper = (files: Record<string, string>, name: string) => findHelpers(sources(files)).find((h) => h.name === name);

describe('findHelpers', () => {
  const lib = [
    '/**',
    ' * Turn any thrown value into readable text.',
    ' * @param e the value',
    ' */',
    'export function errorText(e: unknown): string {',
    '  return String(e);',
    '}',
  ].join('\n');
  const user = "import { errorText } from './lib/errors.js';\nlog(`failed: ${errorText(err)}`);\n";

  it('says what a shared helper does, where it is, and how it is used', () => {
    const found = helper({ 'src/lib/errors.ts': lib, 'src/a.ts': user, 'src/b.ts': user, 'src/c.ts': user }, 'errorText')!;
    expect(found.key).toBe('pattern:helper:src/lib/errors.ts#errorText');
    expect(found.content).toContain('Turn any thrown value into readable text.');
    expect(found.content).not.toContain('@param');
    expect(found.content).toContain('Defined in src/lib/errors.ts, used by 3 files');
    expect(found.content).toContain('Example, from src/a.ts: log(`failed: ${errorText(err)}`);');
  });

  it('ignores a function that only one or two files use', () => {
    expect(helper({ 'src/lib/errors.ts': lib, 'src/a.ts': user, 'src/b.ts': user }, 'errorText')).toBeUndefined();
  });

  it('does not mistake a library function for a project one with the same name', () => {
    const own = 'export function join(a: string) { return a; }\n';
    const other = "import { join } from 'path';\njoin('a');\n";
    expect(helper({ 'src/text.ts': own, 'a.ts': other, 'b.ts': other, 'c.ts': other }, 'join')).toBeUndefined();
  });

  it('does not credit a library import to a project file of the same name', () => {
    const own = 'export function join(a: string) { return a; }\n';
    for (const from of ['path', 'node:path', 'lodash/path']) {
      const other = `import { join } from '${from}';\njoin('a');\n`;
      expect(helper({ 'src/path.ts': own, 'a.ts': other, 'b.ts': other, 'c.ts': other }, 'join'), from).toBeUndefined();
    }
  });

  it('resolves file names with dots, and index files that re-export', () => {
    const def = 'export function make() {}\n';
    const uses = (from: string) => ({ 'src/x.ts': from, 'src/y.ts': from, 'src/z.ts': from });
    const file = (from: string) => `import { make } from '${from}';\nmake();\n`;
    expect(helper({ 'src/a.service.ts': def, 'src/b.service.ts': def, ...uses(file('./a.service')) }, 'make')?.file).toBe('src/a.service.ts');
    expect(helper({ 'src/users.service.ts': def, ...uses(file('@app/users.service')) }, 'make')?.users).toBe(3);
    expect(helper({ 'src/lib/make.ts': def, 'src/lib/index.ts': "export * from './make';\n", ...uses(file('./lib')) }, 'make')?.users).toBe(3);
  });

  it('does not count a Go method as a use of a function with the same name', () => {
    const def = 'package log\nfunc Error(s string) {}\n';
    const method = 'package main\nfunc run() { fmt.Println(err.Error()) }\n';
    const call = 'package main\nfunc run() { log.Error("x") }\n';
    expect(helper({ 'log/log.go': def, 'a.go': method, 'b.go': method, 'c.go': method }, 'Error')).toBeUndefined();
    expect(helper({ 'log/log.go': def, 'a.go': call, 'b.go': call, 'c.go': call }, 'Error')?.users).toBe(3);
  });

  it('stays fast when thousands of files share a name, and on pages of blank lines', () => {
    const files: Record<string, string> = { 'blank.py': '\n'.repeat(200_000) };
    for (let i = 0; i < 20_000; i++) {
      files[`app/p${i}/page.ts`] = `export const metadata = 1;\nimport { metadata as m } from '../p${(i + 1) % 20_000}/page';\n`;
    }
    const start = performance.now();
    findHelpers(sources(files));
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('tells apart two helpers with the same name', () => {
    const def = 'export function load() {}\n';
    const uses = (from: string) => `import { load } from '${from}';\nload();\n`;
    const found = findHelpers(sources({
      'src/users.ts': def, 'src/orders.ts': def,
      'src/a.ts': uses('./users.js'), 'src/b.ts': uses('./users.js'), 'src/c.ts': uses('./users.js'), 'src/d.ts': uses('./orders.js'),
    }));
    expect(found.map((h) => [h.file, h.users])).toEqual([['src/users.ts', 3]]);
  });

  it('finds helpers with overloads, path aliases and dynamic imports', () => {
    const def = '/** Parse a date. */\nexport function parse(a: string): Date;\nexport function parse(a: number): Date;\nexport function parse(a: any) { return new Date(a); }\n';
    const found = helper({
      'src/dates.ts': def,
      'src/a.ts': "import { parse } from '@/dates';\nparse(1);\n",
      'src/b.ts': "const { parse } = await import('./dates.js');\nparse(2);\n",
      'src/c.ts': "import { type X, parse as p } from '~/dates';\n",
    }, 'parse');
    expect(found?.users).toBe(3);
    expect(found?.content).toContain('Parse a date.');
  });

  it('works for Python, Go and Rust', () => {
    const py = 'from app.text import (\n    slugify,\n)\nx = slugify("a")\n';
    expect(helper({
      'app/text.py': 'def slugify(value):\n    """Make a URL-safe name."""\n    return value\n', 'a.py': py, 'b.py': py, 'c.py': py,
    }, 'slugify')?.content).toContain('Make a URL-safe name.');

    const go = 'package main\nfunc run() { text.Slugify("a") }\n';
    expect(helper({
      'text/text.go': '// Slugify makes a URL-safe name.\nfunc Slugify(s string) string { return s }\n', 'a.go': go, 'b.go': go, 'c.go': go,
    }, 'Slugify')?.content).toContain('makes a URL-safe name');

    const rs = 'use crate::text::slugify;\nfn run() { slugify("a"); }\n';
    expect(helper({
      'src/text.rs': '/// Makes a URL-safe name.\npub fn slugify(s: &str) -> &str { s }\n', 'src/a.rs': rs, 'src/b.rs': rs, 'src/c.rs': rs,
    }, 'slugify')?.content).toContain('Makes a URL-safe name.');
  });

  it('finds an example for a name that contains a dollar sign', () => {
    const use = "import { $get$ } from './http';\nconst user = $get$('/me');\n";
    const found = helper({ 'src/http.ts': 'export function $get$(url: string) {}\n', 'src/a.ts': use, 'src/b.ts': use, 'src/c.ts': use }, '$get$')!;
    expect(found.content).toContain("Example, from src/a.ts: const user = $get$('/me');");
  });

  it('reads Windows line endings', () => {
    const crlf = (text: string) => text.replace(/\n/g, '\r\n');
    const found = helper({ 'src/lib/errors.ts': crlf(lib), 'src/a.ts': crlf(user), 'src/b.ts': crlf(user), 'src/c.ts': crlf(user) }, 'errorText')!;
    expect(found.content).toContain('Turn any thrown value into readable text.');
    expect(found.content).not.toContain('\r');
  });

  it('keeps the entry the same when a widely used helper gains one user', () => {
    const files: Record<string, string> = { 'src/lib/errors.ts': lib };
    for (let i = 10; i < 22; i++) files[`src/u${i}.ts`] = user;
    const before = helper(files, 'errorText')!.content;
    files['src/u22.ts'] = user;
    expect(helper(files, 'errorText')!.content).toBe(before);
  });
});

describe('findCompanions', () => {
  const quiet = Array.from({ length: 20 }, (_, i) => [`docs/${i}.md`]);
  const all = () => true;

  it('names the files that usually change with a file', () => {
    const history = [...Array(4).fill(['src/schema.ts', 'db/schema.sql']), ['src/schema.ts'], ...quiet];
    const [found] = findCompanions(['src/schema.ts'], history, all);
    expect(found.key).toBe('pattern:together:src/schema.ts');
    expect(found.companions).toEqual(['db/schema.sql']);
  });

  it.each([
    ['happened only twice', [...Array(2).fill(['a.ts', 'b.ts']), ...quiet], all],
    ['is less common than not', [...Array(3).fill(['a.ts', 'b.ts']), ...Array(4).fill(['a.ts']), ...quiet], all],
    ['changes in every commit anyway', [...Array(4).fill(['a.ts', 'b.ts']), ...quiet.map((f) => [...f, 'b.ts'])], all],
    ['no longer exists', [...Array(4).fill(['a.ts', 'b.ts']), ...quiet], (f: string) => f !== 'b.ts'],
    ['is a test, which the tests namespace links', [...Array(4).fill(['a.ts', 'a.test.ts']), ...quiet], all],
    ['came from a sweeping change', [...Array(4).fill(['a.ts', 'b.ts', ...Array.from({ length: 40 }, (_, i) => `x${i}.ts`)]), ...quiet], all],
  ])('leaves out a file that %s', (_why, history, exists) => {
    expect(findCompanions(['a.ts'], history as string[][], exists)).toEqual([]);
  });
});

describe('flo-patterns, end to end', () => {
  let root: string;

  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd: root, stdio: 'ignore', windowsHide: true,
  });
  const write = (rel: string, body: string) => {
    const full = join(root, ...rel.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  };
  const index = () => {
    const run = spawnSync('node', [join(BIN, 'index-patterns.mjs')], {
      cwd: root, encoding: 'utf-8', timeout: 50_000, input: '', windowsHide: true,
      env: { ...process.env, CLAUDE_PROJECT_DIR: root, GIT_CEILING_DIRECTORIES: dirname(root) },
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    return run.stdout;
  };
  const withDb = async <T>(use: (db: any) => T): Promise<T> => {
    const db = await openBackend(root, { create: true });
    try { return use(db); } finally { db.save(); db.close(); }
  };
  const save = (key: string, tags: string[] = []) => withDb((db) => {
    db.run(
      "INSERT INTO memory_entries (id, key, namespace, content, tags, status) VALUES (?, ?, 'patterns', 'saved', ?, 'active')",
      [`id-${key}`, key, JSON.stringify(tags)],
    );
  });
  const keys = () => withDb((db) => {
    const stmt = db.prepare("SELECT key FROM memory_entries WHERE namespace = 'patterns' ORDER BY key");
    const out: string[] = [];
    while (stmt.step()) out.push(String(stmt.getAsObject().key));
    stmt.free();
    return out;
  });

  const GENERATED = ['pattern:helper:src/slug.ts#slug', 'pattern:together:src/slug.ts'];

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'moflo-patterns-')));
    git('init', '-q', '.');
    write('package.json', '{"name":"fixture"}');
    write('.gitignore', '.moflo/\n');
    for (const name of ['a', 'b', 'c']) write(`src/${name}.ts`, "import { slug } from './slug.js';\nslug('x');\n");
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    for (let i = 0; i < 4; i++) {
      write('src/slug.ts', `/** Make a URL-safe name. */\nexport function slug(s: string) { return s + ${i}; }\n`);
      write('docs/slug.md', `version ${i}\n`);
      git('add', '-A');
      git('commit', '-q', '-m', `change ${i}`);
      write(`docs/other${i}.md`, 'x\n');
      git('add', '-A');
      git('commit', '-q', '-m', `other ${i}`);
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it('stores both kinds of pattern, and only those', { timeout: 60_000 }, async () => {
    index();
    expect(await keys()).toEqual(GENERATED);
    expect(index()).toContain('No changes detected');
  });

  it('keeps patterns that people and Claude saved, and clears what older versions generated', { timeout: 60_000 }, async () => {
    index();
    const saved = [
      'pattern-1700000000000', 'pattern-api-errors', 'pattern:my-naming-rule', 'retry-db-calls',
      'pattern:helper:retry', 'pattern:together:api', 'pattern:file:naming', 'pattern:class:Services',
    ];
    for (const key of saved) await save(key, ['source:manual']);
    await save('pattern:file:src/a.ts', ['file-pattern']);
    await save('pattern:class:FooService', ['class-pattern', 'service']);
    await save('pattern:routes:src/a.ts', ['route-pattern', 'api']);
    await save('pattern-import-module-e9oqfm', ['import-module', 'pretrain', 'depth-medium']);

    write('src/a.ts', "import { slug } from './slug.js';\nslug('changed');\n");
    index();
    expect(await keys()).toEqual([...saved, ...GENERATED].sort());
  });

  it('notices new history even when no source file changed', { timeout: 60_000 }, async () => {
    index();
    write('docs/slug.md', 'only docs\n');
    git('add', '-A');
    const gate = computeStepFingerprint('patterns-index', root);
    git('commit', '-q', '-m', 'docs');
    expect(computeStepFingerprint('patterns-index', root)).not.toEqual(gate);
    expect(index()).not.toContain('No changes detected');
  });

  it('keeps what it knew when git cannot read the history', { timeout: 60_000 }, async () => {
    index();
    // The commit resolves, but its parent is gone, so `git log` fails.
    const parent = execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd: root, encoding: 'utf-8', windowsHide: true }).trim();
    rmSync(join(root, '.git', 'objects', parent.slice(0, 2), parent.slice(2)), { force: true });
    expect(readHistory(root)).toBeNull();
    write('src/a.ts', "import { slug } from './slug.js';\nslug('changed');\n");
    expect(index()).toContain('Could not read git history');
    expect(await keys()).toEqual(GENERATED);
  });

  it('has no history before the first commit', () => {
    rmSync(join(root, '.git'), { recursive: true, force: true, maxRetries: 5 });
    git('init', '-q', '.');
    expect(readHistory(root)).toEqual([]);
  });

  it('reads the history of a project in a subfolder of the repository', () => {
    expect(readHistory(join(root, 'docs'))!.flat()).toContain('slug.md');
  });

  it('counts a merged branch as one change', () => {
    const before = readHistory(root)!.length;
    git('checkout', '-q', '-b', 'feature');
    write('src/a.ts', '1\n');
    git('commit', '-qam', 'one');
    write('src/b.ts', '2\n');
    git('commit', '-qam', 'two');
    git('checkout', '-q', '-');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'feature');
    const history = readHistory(root)!;
    expect(history).toHaveLength(before + 1);
    expect(history[0].sort()).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('still finds helpers without git', { timeout: 60_000 }, async () => {
    rmSync(join(root, '.git'), { recursive: true, force: true, maxRetries: 5 });
    index();
    expect(await keys()).toEqual(['pattern:helper:src/slug.ts#slug']);
  });
});
