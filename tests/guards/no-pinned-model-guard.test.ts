/**
 * moflo runs Claude on the model the user chose. A model fixed in shipped code
 * overrides that choice, and goes stale: auto-meditate stayed on an old Haiku.
 * The only exceptions are the reviewers that /flo-simplify and /verify launch, and
 * `simplify-classify.cjs` is what sizes the first of those.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const SETS_A_MODEL = /ANTHROPIC_MODEL\w*['"]?\]?\s*[:=](?!=)|['"]--model\b|\bmodel\s*[:=](?!=)[^,;\n]*['"](?:opus|sonnet|haiku)['"]/;

const shipped = ['bin', 'src/cli'].flatMap((dir) =>
  (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter((file) => /\.(ts|mjs|cjs|js)$/.test(file) && !file.includes('__tests__') && !file.includes('node_modules') && !file.endsWith('simplify-classify.cjs'))
    .map((file) => join(dir, file)));

describe('no model fixed in shipped code', () => {
  it('leaves the model to the user wherever moflo starts Claude', () => {
    expect(shipped.length).toBeGreaterThan(300);
    const setting = shipped.filter((file) => SETS_A_MODEL.test(readFileSync(join(ROOT, file), 'utf-8')));
    expect(setting).toEqual([]);
  });

  it.each(['ANTHROPIC_MODEL: MODEL,', "env.ANTHROPIC_MODEL = ids['x'];", "env['ANTHROPIC_MODEL'] = 'x';", "['--model', 'x']", "model: 'opus',", "model: headless.model || 'sonnet',", "'--model=opus'"])(
    'would catch %s', (code) => expect(code).toMatch(SETS_A_MODEL));
});
