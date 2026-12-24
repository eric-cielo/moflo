import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkNodeVersion } from '../../commands/doctor-checks-runtime.js';

const readRepoFile = (path: string) => readFileSync(resolve(__dirname, '../../../..', path), 'utf8');
const [required, requiredMinor] = /^>=(\d+)\.(\d+)/
  .exec(JSON.parse(readRepoFile('package.json')).engines.node)!
  .slice(1)
  .map(Number);

describe('healer Node.js check', () => {
  it('accepts the oldest version package.json allows, and newer ones', async () => {
    for (const version of [`v${required}.${requiredMinor}.0`, `v${required + 4}.0.0`]) {
      expect(await checkNodeVersion(version)).toMatchObject({ status: 'pass' });
    }
  });

  it('fails anything older and suggests a version that works', async () => {
    for (const version of ['v18.20.0', 'v20.19.0', `v${required}.${requiredMinor - 1}.0`]) {
      expect(await checkNodeVersion(version)).toMatchObject({
        status: 'fail',
        message: `${version} (>= ${required}.${requiredMinor} required)`,
        fix: `nvm install ${required} && nvm use ${required}`,
      });
    }
  });
});

describe('flo on a Node.js without node:sqlite', () => {
  it('says which version it needs instead of crashing', () => {
    const cli = resolve(__dirname, '../../../../bin/cli.js');
    const { status, stderr } = spawnSync(process.execPath, ['--no-experimental-sqlite', cli, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(status).toBe(1);
    expect(stderr).toContain(`needs Node.js ${required}.${requiredMinor} or later`);
    expect(stderr).not.toContain('ERR_UNKNOWN_BUILTIN_MODULE');
  });
});

describe('other places that choose a Node.js version', () => {
  it.each([
    ['the Docker sandbox image', 'docker/sandbox/Dockerfile', /^FROM node:(\d+)/gm],
    ['workflows from `flo github ci`', 'src/cli/commands/github.ts', /node-version: (\d+)/g],
    ['the CI/CD agent example', '.claude/agents/devops/ci-cd/ops-cicd-github.md', /node-version: '(\d+)'/g],
  ])('%s use a supported one', (_name, path, pattern) => {
    const versions = [...readRepoFile(path).matchAll(pattern)].map((match) => Number(match[1]));
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) expect(version).toBeGreaterThanOrEqual(required);
  });
});
