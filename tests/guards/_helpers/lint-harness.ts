/**
 * Shared harness for the source-guard suites.
 *
 * Both `hash-fallback-guard.test.ts` and `source-guards.test.ts` run the real
 * oxlint binary against the repo's own config — that is the whole point: a
 * guard is only proven by making the linter actually fire it, not by asserting
 * on the config object.
 *
 * oxlint cannot lint a string under a pretend path, so each case is written to
 * a throwaway project that mirrors the repo's layout and re-exports its config.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPO_ROOT = resolve(__dirname, '../../..');

const OXLINT = join(REPO_ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint');
const CONFIG = 'oxlint.config.mjs';

/** Plugin paths resolve against the config file, so re-anchor them to the repo. */
const CONFIG_URL = JSON.stringify(pathToFileURL(join(REPO_ROOT, CONFIG)).href);
const CONFIG_SOURCE = `
import config from ${CONFIG_URL};
export default {
  ...config,
  jsPlugins: config.jsPlugins.map(p => new URL(p, ${CONFIG_URL}).href),
};
`;

function runOxlint(cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      process.execPath,
      // `.claude` is named because oxlint skips dot-directories unless asked,
      // exactly as `npm run lint` names it.
      [OXLINT, '-c', CONFIG, '-f', 'json', '.', '.claude/scripts'],
      { cwd, encoding: 'utf8' },
      // It exits non-zero when it finds violations, so judge by the output. A
      // plugin or config that fails to load prints an error instead of JSON.
      (error, stdout, stderr) => {
        if (stdout.trimStart().startsWith('{')) done(stdout);
        else fail(new Error(`oxlint did not run: ${stderr || stdout || error}`));
      },
    );
  });
}

/**
 * True when linting `source` as `filePath` produces at least one error from
 * `ruleId`.
 *
 * `filePath` drives override resolution, so it must be a path inside the repo
 * and match any per-file exemption exactly. The repo's own file is never read
 * or written. An ignored path reads as "no violation".
 */
export async function violates(
  source: string,
  filePath: string,
  ruleId = 'guards/no-restricted-syntax',
): Promise<boolean> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'moflo-lint-')));
  try {
    const target = join(root, relative(REPO_ROOT, filePath));
    mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source);
    writeFileSync(join(root, CONFIG), CONFIG_SOURCE);

    const { diagnostics } = JSON.parse(await runOxlint(root)) as {
      diagnostics: Array<{ code?: string; severity: string; message: string }>;
    };
    // A diagnostic with no rule is a parse failure: the fixture proved nothing.
    const broken = diagnostics.find(d => !d.code);
    if (broken) throw new Error(`fixture did not parse: ${broken.message}`);

    // oxlint reports `plugin/rule` as `plugin(rule)`, core rules as `eslint(rule)`.
    const [rule, plugin = 'eslint'] = ruleId.split('/').reverse();
    return diagnostics.some(d => d.code === `${plugin}(${rule})` && d.severity === 'error');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
