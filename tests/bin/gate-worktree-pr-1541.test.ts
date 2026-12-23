/**
 * #1541 — the PR gates' no-source exemption must read the branch the PR is for.
 *
 * It used to diff CLAUDE_PROJECT_DIR. From a git worktree that is the main
 * checkout, so a docs PR was blocked, and a source PR got through whenever the
 * main checkout sat on a docs branch.
 *
 * Runs the real hook bridge and gate against real worktrees.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';

const REPO_ROOT = resolve(__dirname, '../..');
const GATES = ['check-before-pr', 'check-before-done'];

let base: string;
let main: string;
const worktree = (name: string) => join(base, name);

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', timeout: 30_000 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

function commit(cwd: string, files: string[]) {
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), `${file}\n`);
  }
  git(cwd, 'add', '-A', '-f');
  git(cwd, 'commit', '-qm', 'change');
}

function run(gate: string, command: string, cwd?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: main };
  delete env.HOOK_CWD;
  const r = spawnSync(process.execPath, [join(main, '.claude', 'helpers', 'gate-hook.mjs'), gate], {
    cwd: main, encoding: 'utf-8', timeout: 30_000, env,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, ...(cwd ? { cwd } : {}) }),
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

function expectExempt(command: string, cwd?: string, note = 'No source files in branch diff') {
  for (const gate of GATES) {
    const r = run(gate, command, cwd);
    expect(r.out, gate).toContain(note);
    expect(r.status, gate).toBe(0);
  }
}

function expectGated(command: string, cwd?: string) {
  for (const gate of GATES) {
    const r = run(gate, command, cwd);
    expect(r.out, gate).toContain('BLOCKED');
    expect(r.status, gate).toBe(2);
  }
}

beforeAll(() => {
  // Under the repo, not os.tmpdir(): the gates exempt tmp-rooted projects (#1348).
  base = resolve(REPO_ROOT, '.testoutput', `gate-1541-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  main = join(base, 'main checkout');
  mkdirSync(join(main, '.claude', 'helpers'), { recursive: true });
  for (const f of ['gate.cjs', 'gate-hook.mjs', 'pr-create-command.cjs']) {
    copyFileSync(join(REPO_ROOT, 'bin', f), join(main, '.claude', 'helpers', f));
  }
  git(main, 'init', '-q', '-b', 'main', '.');
  git(main, 'config', 'user.email', 't@t.t');
  git(main, 'config', 'user.name', 't');
  git(main, 'config', 'core.autocrlf', 'false');
  commit(main, ['src.ts']);
  const branches: Record<string, string[]> = {
    skills: ['README.md', 'data.json', '.claude/skills/x/SKILL.md', '.claude/skills/x/run.js'],
    source: ['README.md', 'lib/new.ts'],
    accent: ['lib/é.ts'],
  };
  for (const [name, files] of Object.entries(branches)) {
    git(main, 'worktree', 'add', '-q', '-b', name, worktree(name));
    commit(worktree(name), files);
  }
}, 60_000);

afterEach(() => git(main, 'checkout', '-q', 'main'));

afterAll(() => {
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    /* Windows may hold handles — non-fatal */
  }
});

describe('no-source exemption from a worktree (#1541)', () => {
  it('exempts a branch with no source, reached with cd', () => {
    expectExempt('cd ../skills && gh pr create --fill', main);
    expectExempt(`cd "${worktree('skills')}" && gh pr create --fill`, main);
  });

  it('resolves cd against the project when the host sends no cwd', () => {
    expectExempt('cd ../skills && gh pr create --fill');
  });

  it('still gates a branch that changes source', () => {
    expectGated('cd ../source && gh pr create --fill', main);
    expectGated('gh pr create --fill', worktree('source'));
  });

  it('uses the directory the command starts in', () => {
    expectExempt('gh pr create --fill', worktree('skills'));
    expectExempt('gh pr create --fill', join(worktree('skills'), '.claude', 'skills'));
  });

  it('uses the branch --head names', () => {
    expectExempt('gh pr create --head skills --fill', main);
    expectExempt('gh pr create --head someone:skills --fill', main);
    expectGated('gh pr create --head source --fill', worktree('skills'));
    expectGated('gh pr create --head no-such-branch --fill', worktree('skills'));
  });

  it('gates a --head only the shell can read, unless it is the current branch', () => {
    expectGated('B=source; gh pr create --head "$B" --fill', worktree('skills'));
    expectExempt('gh pr create --head "$(git branch --show-current)" --fill', worktree('skills'));
  });

  it('reads the pushed branch as well as a local one of the same name', () => {
    git(main, 'update-ref', 'refs/remotes/origin/skills', 'source');
    expectGated('gh pr create --head skills --fill', main);
    git(main, 'update-ref', '-d', 'refs/remotes/origin/skills');
    expectExempt('gh pr create --head skills --fill', main);
  });

  it('gates a source PR while the main checkout is on a docs branch', () => {
    git(main, 'checkout', '-q', '-B', 'docs');
    commit(main, ['notes.md']);
    expectExempt('gh pr create --fill', main, 'Docs-only (1 file)');
    expectGated('cd ../source && gh pr create --fill', main);
  });

  it('gates when any directory the command may be in has source', () => {
    git(main, 'checkout', '-q', '-B', 'docs');
    commit(main, ['notes.md']);
    expectGated('pushd ../skills && git pull; popd; gh pr create --fill', worktree('source'));
    expectGated('if [ -d ../source ]; then cd ../source; else cd ../skills; fi; gh pr create --fill', main);
    expectGated('if false; then cd ../skills; else cd ../source; fi; gh pr create --fill', main);
    expectExempt('[ -d ../missing ] && cd ../missing; gh pr create --fill', main, 'Docs-only');
    expectExempt('cd "$(git rev-parse --show-toplevel)" && gh pr create --fill', main, 'Docs-only');
  });

  it('gates a command that opens too many PRs to check', () => {
    expectGated('gh pr create --fill; '.repeat(6), worktree('skills'));
  });

  it('needs every PR a command opens to have no source', () => {
    expectGated('(cd ../skills && gh pr create --fill) && (cd ../source && gh pr create --fill)', main);
    expectExempt('(cd ../skills && gh pr create --fill) && cd ../skills && gh pr create --fill', main);
  });

  it('gates an empty diff and a directory that is not there', () => {
    expectGated('gh pr create --fill', main);
    expectGated('cd ../missing && gh pr create --fill', main);
  });

  it('sees source in a file with a non-ASCII name', () => {
    expectGated('gh pr create --fill', worktree('accent'));
  });
});
