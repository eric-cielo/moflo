/**
 * Auto-fix dispatch for `flo doctor --fix`.
 *
 * Maps each named HealthCheck to a programmatic fix function (preferred over
 * shell-out where possible). Falls back to running the check's `fix` string
 * if it looks like an `npx`/`npm`/`claude` command.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, readdirSync } from 'fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'path';
import { output } from '../output.js';
import { errorDetail } from '../shared/utils/error-detail.js';
import { atomicWriteFileSync } from '../shared/utils/atomic-file-write.js';
import { normalizeLegacyFileToolRules, repairHookWiring, rewriteIncorrectHookWiring } from '../services/hook-wiring.js';
import { findProjectDaemonPids, getDaemonLockHolder } from '../services/daemon-lock.js';
import { findProjectRoot, hasMofloStateMarker, resolveStateRoot } from '../services/project-root.js';
import { legacyMemoryDbPath, legacyMemoryDbBakPath, memoryDbPath, mofloDir } from '../services/moflo-paths.js';
import { findZombieProcesses } from './doctor-zombies.js';
import { loadToolArrays, getTool } from './doctor-checks-functional-shared.js';
import { SWARM_AGENTS_NS } from '../swarm/swarm-persistence.js';
import { inspectMcpConfigs } from './doctor-checks-config.js';
import { installClaudeCode, runCommand } from './doctor-checks-runtime.js';
import type { HealthCheck } from './doctor-types.js';

/** Run a shell command as a fix action. Returns true on exit code 0. */
async function runFixCommand(cmd: string): Promise<boolean> {
  try {
    await runCommand(cmd, 30_000);
    return true;
  } catch {
    return false;
  }
}

/** `realpathSync` if the path exists, else the absolutized string. */
function canonical(p: string): string {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch { return abs; }
}

/**
 * Nearest moflo root at or above `from` (inclusive), or null.
 *
 * Shares `hasMofloStateMarker` with `findProjectRoot`'s Pass A rather than
 * restating the marker set: a guard that tests a narrower signal than the
 * resolver it guards is blind exactly where it matters, which is #1431's
 * fourth defect. `findAncestorMofloRoot` is deliberately not reused — it tests
 * only `.moflo/moflo.db`, and it is exclusive of its starting directory.
 */
