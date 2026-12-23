/**
 * `flo daemon start` must leave a running daemon even when its launcher is slow.
 *
 * The launcher takes the daemon lock, spawns the daemon, pauses, then hands the
 * lock over. On a busy machine the daemon could reach the lock first, read its
 * own launcher as "a daemon is already running", and exit 0. The command still
 * reported success and nothing was running.
 *
 * The preload stretches the launcher's pause well past normal daemon startup, so
 * the daemon gets there first. It runs the real CLI, so it covers each
 * platform's own handoff.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const CLI = path.resolve(__dirname, '..', '..', 'bin', 'cli.js');
const LAUNCHER_PAUSE_MS = 3_000;

let root: string;
let daemonPid: number | null;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moflo-handoff-')));
  fs.mkdirSync(path.join(root, '.moflo'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"handoff-test"}');
  daemonPid = null;
});

afterEach(() => {
  // Fall back to the lock: a failed assertion can leave the daemon unrecorded.
  const pid = daemonPid ?? readLockPid();
  if (pid) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function readLockPid(): number | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, '.moflo', 'daemon.lock'), 'utf8')).pid;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function runCli(preload: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const file = path.join(root, 'preload.mjs');
  fs.writeFileSync(file, preload);
  return spawnSync(process.execPath, ['--import', pathToFileURL(file).href, CLI, 'daemon', 'start', '--quiet', '--no-dashboard', ...args], {
    cwd: root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
    encoding: 'utf8',
    timeout: 40_000,
  });
}

it('leaves a live daemon holding the lock when the launcher is slow to hand over', async () => {
  const marker = path.join(root, 'launcher.txt');
  const result = runCli(`
    import fs from 'node:fs';
    const real = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms !== 100) return real(fn, ms, ...args);
      fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      return real(fn, ${LAUNCHER_PAUSE_MS}, ...args);
    };
  `, []);
  // Without the marker the pause was never stretched and this proves nothing.
  expect(fs.existsSync(marker), 'launcher pause was not stretched').toBe(true);
  expect(result.status, result.stderr).toBe(0);
  const launcherPid = Number(fs.readFileSync(marker, 'utf8'));

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const pid = readLockPid();
    if (pid && pid !== launcherPid && isAlive(pid)) { daemonPid = pid; break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const logFile = path.join(root, '.moflo', 'daemon.log');
  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '(missing)';
  expect(daemonPid, `no live daemon holds the lock. daemon.log: ${log}`).not.toBeNull();
}, 70_000);

it('reports failure when the daemon exits before the handoff', () => {
  // NODE_OPTIONS reaches the daemon too, so the same preload can end it at once.
  const preload = path.join(root, 'dead-daemon.mjs');
  fs.writeFileSync(preload, `
    if (process.argv.includes('--foreground')) process.exit(1);
    const real = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => real(fn, ms === 100 ? ${LAUNCHER_PAUSE_MS} : ms, ...args);
  `);
  const result = runCli('', [], { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` });
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toContain('Daemon exited during startup');
  expect(readLockPid()).toBeNull();
}, 50_000);

it('the daemon says why and fails when its launcher never releases the lock', () => {
  // Stands in for a stuck launcher. The extra arguments make its command line look
  // like one; without them the lock would count as stale.
  const launcher = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'moflo', 'daemon', 'start'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(root, '.moflo', 'daemon.lock'), JSON.stringify({
    pid: launcher.pid, startedAt: Date.now(), label: 'moflo-daemon',
  }));
  try {
    // Run the clock 20x fast so the 15s wait takes under a second.
    const result = runCli(`
      const real = Date.now, start = real();
      Date.now = () => start + (real() - start) * 20;
    `, ['--foreground'], { MOFLO_DAEMON_LAUNCHER_PID: String(launcher.pid) });
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('never released the daemon lock');
  } finally {
    launcher.kill('SIGKILL');
  }
}, 50_000);
