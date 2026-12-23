import { defineConfig } from 'vitest/config';

/**
 * Minimal vitest config for isolation tests.
 * No exclude list — the test-runner passes specific files to run.
 *
 * testTimeout/hookTimeout are bumped here because the isolation batch runs
 * ~40 heavy test files sequentially in one fork (maxWorkers: 1). Tests that
 * finish in 1–2 s alone can still take 10–15 s under cumulative fork
 * pressure (transform cache, dynamic imports, GC). The default 5 s is not
 * enough.
 */
export default defineConfig({
  test: {
    // #981 — disable daemon-routing preamble during tests (see vitest.setup.ts).
    setupFiles: ['./vitest.setup.ts'],
    pool: 'forks',
    execArgv: ['--max-old-space-size=12288'],
    // One file at a time. Vitest 4 dropped `maxForks` and ignores it silently.
    maxWorkers: 1,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Same worktree exclude as the parallel config — vitest treats CLI file
    // paths as patterns, so a relative isolation path can match the same
    // file inside a `.claude/worktrees/<id>/` git worktree.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '.git/**',
      '.claude/worktrees/**',
    ],
  },
});