function nearestMofloRoot(from: string): string | null {
  const start = resolve(from);
  const fsRoot = parse(start).root;
  let dir = start;
  while (dir !== fsRoot) {
    // Same skip as Pass A — a marker inside `node_modules` is a vendored
    // package's state, not a project root.
    if (basename(dir) === 'node_modules') { dir = dirname(dir); continue; }
    if (hasMofloStateMarker(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Resolve the project root the daemon auto-fixes may act on, or null to refuse.
 *
 * The fixes SIGTERM processes and unlink lock files, so an over-broad root is
 * not a cosmetic error. `findProjectRoot()` Pass A deliberately returns the
 * TOPMOST ancestor carrying `.moflo/moflo.db` (#1174, so a monorepo's root
 * daemon is canonical). For a checkout nested inside an unrelated project that
 * walk climbs past our own root and lands on the parent's — whose daemons are
 * not ours to kill. These handlers were previously rooted at `process.cwd()`,
 * where that case degraded to a harmless no-op (`pids` came back empty), so
 * aligning them with `checkDaemonOrphan` must not convert a no-op into a kill.
 *
 * Refuse whenever a NEARER moflo root sits at or above the cwd and differs
 * from the resolved root: that is the nested-checkout signature. Both sides are
 * realpath'd before comparison (Rule #1 §2) — `findProjectRoot` may hand back a
 * raw `CLAUDE_PROJECT_DIR` while the walk yields a resolved path, and on macOS
 * `/var/folders` vs `/private/var/folders` would otherwise compare unequal.
 */
function daemonFixRoot(): string | null {
  const root = findProjectRoot();
  const rootC = canonical(root);
  const cwdC = canonical(process.cwd());

  // Containment first: the cwd must live inside the root we are about to reap
  // in. `findProjectRoot` returns `CLAUDE_PROJECT_DIR` verbatim when set, and
  // that variable is inherited by hooks, test runners, and spawned tools whose
  // cwd may be somewhere else entirely — a temp fixture, `/`, another repo.
  // Without this check the handler happily reaps the daemons of whatever
  // project the environment names, from a cwd with no relationship to it.
  // `relative` + `isAbsolute` rather than string prefixing: on Windows two
  // different drive letters yield an absolute result, which must count as
  // "outside" (Rule #1).
  const rel = relative(rootC, cwdC);
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) return null;

  const nearest = nearestMofloRoot(cwdC);
  // No moflo state anywhere at or above cwd: nothing to disambiguate, and the
  // scan will find no same-project daemons anyway.
  if (nearest === null) return root;
  return canonical(nearest) === rootC ? root : null;
}

/**
 * Fix the `Config File` check by creating the project's JSON config.
 *
 * The return value is derived from the file being on disk afterwards, NOT from
 * the exit code of `config init`. That distinction is the whole fix: the
 * command used to print "Creating claude-flow.config.json..." and exit 0
 * without a single filesystem call, so `--fix` reported `applied: true` on
 * every run while the warning it claimed to fix never cleared. An exit code is
 * a claim; the file is the evidence.
 *
 * `deps` is injectable so tests can pin both branches without spawning npx —
 * in particular the regression case, where the command "succeeds" and leaves
 * nothing behind.
 */
export async function fixConfigFile(
  deps: { root?: string; run?: (cmd: string) => Promise<boolean> } = {},
): Promise<boolean> {
  try {
    const root = deps.root ?? resolveStateRoot();
    const run = deps.run ?? runFixCommand;
    const { findCliConfigFile } = await import('../config/cli-config-store.js');

    if (findCliConfigFile(root)) return true;

    const cfDir = mofloDir(root);
    if (!existsSync(cfDir)) mkdirSync(cfDir, { recursive: true });
    await run('npx moflo config init');
    return findCliConfigFile(root) !== null;
  } catch (e) {
    // Leave a crumb rather than a bare `catch {}` — #854 is four versions of
    // consumer-invisible breakage caused by exactly that shape in the launcher
    // upgrade flow.
    output.writeln(output.warning(`  Config File fix failed: ${errorDetail(e)}`));
    return false;
  }
}

/**
 * Fix Gate Health failures: bin/.claude-helpers gate.cjs drift AND missing
 * settings.json hook wiring. The check has three independent failure modes
 * and the prior fix only handled hook wiring — leaving bin/helper drift
 * unresolved while still claiming success (the "Auto-fixed 1 issue" lie that
 * surfaced when #920 mirrored the docs-only PR exemption into only one of
 * the two gate.cjs files).
 *
 * Sync direction is decided by which source file is "ahead" of its installed
 * counterpart in `node_modules/moflo/`:
 *   - If only source `bin/gate.cjs` differs from installed bin → mirror bin → helper.
 *   - If only source `.claude/helpers/gate.cjs` differs from installed helper → mirror helper → bin.
 *   - If both are ahead with different content (genuine ambiguity) → bail
 *     and let the caller report failure; refuse to silently pick a side.
 *   - If `node_modules/moflo/` is missing entirely (consumer never installed,
 *     unusual layout) → bail.
 */
async function fixGateHealthHooks(): Promise<boolean> {
  const cwd = process.cwd();
  let driftFixed = true; // true means "no drift to fix or drift resolved"

  const binGate = join(cwd, 'bin', 'gate.cjs');
  const helperGate = join(cwd, '.claude', 'helpers', 'gate.cjs');
  const installedBin = join(cwd, 'node_modules', 'moflo', 'bin', 'gate.cjs');
  const installedHelper = join(cwd, 'node_modules', 'moflo', '.claude', 'helpers', 'gate.cjs');

  if (existsSync(binGate) && existsSync(helperGate)) {
    try {
      const binContent = readFileSync(binGate, 'utf8');
      const helperContent = readFileSync(helperGate, 'utf8');
      if (binContent !== helperContent) {
        const installedBinContent = existsSync(installedBin) ? readFileSync(installedBin, 'utf8') : null;
        const installedHelperContent = existsSync(installedHelper) ? readFileSync(installedHelper, 'utf8') : null;
        const binAhead = installedBinContent !== null && binContent !== installedBinContent;
        const helperAhead = installedHelperContent !== null && helperContent !== installedHelperContent;

        if (binAhead && !helperAhead) {
          writeFileSync(helperGate, binContent, 'utf-8');
        } else if (helperAhead && !binAhead) {
          writeFileSync(binGate, helperContent, 'utf-8');
        } else {
          // Both ahead with different content, OR neither ahead (no install
          // to anchor on). Refuse to pick a side — surface the failure.
          driftFixed = false;
        }
      }
    } catch {
      driftFixed = false;
    }
  }

  // Hook-wiring repair (separate failure mode that this fixer also owns).
  const settingsPath = join(cwd, '.claude', 'settings.json');
  let wiringFixed = true;
  if (existsSync(settingsPath)) {
    try {
      const raw = readFileSync(settingsPath, 'utf8');
      const settings = JSON.parse(raw) as Record<string, unknown>;
      const { rewrites } = rewriteIncorrectHookWiring(settings);
      const { repaired } = repairHookWiring(settings);
      if (rewrites.length > 0 || repaired.length > 0) {
        atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2));
      }
    } catch {
      wiringFixed = false;
    }
  }

  return driftFixed && wiringFixed;
}

/**
 * Migrate `.swarm/` residue to its canonical home and remove the legacy directory.
 *
 * Three categories of artifact:
 *   1. `memory.db` (+ `.bak`)               — stale once `.moflo/moflo.db` exists; delete.
 *   2. `q-learning-model.json` / `model-router-state.json` — live RL state.
 *      Rename into `.moflo/movector/`. If the canonical target already exists
 *      (consumer ran moflo on the new defaults before the auto-fix), the
 *      canonical wins and the `.swarm/` copy is unlinked.
 *   3. `hooks.log` / `background.log`       — diagnostic logs. Relocate to
 *      `.moflo/logs/`; append into the canonical file if it already exists
 *      so we don't drop history. Best-effort — log loss is acceptable.
 *
 * Finally `rmdir .swarm/` if and only if it's empty. Anything we didn't
 * recognise is left in place rather than silently deleted.
 *
 * Cross-platform: uses `fs.rename`/`rmdir` (Node primitives), forward-slash-free
 * joins via `path.join`. Works on Windows + POSIX.
 *
 * Returns true if the directory was fully retired OR if there was nothing to
 * migrate; false if any relocation throws or `.swarm/` survives with unknown
 * contents.
 */
async function fixSwarmLegacyResidue(): Promise<boolean> {
  const root = findProjectRoot();
  const swarmDir = join(root, '.swarm');
  if (!existsSync(swarmDir)) return true;

  const canonicalDb = memoryDbPath(root);
  const moflo = mofloDir(root);
  const movectorDir = join(moflo, 'movector');
  const logsDir = join(moflo, 'logs');

  let allMigrated = true;

  // (1) memory.db + .bak — both are migration artifacts of the launcher's
  // copy-verify-rename step; if the canonical isn't yet in place neither
  // source is safe to delete. The launcher creates the `.bak` only AFTER
  // canonical exists, so this guard is conservative but correct.
  const legacyDbPaths: Array<[string, string]> = [
    ['memory.db', legacyMemoryDbPath(root)],
    ['memory.db.bak', legacyMemoryDbBakPath(root)],
  ];
  for (const [name, src] of legacyDbPaths) {
    if (!existsSync(src)) continue;
    if (!existsSync(canonicalDb)) {
      output.writeln(output.warning(
        `  Skipping ${name}: .moflo/moflo.db absent — run \`flo memory init\` first.`,
      ));
      allMigrated = false;
      continue;
    }
    try {
      unlinkSync(src);
    } catch (e) {
      output.writeln(output.warning(`  Failed to delete ${name}: ${errorDetail(e)}`));
      allMigrated = false;
    }
  }

  // (2) router state + neural state JSONs — rename into .moflo/{movector,neural,swarm,memory}/.
  //
  // q-learning-model.json + model-router-state.json: shipped at #727.
  // lora-weights.json + moe-weights.json: writer relocation in #1168
  //   (lora-adapter.ts, moe-router.ts).
  // ewc-fisher.json + sona-patterns.json: writer relocation in #1168
  //   (ewc-consolidation.ts, sona-optimizer.ts).
  // state.json + code-map-hash.txt: writer relocation in #1168
  //   (commands/swarm.ts, commands/memory.ts).
  const neuralDir = join(moflo, 'neural');
  const swarmStateDir = join(moflo, 'swarm');
  const memoryStateDir = join(moflo, 'memory');
  // patterns-hash.txt + tests-hash.txt: writers in bin/index-patterns.mjs +
  //   bin/index-tests.mjs already target `.moflo/` directly (post-#699). Any
  //   `.swarm/` copies are pre-#699 residue with no active writer (#1170).
  const stateFiles = [
    { name: 'q-learning-model.json', dest: movectorDir },
    { name: 'model-router-state.json', dest: movectorDir },
    { name: 'lora-weights.json', dest: movectorDir },
    { name: 'moe-weights.json', dest: movectorDir },
    { name: 'ewc-fisher.json', dest: neuralDir },
    { name: 'sona-patterns.json', dest: neuralDir },
    { name: 'state.json', dest: swarmStateDir },
    { name: 'code-map-hash.txt', dest: memoryStateDir },
    { name: 'patterns-hash.txt', dest: moflo },
    { name: 'tests-hash.txt', dest: moflo },
  ];
  for (const { name, dest } of stateFiles) {
    const src = join(swarmDir, name);
    if (!existsSync(src)) continue;
    const target = join(dest, name);
    try {
      mkdirSync(dest, { recursive: true });
      if (existsSync(target)) {
        // Canonical already populated by a fresh save on the new defaults.
        // Keep the canonical, drop the legacy copy.
        unlinkSync(src);
      } else {
        renameSync(src, target);
      }
    } catch (e) {
      output.writeln(output.warning(`  Failed to relocate ${name}: ${errorDetail(e)}`));
      allMigrated = false;
    }
  }

  // (3) logs — best-effort move. Append into canonical if it already exists
  // (don't drop history). Hook + background logs are bounded to kilobytes in
  // practice so the read-into-memory cost is acceptable.
  const logFiles = ['hooks.log', 'background.log'];
  for (const name of logFiles) {
    const src = join(swarmDir, name);
    if (!existsSync(src)) continue;
    const target = join(logsDir, name);
    try {
      mkdirSync(logsDir, { recursive: true });
      if (existsSync(target)) {
        appendFileSync(target, readFileSync(src));
        unlinkSync(src);
      } else {
        renameSync(src, target);
      }
    } catch (e) {
      output.writeln(output.warning(`  Failed to relocate ${name}: ${errorDetail(e)}`));
      allMigrated = false;
    }
  }

  // (4) rmdir .swarm/ if it's empty. Anything left is unrecognised — leave it
  // for the user to inspect rather than silently delete.
  try {
    const remaining = readdirSync(swarmDir);
    if (remaining.length === 0) {
      rmdirSync(swarmDir);
    } else {
      output.writeln(output.dim(
        `  .swarm/ kept (${remaining.length} unrecognised entr${remaining.length === 1 ? 'y' : 'ies'}): ${remaining.join(', ')}`,
      ));
      allMigrated = false;
    }
  } catch (e) {
    output.writeln(output.warning(`  Failed to remove .swarm/: ${errorDetail(e)}`));
    allMigrated = false;
  }

  return allMigrated;
}

/**
 * Stop any moflo daemons owned by `subRoot` before archiving its `.moflo/`.
 *
 * Pre-#1174 nested-daemon PIDs are not visible to the canonical orphan reap
 * (which uses the topmost projectRoot's CLI candidate paths). Calling
 * `findProjectDaemonPids` with the SUB-root finds them. SIGTERM first, wait a
 * brief grace, SIGKILL if still alive. On Windows, daemons holding files in
 * `.moflo/` would otherwise cause `renameSync` to fail with EBUSY; on POSIX,
 * the rename succeeds but the daemon's open FDs keep pointing at the inode.
 */
/**
 * `process.kill` failure modes worth distinguishing:
 *   - `ESRCH` — no such process (already exited). Treat as success.
 *   - `EPERM` — caller lacks permission (POSIX: daemon owned by another user;
 *     Windows: insufficient ACLs). The signal was NOT delivered. We must
 *     report this as "remaining" so the caller doesn't archive `.moflo/`
 *     thinking the daemon is gone.
 *   - other — surface as remaining + log; don't crash the fix path.
 */
function killOutcome(err: unknown): 'gone' | 'denied' | 'unknown' {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ESRCH') return 'gone';
  if (code === 'EPERM') return 'denied';
  return 'unknown';
}

async function stopNestedDaemons(subRoot: string): Promise<{ stopped: number[]; remaining: number[]; denied: number[] }> {
  let pids: number[] = [];
  try {
    pids = findProjectDaemonPids(subRoot);
  } catch { /* cmdline scan unavailable — the lock-file probe below still runs */ }

  // #1315 — the cmdline scan alone cannot see a HUSK daemon. `projectCliCandidates`
  // matches processes whose command line invokes `<subRoot>/node_modules/moflo/bin/cli.js`,
  // but a husk daemon resolved its binary from the ROOT install and only its
  // CWD was the sub-directory — so nothing matches, nothing is reaped, and the
  // archive that follows either fails EBUSY on Windows (open daemon.log fd) or
  // succeeds on POSIX only for the daemon's next tick to recreate the dir.
  // The lock file is the dependable handle: a husk always contains one.
  try {
    const holder = getDaemonLockHolder(subRoot);
    if (holder !== null && !pids.includes(holder)) pids.push(holder);
  } catch { /* no lock or unreadable — nothing more we can do */ }

  if (pids.length === 0) return { stopped: [], remaining: [], denied: [] };

  const stopped: number[] = [];
  const denied: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      stopped.push(pid);
    } catch (err) {
      const outcome = killOutcome(err);
      if (outcome === 'gone') continue;            // already exited
      if (outcome === 'denied') denied.push(pid);  // wrong-owner daemon
      else denied.push(pid);                       // unknown — treat as undelivered
    }
  }

  // Poll for exit with a 1s deadline (matches the daemon-service stop loop in
  // commands/daemon.ts). Async-by-default — busy-waiting here would pin CPU
  // during the very contention we're waiting out (see feedback memory).
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const alive = stopped.filter(pid => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    if (alive.length === 0) break;
    await new Promise<void>(resolve => setTimeout(resolve, 50));
  }

  const remaining: number[] = [];
  for (const pid of stopped) {
    let stillAlive = false;
    try { process.kill(pid, 0); stillAlive = true; } catch { /* gone */ }
    if (!stillAlive) continue;

    // Still alive — escalate.
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      if (killOutcome(err) === 'denied') {
        denied.push(pid);
        continue;
      }
      // Other errors (incl. ESRCH on race) — re-probe below.
    }
    try { process.kill(pid, 0); remaining.push(pid); } catch { /* gone */ }
  }

  return { stopped, remaining, denied };
}

