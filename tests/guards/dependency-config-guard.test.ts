/**
 * An override replaces the range every other package asks for. With an open-ended one
 * (`>=4.13.19`), an ordinary update installed hono 5 and cross-spawn 8 under an MCP SDK
 * that supports neither.
 *
 * Dependabot watched a folder that does not exist, so for months it only opened security
 * pull requests and nobody noticed.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { load } from 'js-yaml';
import semver from 'semver';

const ROOT = resolve(__dirname, '../..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

describe('package.json overrides', () => {
  it.each(Object.entries(pkg.overrides as Record<string, string>))('%s cannot jump to a new major version', (_name, range) => {
    const nextMajor = `${semver.minVersion(range)!.major + 1}.0.0`;
    expect(semver.satisfies(nextMajor, range)).toBe(false);
  });
});

describe('.github/dependabot.yml', () => {
  const config = load(readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8')) as {
    updates: Array<{ 'package-ecosystem': string; directory: string }>;
  };
  const evidence: Record<string, string> = { npm: 'package.json', 'github-actions': '.github/workflows' };

  it.each(config.updates.map((u) => [u['package-ecosystem'], u.directory]))('%s in %s has something to update', (ecosystem, directory) => {
    expect(evidence[ecosystem], `no rule here for ${ecosystem}`).toBeDefined();
    expect(existsSync(join(ROOT, directory, evidence[ecosystem]))).toBe(true);
  });

  it('watches the packages moflo ships with', () => {
    expect(config.updates).toContainEqual(expect.objectContaining({ 'package-ecosystem': 'npm', directory: '/' }));
  });
});
