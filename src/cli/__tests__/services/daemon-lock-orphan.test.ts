/**
 * Same-project orphan detection tests (#1150).
 *
 * Verifies:
 *   - `findProjectDaemonPids` enumerates real node processes whose command
 *     line is rooted at the test's project tempDir (consumer-install layout).
 *   - `reapSameProjectOrphans` SIGTERMs foreign-PID-same-project daemons,
 *     skipping the lock-holder and our own PID.
 *   - `acquireDaemonLock` reaps orphans once it owns the lock (the second-spawn
 *     case where the lock got unlinked but the daemon stayed alive), and never
 *     when another live daemon owns it.
 *
 * Strategy: spawns a long-running node child as a "fake daemon" whose argv
 * matches the orphan matcher's expectations (`<projectRoot>/bin/cli.js`
 * + `daemon start` + `moflo`). The matcher reads the OS command line via
 * the same platform-introspection chain that production uses.
 *
 * Cross-platform note: orphan scanning is intentionally skipped under
 * vitest by default (`MOFLO_TEST_SKIP_ORPHAN_SCAN=1`, set in
 * vitest.setup.ts). These tests delete the env-var in `beforeEach` and
 * restore it after.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync, symlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn, type ChildProcess } from 'child_process';
import {
  acquireDaemonLock,
  findProjectDaemonPids,
  lockPath,
  reapSameProjectOrphans,
} from '../../services/daemon-lock.js';

// The fake daemon script — a no-op long-running node process. Lives at
// <tempDir>/bin/cli.js so the dogfood-source path candidate matches.
const FAKE_DAEMON_SCRIPT = `
// fake moflo daemon for orphan-scan tests
process.stdin.resume();
setInterval(() => {}, 60_000);
`;

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForDead(pid: number, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return false;
}

/**
 * Remove a temp dir even when a just-killed child still briefly holds its cwd
 * handle. Node's rmSync does NOT retry EPERM/EBUSY by default, so a
 * kill-then-rmdir race throws under Windows fork contention (the OS releases
 * the cwd handle a beat after the process dies). maxRetries/retryDelay polls
 * the release (up to ~1s) instead of failing the first attempt.
 */