/**
 * Archive nested `.moflo/` directories that fragment monorepo state (#1174).
 *
 * Each nested `.moflo/` is renamed to `.moflo-archived-<ISO>` in place. Never
 * deletes — sub-daemon vector state can be uniquely useful (subworkspace-
 * specific learnings) and silently dropping it would be the wrong default.
 * The user can manually inspect or restore archived directories.
 *
 * Daemon reap: before each rename, `findProjectDaemonPids(island)` enumerates
 * any moflo daemons whose cmdline references the sub-root, then SIGTERMs them
 * (escalates to SIGKILL after 1s). This is required for both platforms:
 *   - Windows: `renameSync` fails with EBUSY if any file is open. Without the
 *     reap, archive silently fails until the user manually stops the daemon.
 *   - POSIX: rename succeeds but the daemon's open FDs keep pointing at the
 *     inode; the daemon keeps writing to a now-archived path until it exits.
 */
/**
 * A persisted agent row is only a restart-recovery record — deleting one never
 * terminates a live agent, it just drops the bookkeeping that would rehydrate
 * it after a restart. That low blast radius is what makes a short window safe.
 *
 * Short matters: this prune only runs when the swarm check is ALREADY failing,
 * which means the store is over-full relative to what the coordinator can use.
 * An hour-long window would leave someone who hit the cap mid-session stuck for
 * an hour; five minutes still comfortably outlives the seconds-long CLI process
 * whose exit strands these rows.
 */
