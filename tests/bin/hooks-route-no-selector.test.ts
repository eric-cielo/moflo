/**
 * Older projects may still run `hooks.mjs route` on every prompt. It must not
 * start a moflo process to choose an agent any more (#1551).
 */

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanTempRoot, makeTempRoot } from './_helpers.js';

const HOOKS = resolve(__dirname, '../../bin/hooks.mjs');

describe('hooks.mjs route', () => {
  let root: string;
  let calls: string;

  beforeEach(() => {
    root = makeTempRoot('hooks-route');
    calls = join(root, 'calls.txt');
    writeFileSync(join(root, 'package.json'), '{"name":"consumer-app"}');
    mkdirSync(join(root, '.claude'), { recursive: true });
    const bin = join(root, 'node_modules', 'moflo', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'cli.js'),
      `require('fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');`,
    );
  });
  afterEach(() => cleanTempRoot(root));

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [HOOKS, ...args], {
      cwd: root,
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
      encoding: 'utf-8',
      timeout: 30_000,
      windowsHide: true,
    });

  it('starts nothing and prints nothing for an ordinary prompt', () => {
    // Control: the stub CLI is found and records calls, so silence means something.
    expect(run('pre-edit', '--file', 'a.ts').status).toBe(0);
    expect(readFileSync(calls, 'utf-8')).toContain('hooks pre-edit');
    writeFileSync(calls, '');

    const result = run('route', '--task', 'fix the login bug');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(existsSync(calls) && readFileSync(calls, 'utf-8')).toBe('');
  });
});