function rmDirRetry(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

describe('daemon-lock orphan detection (#1150)', () => {
  let tempDir: string;
  let fakeDaemons: ChildProcess[] = [];
  let priorSkipEnv: string | undefined;

  beforeEach(() => {
    priorSkipEnv = process.env.MOFLO_TEST_SKIP_ORPHAN_SCAN;
    delete process.env.MOFLO_TEST_SKIP_ORPHAN_SCAN;

    tempDir = mkdtempSync(join(tmpdir(), 'orphan-scan-'));
    mkdirSync(join(tempDir, '.moflo'), { recursive: true });
    mkdirSync(join(tempDir, 'bin'), { recursive: true });
    writeFileSync(join(tempDir, 'bin', 'cli.js'), FAKE_DAEMON_SCRIPT);
  });

  afterEach(async () => {
    for (const child of fakeDaemons) {
      try { child.kill('SIGKILL'); } catch { /* ok */ }
    }
    // Give children a beat to actually die before rmSync clobbers their cwd;
    // rmDirRetry then absorbs any residual handle-release lag (Windows EPERM).
    await new Promise(r => setTimeout(r, 100));
    fakeDaemons = [];
    rmDirRetry(tempDir);

    if (priorSkipEnv !== undefined) {
      process.env.MOFLO_TEST_SKIP_ORPHAN_SCAN = priorSkipEnv;
    }
  });

  /**
   * Spawn a fake daemon rooted at `<tempDir>/bin/cli.js`. Returns its PID
   * once we've confirmed it's alive. `prelude` is extra code for it to run.
   */
  function spawnFakeDaemon(prelude = ''): Promise<number> {
    return new Promise((resolve, reject) => {
      const cliPath = join(tempDir, 'bin', 'cli.js');
      writeFileSync(cliPath, prelude + FAKE_DAEMON_SCRIPT);
      // argv: [node, cliPath, 'daemon', 'start']. The matcher needs all of:
      //   - moflo or claude-flow somewhere in cmdline (cliPath includes 'moflo'? no — tempDir might not.
      //     Need to ensure 'moflo' is in cmdline. Add it as a tag arg.)
      //   - 'daemon start' substring
      //   - tempDir path substring
      // Detached + unref so init/launchd is the child's reaper instead of
      // the test parent — when the test parent's event loop is blocked by
      // sleepSyncMs in `terminateOrphan`, an internally-reaped zombie
      // would otherwise keep `kill(pid, 0)` returning success forever and
      // bust the kill-window poll. /proc/<pid>/stat handles this on Linux
      // but macOS has no /proc, so the detach is the macOS-safe path.
      const child = spawn(
        process.execPath,
        [cliPath, 'daemon', 'start', '--moflo-fake-daemon-tag'],
        {
          cwd: tempDir,
          detached: process.platform !== 'win32',
          stdio: 'ignore',
          windowsHide: true,
        },
      );
      child.on('error', reject);
      child.on('spawn', () => {
        if (child.pid) {
          fakeDaemons.push(child);
          if (process.platform !== 'win32') child.unref();
          // Give the process a moment to show up in /proc and ps listings.
          setTimeout(() => resolve(child.pid!), 200);
        } else {
          reject(new Error('spawn returned no pid'));
        }
      });
    });
  }

  // ---------------------------------------------------------------------
  // findProjectDaemonPids — pure matching logic
  // ---------------------------------------------------------------------
  //
  // These cases exercise the matcher (`projectCliCandidates` +
  // `cmdlineMatchesProject`), NOT the OS-introspection chain. They inject a
  // synthetic process list through the production `pidsHint` seam instead of
  // spawning a real process and triggering a machine-wide scan.
  //
  // Why: under full-suite load the real Windows scan
  // (`Get-CimInstance Win32_Process -Filter Name='node.exe'` via a cold
  // PowerShell) is slow enough to blow the per-test budget — a timeout vitest
  // surfaces under the test's name, masquerading as an assertion failure.
  // That's the same "execSync introspection starves under parallel vitest
  // workers" class #1086 fixed for `isDaemonProcess` via
  // `MOFLO_TEST_TRUST_DAEMON_PID`. Injection makes these matcher tests
  // deterministic, instant, and immune to PID reuse / sibling-test
  // contamination. The reap tests below also inject `pidsHint` so they cover
  // the real SIGTERM/process-death path without re-paying the flaky scan; the
  // real `listMofloDaemons*` scan stays covered end-to-end by the single
  // `does not reap a foreign-project daemon` case, which is robust to scan
  // slowness because it asserts the foreign daemon SURVIVES (an empty/slow
  // scan can never produce a wrong kill there).
  describe('findProjectDaemonPids', () => {
    function hintFor(root: string, pid: number): Array<{ pid: number; cmdline: string }> {
      // Build the cmdline from the realpath'd cli.js so it matches the
      // realpath-normalised candidate the matcher derives (Windows 8.3 /
      // symlink resolution + case-folding handled by both sides).
      const cli = realpathSync(join(root, 'bin', 'cli.js'));
      return [{ pid, cmdline: `"${process.execPath}" ${cli} daemon start --moflo-fake-tag` }];
    }

    it('returns empty array when MOFLO_TEST_SKIP_ORPHAN_SCAN=1 (skip wins over a matching hint)', () => {
      const hint = hintFor(tempDir, 4242);
      process.env.MOFLO_TEST_SKIP_ORPHAN_SCAN = '1';
      try {
        expect(findProjectDaemonPids(tempDir, { pidsHint: hint })).toEqual([]);
      } finally {
        delete process.env.MOFLO_TEST_SKIP_ORPHAN_SCAN;
      }
    });

    it('detects a same-project daemon', () => {
      const hint = hintFor(tempDir, 4242);
      expect(findProjectDaemonPids(tempDir, { pidsHint: hint })).toContain(4242);
    });

    it('does NOT detect a daemon rooted at a different project path', () => {
      const hint = hintFor(tempDir, 4242);
      // Probe with a different project root — the tempDir-rooted daemon must
      // not match. This is the exact assertion that flaked under load when it
      // depended on a real machine-wide scan.
      const otherDir = mkdtempSync(join(tmpdir(), 'orphan-scan-other-'));
      mkdirSync(join(otherDir, 'bin'), { recursive: true });
      writeFileSync(join(otherDir, 'bin', 'cli.js'), FAKE_DAEMON_SCRIPT);
      try {
        expect(findProjectDaemonPids(otherDir, { pidsHint: hint })).not.toContain(4242);
      } finally {
        rmDirRetry(otherDir);
      }
    });
  });

  // ---------------------------------------------------------------------
  // Shared moflo install via symlink (git-worktree / Conductor / npm link)
  // ---------------------------------------------------------------------
  //
  // Regression: when a SATELLITE project root symlinks its
  // `node_modules/moflo` back to a MAIN checkout's physical install — a common
  // git-worktree / Conductor space-saver, or `npm link moflo` across projects —
  // both roots' `node_modules/moflo/bin/cli.js` realpath onto the SAME path.
  // The pre-fix matcher realpath'd the full candidate path, collapsing the two
  // roots, so `findProjectDaemonPids(satellite)` matched the MAIN repo's running
  // daemon and `acquireDaemonLock` reaped it as a bogus "same-project orphan"
  // (a daemon-start in the worktree killed the main repo's daemon). The matcher
  // must attribute a daemon by its project root, never by the shared binary.
  describe('shared install via symlink', () => {
    /** Link satelliteDir/node_modules/moflo → mainDir/node_modules/moflo. Returns false if the OS refuses symlinks. */
    function linkSatellite(mainDir: string, satelliteDir: string): boolean {
      const mainBin = join(mainDir, 'node_modules', 'moflo', 'bin');
      mkdirSync(mainBin, { recursive: true });
      writeFileSync(join(mainBin, 'cli.js'), FAKE_DAEMON_SCRIPT);
      mkdirSync(join(satelliteDir, 'node_modules'), { recursive: true });
      try {
        symlinkSync(
          join(mainDir, 'node_modules', 'moflo'),
          join(satelliteDir, 'node_modules', 'moflo'),
          // 'junction' links dirs on Windows without elevation.
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        return true;
      } catch {
        return false; // restricted host (e.g. Windows w/o privilege) — skip
      }
    }

    it('does NOT attribute the main repo daemon to a satellite root sharing its install', () => {
      const mainDir = mkdtempSync(join(tmpdir(), 'orphan-shared-main-'));
      const satelliteDir = mkdtempSync(join(tmpdir(), 'orphan-shared-sat-'));
      try {
        if (!linkSatellite(mainDir, satelliteDir)) return;
        // Precondition for the bug: both roots' cli.js realpath onto one file.
        expect(realpathSync(join(satelliteDir, 'node_modules', 'moflo', 'bin', 'cli.js')))
          .toBe(realpathSync(join(mainDir, 'node_modules', 'moflo', 'bin', 'cli.js')));

        // The main daemon's cmdline records its own real install path.
        const mainCli = realpathSync(join(mainDir, 'node_modules', 'moflo', 'bin', 'cli.js'));
        const hint = [{ pid: 4242, cmdline: `"${process.execPath}" ${mainCli} daemon start --moflo` }];

        // The fix: the satellite root must NOT claim (and thus reap) it…
        expect(findProjectDaemonPids(satelliteDir, { pidsHint: hint })).not.toContain(4242);
        // …while the main root still owns its own daemon (no #1150 regression).
        expect(findProjectDaemonPids(mainDir, { pidsHint: hint })).toContain(4242);
      } finally {
        rmDirRetry(satelliteDir);
        rmDirRetry(mainDir);
      }
    });

    it('a satellite root still reaps ITS OWN orphan (launched via the symlink path)', () => {
      const mainDir = mkdtempSync(join(tmpdir(), 'orphan-shared-main2-'));
      const satelliteDir = mkdtempSync(join(tmpdir(), 'orphan-shared-sat2-'));
      try {
        if (!linkSatellite(mainDir, satelliteDir)) return;
        // A satellite daemon is launched with the satellite's OWN (symlink) path
        // — Node records argv verbatim, it does not realpath argv[1].
        const satCli = join(satelliteDir, 'node_modules', 'moflo', 'bin', 'cli.js');
        const hint = [{ pid: 5252, cmdline: `"${process.execPath}" ${satCli} daemon start --moflo` }];
        expect(findProjectDaemonPids(satelliteDir, { pidsHint: hint })).toContain(5252);
      } finally {
        rmDirRetry(satelliteDir);
        rmDirRetry(mainDir);
      }
    });
  });

  // ---------------------------------------------------------------------
  // reapSameProjectOrphans
  // ---------------------------------------------------------------------
  //
  // These reap tests pass `pidsHint=[pid]` so the reap operates on the real
  // spawned daemon WITHOUT the OS process scan. The scan (cold-shell
  // `Get-CimInstance` on Windows) is the contention-sensitive part — under
  // full-suite fork load it returns late/empty and races the just-spawned
  // child, which used to surface as a `waitForDead` timeout masquerading as an
  // assertion failure. Injecting the PID keeps the REAL SIGTERM/taskkill +
  // real process-death coverage while making the scan deterministic; the scan
  // + matcher itself is covered by the `findProjectDaemonPids` block above and
  // by the `does not reap a foreign-project daemon` end-to-end case below.
  describe('reapSameProjectOrphans', () => {
    it('terminates a foreign-PID same-project daemon', async () => {
      const pid = await spawnFakeDaemon();
      const { reaped, survived } = reapSameProjectOrphans(tempDir, process.pid, undefined, [pid]);
      expect(survived).toEqual([]);
      expect(reaped).toContain(pid);
      expect(await waitForDead(pid)).toBe(true);
    }, 15000);

    it('skips the lock-holder PID', async () => {
      const pid = await spawnFakeDaemon();
      // Pretend the lock points at the fake daemon; reap must not touch it.
      const result = reapSameProjectOrphans(tempDir, process.pid, pid, [pid]);
      expect(result.reaped).not.toContain(pid);
      expect(isAlive(pid)).toBe(true);
    }, 15000);

    it('skips our own PID', async () => {
      // The current vitest worker process won't match the orphan filter
      // (no `daemon start` + `moflo` in its cmdline), but the explicit
      // `ownPid` filter is a defense-in-depth guard the contract relies on.
      const pid = await spawnFakeDaemon();
      const result = reapSameProjectOrphans(tempDir, pid /* pretend it's us */, undefined, [pid]);
      expect(result.reaped).not.toContain(pid);
    }, 15000);
  });

  // ---------------------------------------------------------------------
  // acquireDaemonLock reap
  // ---------------------------------------------------------------------
  describe('acquireDaemonLock reap', () => {
    const lockPid = () => JSON.parse(readFileSync(lockPath(tempDir), 'utf-8')).pid;
    const writeLock = (pid: number) => writeFileSync(
      lockPath(tempDir),
      JSON.stringify({ pid, startedAt: Date.now(), label: 'moflo-daemon' }),
    );

    it('leaves other daemons alone when a live one holds the lock', async () => {
      // The other PID is the holder's still-starting child: killing it and then
      // backing off would leave no daemon at all.
      const holder = await spawnFakeDaemon();
      const starting = await spawnFakeDaemon();
      writeLock(holder);

      const result = acquireDaemonLock(tempDir, process.pid, { pidsHint: [holder, starting] });
      expect(result).toEqual({ acquired: false, holder });
      expect(await waitForDead(starting, 300)).toBe(false);
    }, 15000);

    it('backs off without reaping when the lock changes hands during the scan', async () => {
      const winner = await spawnFakeDaemon();
      const pidsHint = [winner];
      pidsHint.filter = function (this: number[], ...args: any[]) {
        writeLock(winner);
        return (Array.prototype.filter as any).apply(this, args);
      } as any;

      expect(acquireDaemonLock(tempDir, process.pid, { pidsHint })).toEqual({ acquired: false, holder: winner });
      expect(await waitForDead(winner, 300)).toBe(false);
    }, 15000);

    it('still holds the lock after reaping an orphan that deletes it on shutdown', async () => {
      const orphan = await spawnFakeDaemon(`
        process.on('SIGTERM', () => {
          require('fs').rmSync(${JSON.stringify(lockPath(tempDir))}, { force: true });
          process.exit(0);
        });`);

      const result = acquireDaemonLock(tempDir, process.pid, { pidsHint: [orphan] });
      expect(result.acquired).toBe(true);
      expect(lockPid()).toBe(process.pid);
    }, 15000);

    it('reaps an orphan when the lock is absent (second-spawn case)', async () => {
      const pid = await spawnFakeDaemon();
      // Simulate the bug: a daemon is alive but the lock got unlinked.
      const lock = lockPath(tempDir);
      if (existsSync(lock)) rmSync(lock);

      // Inject the orphan PID so the pre-acquire reap skips the OS scan — keeps
      // the real acquire→reap→SIGTERM path while removing the scan flake.
      const result = acquireDaemonLock(tempDir, process.pid, { pidsHint: [pid] });
      expect(result.acquired).toBe(true);
      expect(await waitForDead(pid)).toBe(true);
    }, 15000);

    it('does not reap a foreign-project daemon', async () => {
      const pid = await spawnFakeDaemon();

      // Acquire the lock in a different project tempDir — fake daemon for
      // tempDir must NOT be killed.
      const otherDir = mkdtempSync(join(tmpdir(), 'orphan-scan-other-acquire-'));
      mkdirSync(join(otherDir, '.moflo'), { recursive: true });
      try {
        const result = acquireDaemonLock(otherDir);
        expect(result.acquired).toBe(true);
        expect(isAlive(pid)).toBe(true);
      } finally {
        rmDirRetry(otherDir);
      }
    }, 15000);
  });
});