const STALE_AGENT_ROW_MS = 5 * 60 * 1000;

/**
 * Which agent rows are ghosts, given the current time. Pure, so the policy is
 * testable without standing up the memory tool layer.
 *
 * `updatedAt` comes back as epoch ms or an ISO string depending on the store
 * path; `Date` handles both. A missing or unparseable timestamp is KEPT — this
 * deletes, so anything it cannot reason about is left alone.
 */
export function selectStaleAgentRows(
  entries: Array<{ key: string; updatedAt?: string | number }>,
  now: number,
  windowMs: number = STALE_AGENT_ROW_MS,
): Array<{ key: string; updatedAt?: string | number }> {
  const cutoff = now - windowMs;
  return entries.filter(e => {
    const at = e.updatedAt === undefined ? NaN : new Date(e.updatedAt).getTime();
    return Number.isFinite(at) && at < cutoff;
  });
}

/**
 * #1370 — prune ghost agent rows so an install already at the cap can recover.
 *
 * `flo doctor`'s swarm probe used to persist an agent per run and never remove
 * it. Once 15 rows had accumulated, the coordinator's cap rejected the probe
 * spawn and the swarm check failed on every subsequent run. The leak itself is
 * fixed, but that does not help anyone whose store already holds the backlog:
 * their check stays red until the rows go.
 *
 * This is a `--fix` rather than something the check does on its own precisely
 * because it deletes: a hydrated row is indistinguishable from a live agent, so
 * the destructive step should be one the user asked for.
 */
async function fixStaleSwarmAgentRows(): Promise<boolean> {
  const mods = await loadToolArrays({ memoryTools: 'dist/src/cli/mcp-tools/memory-tools.js' });
  if (!mods) {
    output.writeln(output.warning('  Memory tools not built — cannot prune agent rows.'));
    return false;
  }
  const list = getTool(mods.memoryTools, 'memory_list');
  const del = getTool(mods.memoryTools, 'memory_delete');
  if (!list?.handler || !del?.handler) {
    output.writeln(output.warning('  memory_list/memory_delete unavailable — cannot prune agent rows.'));
    return false;
  }

  try {
    const listed = await list.handler({ namespace: SWARM_AGENTS_NS, limit: 500 }) as {
      entries?: Array<{ key: string; updatedAt?: string | number }>;
    };
    const entries = listed?.entries ?? [];
    const stale = selectStaleAgentRows(entries, Date.now());

    if (stale.length === 0) {
      output.writeln(output.dim(`  No stale agent rows (${entries.length} present).`));
      return true;
    }

    let removed = 0;
    for (const e of stale) {
      try {
        await del.handler({ key: e.key, namespace: SWARM_AGENTS_NS });
        removed++;
      } catch (err) {
        output.writeln(output.warning(`  Failed to delete ${e.key}: ${errorDetail(err)}`));
      }
    }
    output.writeln(`  Pruned ${removed} stale agent row(s); ${entries.length - removed} kept.`);
    return removed === stale.length;
  } catch (e) {
    output.writeln(output.warning(`  Agent-row prune failed: ${errorDetail(e)}`));
    return false;
  }
}

async function fixNestedMofloIslands(): Promise<boolean> {
  // #1315 — `resolveStateRoot`, not `findProjectRoot`. The latter returns
  // `CLAUDE_PROJECT_DIR` unconditionally, so running the healer from a
  // sub-workspace session would scan for islands starting AT a sub-workspace —
  // missing the real ones above it, and treating that directory as canonical.
  const root = resolveStateRoot();
  let islands: string[];
  try {
    const { findNestedMofloDirsForFix } = await import('./doctor-checks-config.js');
    islands = findNestedMofloDirsForFix(root);
  } catch (e) {
    output.writeln(output.warning(`  Unable to enumerate nested .moflo/: ${errorDetail(e)}`));
    return false;
  }
  if (islands.length === 0) return true;

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  let allArchived = true;

  for (const island of islands) {
    const src = join(island, '.moflo');
    const dst = join(island, `.moflo-archived-${ts}`);
    if (!existsSync(src)) continue;

    // Step 1: stop any sub-daemon. The canonical projectRoot-based orphan
    // scan can't see nested daemons; we have to enumerate from the sub-root.
    const { stopped, remaining, denied } = await stopNestedDaemons(island);
    if (stopped.length > 0) {
      output.writeln(output.dim(
        `  ${island}: stopped daemon PID${stopped.length === 1 ? '' : 's'} ${stopped.join(', ')}.`,
      ));
    }
    if (denied.length > 0) {
      output.writeln(output.warning(
        `  ${island}: permission denied stopping PID${denied.length === 1 ? '' : 's'} ${denied.join(', ')} — daemon owned by another user; stop it manually before re-running this fix.`,
      ));
      allArchived = false;
    }
    if (remaining.length > 0) {
      output.writeln(output.warning(
        `  ${island}: PID${remaining.length === 1 ? '' : 's'} ${remaining.join(', ')} survived SIGKILL — manual intervention required.`,
      ));
      allArchived = false;
    }

    try {
      renameSync(src, dst);
      output.writeln(output.success(`  Archived: ${island}/.moflo → .moflo-archived-${ts}/`));
    } catch (e) {
      output.writeln(output.warning(
        `  Failed to archive ${island}/.moflo: ${errorDetail(e)}. ` +
        `If a process still holds files open, stop it manually and re-run \`flo doctor --fix -c nested-moflo\`.`,
      ));
      allArchived = false;
    }
  }
  return allArchived;
}

/**
 * Execute the fix for a failed/warned health check.
 * Returns true if the fix succeeded (re-check should pass).
 */
export async function autoFixCheck(check: HealthCheck): Promise<boolean> {
  if (!check.fix) return false;

  // Map checks to programmatic fixes (not just shell commands)
  const fixActions: Record<string, () => Promise<boolean>> = {
    'Memory Database': async () => {
      // Canonical DB lives at `.moflo/moflo.db`; `initializeMemoryDatabase`
      // creates the parent dir itself. The pre-#1168 fix also `mkdirSync`'d
      // `.swarm/` — vestigial residue that fought the 'Swarm Residue' fix in
      // the same healer pass. Removed.
      try {
        const { initializeMemoryDatabase } = await import('../memory/memory-initializer.js');
        const result = await initializeMemoryDatabase({ force: true, verbose: false });
        return result.success;
      } catch {
        return runFixCommand('npx moflo memory init --force');
      }
    },
    'Embeddings': async () => {
      // Same fix as Memory Database — ensure the canonical DB exists, then
      // populate embeddings. Pre-#1168 wrote to `.swarm/memory.db` directly,
      // contradicting the post-#727 layout; that branch is removed.
      try {
        if (!existsSync(memoryDbPath(findProjectRoot()))) {
          const { initializeMemoryDatabase } = await import('../memory/memory-initializer.js');
          await initializeMemoryDatabase({ force: true, verbose: false });
        }
        return runFixCommand('npx moflo embeddings init --force');
      } catch {
        return runFixCommand('npx moflo memory init --force');
      }
    },
    'Config File': fixConfigFile,
    // moflo.yaml auto-create. The session-start launcher already runs
    // `ensureMofloYamlExists` (see bin/session-start-launcher.mjs § 3d-yaml-create,
    // #895) but it can miss when the launcher itself was old at upgrade time —
    // user reported moflo.yaml absent after npm-installing past 4.9.2. Mirror
    // the same canonical create here so doctor --fix (and the /healer skill
    // wrapping it) self-heal on the spot instead of waiting for the next
    // SessionStart firing.
    'moflo.yaml': async () => {
      try {
        const { ensureMofloYamlExists } = await import('../init/moflo-yaml-template.js');
        const result = ensureMofloYamlExists(process.cwd());
        return result.created || existsSync(join(process.cwd(), 'moflo.yaml'));
      } catch {
        return false;
      }
    },
    // #1150 — SIGTERM the lock-holder BEFORE unlinking the lock. The old
    // shape (`unlink lock; daemon start`) is the bug that produced orphan
    // daemon accumulation: if the lock-holder PID was still alive, the
    // unlink left it running and the respawn produced a second same-project
    // daemon. Mirrors the 'Daemon Version Skew' / 'Daemon Identity Match'
    // shape which got this right.
    //
    // Also reaps any same-project orphans whose PIDs aren't recorded in the
    // lock — those are the daemons that survived prior buggy fixes.
    'Daemon Status': async () => {
      // #1431 — same subdirectory-mismatch class as `Daemon Orphan`; this one
      // also reaps and unlinks, so it takes the same guarded root.
      const root = daemonFixRoot();
      if (root === null) return false;
      const { getDaemonLockPayload, reapSameProjectOrphans } = await import('../services/daemon-lock.js');
      const payload = getDaemonLockPayload(root);
      if (payload?.pid && payload.pid > 0) {
        try { process.kill(payload.pid, 'SIGTERM'); } catch { /* already dead */ }
      }
      // Wipe other same-project daemons that the lock doesn't account for.
      reapSameProjectOrphans(root);
      const lockFile = join(root, '.moflo', 'daemon.lock');
      const pidFile = join(root, '.moflo', 'daemon.pid');
      try {
        if (existsSync(lockFile)) unlinkSync(lockFile);
        if (existsSync(pidFile)) unlinkSync(pidFile);
      } catch { /* best effort */ }
      return runFixCommand('npx moflo daemon start');
    },
    // Epic #1054.S5 / #1059 — SIGTERM the stale daemon and let the launcher's
    // existing respawn path (mirrored as `npx moflo daemon start`) pick up the
    // installed-version code. Mirrors `recycleDaemon` in
    // bin/session-start-launcher.mjs so the auto-fix matches the launcher's
    // behavior exactly.
    'Daemon Version Skew': async () => {
      // #1431 — same subdirectory-mismatch class as `Daemon Orphan`.
      const root = daemonFixRoot();
      if (root === null) return false;
      const { getDaemonLockPayload } = await import('../services/daemon-lock.js');
      const payload = getDaemonLockPayload(root);
      if (payload?.pid && payload.pid > 0) {
        try { process.kill(payload.pid, 'SIGTERM'); } catch { /* already dead */ }
      }
      const lockFile = join(root, '.moflo', 'daemon.lock');
      try { if (existsSync(lockFile)) unlinkSync(lockFile); } catch { /* ok */ }
      return runFixCommand('npx moflo daemon start');
    },
    // #1150 — terminate same-project orphan daemons. Keep the lock-holder
    // alive if it shows up in the scan (it's the canonical daemon). If the
    // lock-holder is missing/stale, kill all candidates and let the next
    // session-start respawn a clean one. The pre-computed `pids` list is
    // threaded into `reapSameProjectOrphans` so we don't re-run the
    // OS process scan inside it.
    'Daemon Orphan': async () => {
      // #1431 — resolve the root the way `checkDaemonOrphan` does, not with
      // `process.cwd()`. The check walks up to the project root; the fix used
      // the raw cwd, so `flo doctor --fix` from a subdirectory scanned a root
      // with no daemons, fell through `pids.length <= 1`, and reported
      // "Fixed: Daemon Orphan" without reaping anything.
      const root = daemonFixRoot();
      if (root === null) return false;
      const { findProjectDaemonPids, getDaemonLockHolder, reapSameProjectOrphans } =
        await import('../services/daemon-lock.js');
      const pids = findProjectDaemonPids(root);
      if (pids.length <= 1) return true; // already healthy

      const lockHolder = getDaemonLockHolder(root);
      if (lockHolder != null && pids.includes(lockHolder)) {
        const { survived } = reapSameProjectOrphans(root, process.pid, lockHolder, pids);
        return survived.length === 0;
      }

      // No identifiable canonical daemon — kill them all, clear the lock,
      // respawn fresh.
      const { survived } = reapSameProjectOrphans(root, process.pid, undefined, pids);
      const lockFile = join(root, '.moflo', 'daemon.lock');
      try { if (existsSync(lockFile)) unlinkSync(lockFile); } catch { /* ok */ }
      if (survived.length > 0) return false;
      return runFixCommand('npx moflo daemon start');
    },
    // #1145 — daemon claims a different projectRoot than ours (or has no
    // port in its lock so we can't verify). Same recycle pattern as version
    // skew: SIGTERM the local daemon, clear the lock, respawn. Then the new
    // daemon binds the per-project deterministic port and stamps it into
    // the lock — clients can discover it without guessing.
    'Daemon Identity Match': async () => {
      // #1431 — same resolver as `checkDaemonIdentityMatch`; see the note on
      // the `Daemon Orphan` handler above. Reading the lock from a raw cwd
      // would SIGTERM nothing and unlink a path the daemon never wrote.
      const root = daemonFixRoot();
      if (root === null) return false;
      const { getDaemonLockPayload } = await import('../services/daemon-lock.js');
      const payload = getDaemonLockPayload(root);
      if (payload?.pid && payload.pid > 0) {
        try { process.kill(payload.pid, 'SIGTERM'); } catch { /* already dead */ }
      }
      const lockFile = join(root, '.moflo', 'daemon.lock');
      try { if (existsSync(lockFile)) unlinkSync(lockFile); } catch { /* ok */ }
      return runFixCommand('npx moflo daemon start');
    },
    'Embedding Coverage Truth': async () => {
      // Same as the existing Embeddings fix — rebuild the cache by re-running
      // the embeddings pipeline. Routes through `npx moflo` so the consumer
      // CLI resolution stays consistent across platforms (see
      // feedback_cross_platform_mandatory).
      return runFixCommand('npx moflo embeddings init --force');
    },
    'MCP Servers': async () => {
      // #1126: distinguish "malformed JSON" from "moflo missing from valid
      // config". The previous fix always ran `claude mcp add` — a no-op when
      // the project-local `.mcp.json` was unparseable, because the command
      // doesn't touch malformed project files.
      const projectRoot = findProjectRoot();
      const inspection = inspectMcpConfigs(projectRoot);

      if (inspection.status === 'malformed' && inspection.path) {
        try {
          // Filesystem-safe timestamp: Date.now() is a digit-only integer so
          // no `:` escape needed (per dogfooding.md § 6 cross-platform primitives).
          const backupPath = `${inspection.path}.malformed-${Date.now()}`;
          // The backup is a brand-new file at a unique timestamped path with
          // no concurrent readers — a plain writeFileSync is enough; the
          // atomic ceremony is only worth its cost when replacing a file a
          // running process might re-open mid-write.
          writeFileSync(backupPath, readFileSync(inspection.path, 'utf8'), 'utf-8');

          const { generateMCPJson } = await import('../init/mcp-generator.js');
          const { DEFAULT_INIT_OPTIONS } = await import('../init/types.js');
          const regenerated = generateMCPJson({ ...DEFAULT_INIT_OPTIONS, targetDir: projectRoot });

          // Confirm the regenerated content parses before clobbering the
          // (broken) original — refuse to repair if our own generator emits
          // unparseable JSON for any reason (defense in depth against a future
          // generator regression silently emitting bad escapes again).
          JSON.parse(regenerated);
          // Atomic swap so a concurrent reader (e.g. Claude Code re-scanning
          // .mcp.json during the fix) never sees a truncated file. The
          // Windows-AV-lock verify window inside atomicWriteFileSync (#1015)
          // gates the rename until the new bytes are readable.
          atomicWriteFileSync(inspection.path, regenerated);

          output.writeln(output.dim(`  Regenerated ${inspection.path}; backup at ${backupPath}.`));
          return true;
        } catch (e) {
          output.writeln(output.warning(`  Regeneration failed: ${errorDetail(e)}`));
          return false;
        }
      }

      // Valid config exists but moflo isn't registered — fall back to the
      // claude-cli flow. This is the original behavior for the
      // valid_no_moflo / not_found states.
      return runFixCommand('claude mcp add moflo -- npx -y moflo mcp start');
    },
    'Claude Code CLI': async () => {
      return installClaudeCode();
    },
    'Zombie Processes': async () => {
      const result = await findZombieProcesses(true);
      return result.killed > 0 || result.details.length === 0;
    },
    'Gate Health': async () => {
      return fixGateHealthHooks();
    },
    // #1301 — SDD/verify hook wiring. The generic fall-through used to run
    // `npx moflo init --fix` and report `applied: true` on its exit code alone,
    // even when the hook block was LOCKED and init injected nothing — a false
    // positive over a permanently-red check. This handler:
    //   1. refuses (returns false) when the block is locked — moflo won't
    //      rewrite it, so claiming a fix would be a lie;
    //   2. grafts ONLY the missing SDD/verify reference entries additively
    //      (`check-before-implement` lives in the reference block but NOT in
    //      repairHookWiring's REQUIRED_HOOK_WIRING, so the generic repair could
    //      never add it); and
    //   3. re-verifies from disk and returns the honest result.
    'SDD + Verify Wiring': async () => {
      const projectDir = findProjectRoot();
      const { computeSddVerifyRequirements } = await import('./doctor-checks-sdd.js');
      const before = computeSddVerifyRequirements(projectDir);

      // Uninitialised `.claude/` — the graft path below assumes settings.json +
      // gate.cjs already exist, and every `missing*` array is empty when nothing
      // is on disk. Run the check's own remediation (`npx moflo init`) instead,
      // preserving the pre-#1301 generic-fallthrough behavior this named handler
      // now intercepts.
      if (before.uninitialised) {
        return runFixCommand('npx moflo init');
      }

      if (before.missingHooks.length === 0 && before.missingGateCases.length === 0 && before.structural.length === 0) {
        return true; // nothing outstanding
      }

      if (before.locked && before.missingHooks.length > 0) {
        output.writeln(output.warning(
          '  Hook block is LOCKED (moflo.hooks.locked=true) — moflo will not wire SDD/verify hooks. ' +
          'Set the matching toggle to false in moflo.yaml, or remove the lock and re-run.',
        ));
        // If the locked hooks are the only gap, there is genuinely nothing we
        // can do — report honestly rather than a false success.
        if (before.missingGateCases.length === 0 && before.structural.length === 0) return false;
      }

      // settings.json hook wiring — additively graft the missing SDD/verify
      // reference entries (skip when locked; the block above already reported it).
      const settingsPath = join(projectDir, '.claude', 'settings.json');
      if (!before.locked && before.missingHooks.length > 0 && existsSync(settingsPath)) {
        try {
          const { computeHookBlockDrift, applyAdditiveRegeneration } = await import('../services/hook-block-hash.js');
          const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
          const report = computeHookBlockDrift((settings.hooks ?? {}) as Record<string, unknown>);
          // Scope the graft to the tokens this check owns — leave unrelated
          // drift to the Hook Block Drift check/fixer.
          const wanted = before.requiredHookTokens;
          const scoped = {
            ...report,
            missing: report.missing.filter((m) => wanted.some((t) => m.command.includes(t))),
          };
          if (scoped.missing.length > 0) {
            applyAdditiveRegeneration(settings, scoped);
            // Atomic swap — settings.json is actively re-read by Claude Code, so
            // a concurrent reader must never see a truncated file (#1015).
            atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2));
          }
        } catch (e) {
          output.writeln(output.warning(`  settings.json hook repair failed: ${errorDetail(e)}`));
          return false;
        }
      }

      // gate.cjs case drift — reuse the gate-health repair (mirrors bin/helper).
      if (before.missingGateCases.length > 0) {
        await fixGateHealthHooks();
      }

      // Truth check — re-read from disk and confirm the required wiring landed.
      const after = computeSddVerifyRequirements(projectDir);
      return after.missingHooks.length === 0
        && after.missingGateCases.length === 0
        && after.structural.length === 0;
    },
    // Refresh the consumer's CLAUDE.md MoFlo block in place using the
    // shared `applyInjectionReplacement` service. Idempotent: a re-run sees
    // `state === 'in-sync'` and the autoFix dispatcher skips this entry.
    'CLAUDE.md Injection Drift': async () => {
      const projectRoot = findProjectRoot();
      const claudeMdPath = join(projectRoot, 'CLAUDE.md');
      try {
        const { generateClaudeMd } = await import('../init/claudemd-generator.js');
        const { applyInjectionReplacement } = await import('../services/claudemd-injection.js');
        const canonical = generateClaudeMd({});
        const existing = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, 'utf-8') : null;
        const result = applyInjectionReplacement(existing, canonical);
        if (!result.changed || !result.contents) return false;
        // atomicWriteFileSync guards against a concurrent reader (Claude Code
        // re-scanning CLAUDE.md mid-fix) seeing a truncated file.
        atomicWriteFileSync(claudeMdPath, result.contents);
        return true;
      } catch (e) {
        output.writeln(output.warning(`  CLAUDE.md repair failed: ${errorDetail(e)}`));
        return false;
      }
    },
    'Embedding hygiene': async () => {
      // The session-start launcher already runs the same migration BEFORE
      // daemon/MCP boot — that's where consumer autoheal happens. Running
      // it here mid-session is unsafe because any long-lived moflo writer
      // (daemon, MCP server) holds its own sql.js in-memory snapshot from
      // before we'd repair, and on its next flush dumps the stale buffer
      // back to disk, clobbering the repair. Pre-#1046 we shelled out to
      // `npx moflo embeddings init` here and falsely reported success
      // when the writeback clobber was about to undo it.
      // `getDaemonLockHolder` validates both PID liveness AND
      // that the process is actually a moflo daemon (Windows PID
      // recycling is real — see daemon-lock.ts:isDaemonProcess).
      if (getDaemonLockHolder(process.cwd()) !== null) {
        // #1383: "restart and the launcher will fix it" was the advice given
        // while the launcher's own gate was skipping the repair, so a user
        // could restart indefinitely and never converge. Name the direct
        // command first — it is the one that always works — and keep the
        // restart as the alternative rather than the instruction.
        output.writeln(output.dim(
          '  A moflo daemon holds the DB, so the repair cannot run safely in-process here.',
        ));
        output.writeln(output.dim(
          '  Run:  flo daemon stop && npx moflo embeddings init',
        ));
        output.writeln(output.dim(
          '  Or restart Claude Code — the session-start launcher runs the same repair.',
        ));
        return false;
      }
      // No daemon — safe to run the migration in-process. In-process is
      // preferred over `runFixCommand` because the migration's TTY/stderr
      // progress UI is then visible to the user, and any thrown error
      // surfaces in the autoFixCheck try/catch instead of being swallowed
      // by a child-process exit code.
      try {
        const { runEmbeddingsMigrationIfNeeded } = await import('../services/embeddings-migration.js');
        return await runEmbeddingsMigrationIfNeeded();
      } catch (e) {
        output.writeln(output.warning(`  Embeddings migration failed: ${errorDetail(e)}`));
        return false;
      }
    },
    // Tiered recovery for `.moflo/moflo.db` corruption (REINDEX → VACUUM
    // INTO → row-level salvage). The TS service stops the daemon
    // automatically (cross-platform via `process.kill('SIGTERM')`) so the
    // atomic swap doesn't race a live writer; we restart it via the
    // existing `npx moflo daemon start` shorthand after. The MCP server,
    // started by Claude Code outside our process tree, isn't stopped here —
    // explicit user guidance covers that case at the end.
    'Memory DB Integrity': async () => {
      try {
        const { repairMemoryDbIntegrity } = await import('../services/memory-db-integrity-repair.js');
        const result = await repairMemoryDbIntegrity(process.cwd());
        if (result.repaired) {
          const tierLabel =
            result.tier === 'reindex' ? 'REINDEX (index rebuild)'
            : result.tier === 'vacuum' ? 'VACUUM INTO (fresh-file rebuild)'
            : result.tier === 'salvage' ? 'row-level salvage'
            : 'repaired';
          output.writeln(output.dim(`  Recovered via ${tierLabel}.`));
          if (result.corruptBackup) {
            output.writeln(output.dim(`  Pre-repair backup retained: ${result.corruptBackup}`));
          }
          if (result.lossStats) {
            for (const [tbl, s] of Object.entries(result.lossStats)) {
              if (s.read > 0) {
                const lost = Math.max(0, s.read - s.written);
                if (lost > 0) {
                  output.writeln(output.warning(
                    `  ${tbl}: ${s.written}/${s.read} rows preserved (lost ${lost} across ${s.errors} unreadable chunk(s))`,
                  ));
                }
              }
            }
            output.writeln(output.dim(
              '  Embeddings for lost rows will be regenerated on next index pass — run `npx moflo embeddings init` to force.',
            ));
          }
          // Restart the daemon if we stopped it. The launcher's own
          // section-4 spawn handles this on next session-start, but a
          // mid-session healer call shouldn't leave the daemon down.
          if (result.daemonStopped) {
            output.writeln(output.dim('  Restarting daemon...'));
            await runFixCommand('npx moflo daemon start');
          }
          // Cross-platform note for the MCP server (out-of-tree, can't
          // SIGTERM). On Windows the swap would have failed if MCP was
          // holding the file; on POSIX the swap succeeds but MCP keeps
          // reading the stale inode until restart. Either way: restart
          // Claude Code to fully apply.
          output.writeln(output.dim(
            '  Restart Claude Code so the MCP server re-opens the recovered DB.',
          ));
          return true;
        }
        if (result.persistent) {
          output.writeln(output.warning(
            '  Corruption survived every recovery tier. Manual options: ' +
            '`npx moflo memory rebuild-index` (destructive) or restore from a known-good backup.',
          ));
        }
        return false;
      } catch (e) {
        output.writeln(output.warning(`  Repair failed: ${errorDetail(e)}`));
        return false;
      }
    },
    // Migrate `.swarm/` residue (legacy memory.db, RL state JSONs, hook/bg logs)
    // into their canonical `.moflo/` homes and rmdir the directory once empty.
    // See `fixSwarmLegacyResidue` for the per-artifact policy.
    'Swarm Residue': async () => {
      return fixSwarmLegacyResidue();
    },
    // Archive nested `.moflo/` directories that fragment monorepo state
    // (#1174). Rename, never delete — sub-daemon vector state can be unique
    // and silently losing it would be the wrong default. The archive name
    // includes an ISO timestamp so re-runs don't collide.
    'Nested .moflo/ Islands': async () => {
      return fixNestedMofloIslands();
    },
    // #1370 — the swarm check fails once accumulated agent rows hit the
    // coordinator's cap. The leak is fixed, but an install that already has the
    // backlog stays red until the ghost rows are pruned.
    'Swarm Functional': async () => {
      return fixStaleSwarmAgentRows();
    },
    // #1300 — rewrite a malformed moflo MCP permission rule in
    // .claude/settings.json. Claude Code has no MCP wildcards, so the stale
    // `mcp__moflo__:*` (and any `mcp__moflo__…[:*]` pattern) matched no tool and
    // every moflo MCP call prompted. Drop the malformed rule(s), ensure the bare
    // `mcp__moflo` prefix (approves all tools), and preserve any valid exact-tool
    // rules the consumer added. Atomic swap so Claude Code re-reading settings
    // mid-fix never sees a truncated file.
    'MCP Tool Permissions': async () => {
      const settingsPath = join(process.cwd(), '.claude', 'settings.json');
      if (!existsSync(settingsPath)) return false;
      try {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
          permissions?: { allow?: unknown };
        };
        const perms = (settings.permissions ??= {});
        const rawAllow = Array.isArray(perms.allow) ? perms.allow : [];
        const malformed = /^mcp__moflo__.*[:*]/;
        const cleaned = rawAllow.filter(
          (r): r is string => typeof r === 'string' && !malformed.test(r),
        );
        if (!cleaned.includes('mcp__moflo')) cleaned.push('mcp__moflo');
        perms.allow = cleaned;
        atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
        output.writeln(output.dim('  Rewrote moflo MCP permission to the bare `mcp__moflo` prefix.'));
        return true;
      } catch (e) {
        output.writeln(output.warning(`  MCP permission repair failed: ${errorDetail(e)}`));
        return false;
      }
    },
    // #1537 — rewrite legacy `Read(*)`/`Edit(*)`/… allow rules to bare tool
    // names. Same function the session-start launcher runs.
    'File Tool Permissions': async () => {
      const settingsPath = join(process.cwd(), '.claude', 'settings.json');
      if (!existsSync(settingsPath)) return false;
      try {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const rewritten = normalizeLegacyFileToolRules(settings);
        if (rewritten.length === 0) return true;
        atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
        output.writeln(output.dim(`  Rewrote ${rewritten.join(', ')} to bare tool names.`));
        return true;
      } catch (e) {
        output.writeln(output.warning(`  File-tool permission repair failed: ${errorDetail(e)}`));
        return false;
      }
    },
    'Status Line': async () => {
      const settingsPath = join(process.cwd(), '.claude', 'settings.json');
      if (!existsSync(settingsPath)) return false;
      try {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        if (!settings.statusLine) {
          settings.statusLine = {
            type: 'command',
            command: 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/statusline.cjs" --compact',
          };
          writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
        }
        return true;
      } catch {
        return false;
      }
    },
  };

  const fixFn = fixActions[check.name];
  if (fixFn) {
    try {
      output.writeln(output.dim(`  Fixing: ${check.name}...`));
      const success = await fixFn();
      if (success) {
        output.writeln(output.success(`  Fixed: ${check.name}`));
      } else {
        output.writeln(output.warning(`  Fix attempted but may need manual action: ${check.fix}`));
      }
      return success;
    } catch (e) {
      output.writeln(output.warning(`  Fix failed: ${errorDetail(e)}`));
      return false;
    }
  }

  // Generic: try running the fix command directly if it looks like a shell command
  if (check.fix.startsWith('npx ') || check.fix.startsWith('npm ') || check.fix.startsWith('claude ')) {
    return runFixCommand(check.fix);
  }

  return false;
}
