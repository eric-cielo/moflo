/**
 * `flo memory curate`: apply a plan of merges, rewrites and removals to the lessons,
 * but only if searches still find them (#1574).
 *
 * The plan is tried on a copy first. The same searches run before and after, and the
 * live store is written only with `--apply` and only when no fewer find their lesson.
 *
 * @module commands/memory-curate
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';
import { errorDetail } from '../shared/utils/error-detail.js';
import { openDaemonDatabase } from '../memory/daemon-backend.js';
import { deleteEntry, storeEntries, storeEntry } from '../memory/entries-write.js';
import { searchEntries } from '../memory/entries-read.js';
import { bridgeSearchEntries } from '../memory/bridge-entries.js';
import { execRows, shutdownBridge } from '../memory/bridge-core.js';
import { LEARNINGS_NAMESPACE } from '../memory/learnings-audit.js';
import {
  SHOWN, TOP, acceptedKeys, found, isLost, isWorse, parsePlan, planOperations, unmeasuredMerges,
  type CurationPlan, type Lesson, type Measurement, type Operations,
} from '../memory/curation-plan.js';
import { archiveDurableRow } from '../services/durable-store-io.js';
import { findProjectRoot } from '../services/project-root.js';
import { memoryDbPath, mofloDir } from '../services/moflo-paths.js';
import { parseTags } from '../services/team-artifact-sync.js';
import { backupSnapshot } from '../services/snapshot-restore.js';

const RETRY_WAIT_MS = 250;
const RETRIES = 40;

function readLessons(dbPath: string): Map<string, Lesson> {
  const db = openDaemonDatabase(dbPath);
  try {
    const rows = execRows(db, 'SELECT key, content, tags, metadata, status FROM memory_entries WHERE namespace = ?', [LEARNINGS_NAMESPACE]);
    return new Map(rows.map((r) => {
      const key = String(r.key);
      return [key, { key, content: String(r.content ?? ''), tags: parseTags(r.tags == null ? null : String(r.tags)) ?? [], metadata: r.metadata == null ? null : String(r.metadata), active: r.status === 'active' }];
    }));
  } finally {
    db.close();
  }
}

async function measure(plan: CurationPlan, dbPath: string): Promise<Measurement> {
  const search = (query: string) => searchEntries({
    query, namespace: LEARNINGS_NAMESPACE, limit: SHOWN, threshold: 0, dbPath, phraseBudgetMs: Infinity,
  });
  const places: number[] = [];
  const times: number[] = [];
  for (const { query, expect } of plan.queries) {
    const accepted = acceptedKeys(plan, expect);
    const result = await search(query);
    // Timed the second time, with the model loaded and the question embedded, so what
    // is compared is the search itself.
    const startedAt = performance.now();
    await search(query);
    times.push(performance.now() - startedAt);
    if (!result.success) throw new Error(`the search "${query}" failed: ${result.error ?? 'unknown error'}`);
    places.push(result.results.findIndex((hit) => accepted.has(hit.key)) + 1);
  }
  times.sort((a, b) => a - b);
  return { places, medianMs: times[Math.floor(times.length / 2)] };
}

async function applyToCopy({ stores, deletes }: Operations, dbPath: string): Promise<void> {
  // One batch: single writes are limited to 50 a second.
  const results = await storeEntries(stores.map((s) => ({ ...s, namespace: LEARNINGS_NAMESPACE, upsert: true })), dbPath);
  const failed = results.find((r) => !r.success);
  if (failed) throw new Error(`could not write to the copy: ${failed.error}`);
  await shutdownBridge();
  const db = openDaemonDatabase(dbPath);
  try {
    for (const key of deletes) archiveDurableRow(db, LEARNINGS_NAMESPACE, key, Date.now());
  } finally {
    db.close();
  }
}

async function patiently(what: string, write: () => Promise<{ success: boolean; error?: string }>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const result = await write();
    if (result.success) return;
    if (attempt === RETRIES || !/rate limit/i.test(result.error ?? '')) throw new Error(`${what}: ${result.error ?? 'unknown error'}`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS));
  }
}

/** Writes come first, so an interruption leaves a lesson twice rather than not at all. */
async function applyLive({ stores, deletes }: Operations): Promise<void> {
  for (const s of stores) await patiently(`storing "${s.key}"`, () => storeEntry({ ...s, namespace: LEARNINGS_NAMESPACE, upsert: true }));
  for (const key of deletes) await patiently(`deleting "${key}"`, () => deleteEntry({ key, namespace: LEARNINGS_NAMESPACE }));
  // Embed the new phrases now, so the first searches are as good as the measured ones.
  await shutdownBridge();
  await bridgeSearchEntries({ query: LEARNINGS_NAMESPACE, namespace: LEARNINGS_NAMESPACE, limit: 1, shown: 0, phraseBudgetMs: Infinity });
}

function report(plan: CurationPlan, before: Measurement, after: Measurement | null): void {
  const total = plan.queries.length;
  const column = (m: Measurement | null, value: (m: Measurement) => string) => (m ? value(m) : '');
  output.printTable({
    columns: [
      { key: 'what', header: 'Searches that find their lesson', width: 33 },
      { key: 'before', header: after ? 'Before' : 'Now', width: 10 },
      ...(after ? [{ key: 'after', header: 'After', width: 10 }] : []),
    ],
    data: [
      { what: `In the first ${TOP}`, before: `${found(before, TOP)}/${total}`, after: column(after, (m) => `${found(m, TOP)}/${total}`) },
      { what: `In the first ${SHOWN}`, before: `${found(before, SHOWN)}/${total}`, after: column(after, (m) => `${found(m, SHOWN)}/${total}`) },
      { what: 'Median search, question embedded', before: `${before.medianMs.toFixed(1)} ms`, after: column(after, (m) => `${m.medianMs.toFixed(1)} ms`) },
    ],
  });
  const place = (p: number) => (p === 0 ? 'not found' : `#${p}`);
  plan.queries.forEach(({ query }, i) => {
    const was = before.places[i];
    const now = after ? after.places[i] : was;
    const lost = after ? isLost(was, now) : was === 0;
    if (lost) output.writeln(`  ${after ? `${place(was)} → ${place(now)}` : place(was)}  ${query}`);
  });
}

export const curateCommand: Command = {
  name: 'curate',
  description: 'Merge, rewrite and retire learnings from a plan file, only if searches still find them (dry by default)',
  options: [
    { name: 'plan', description: 'JSON file: {"queries": [{"query", "expect": [keys]}], "merge": [{"into", "from": [keys], "value"}], "rewrite": [{"key", "value"}], "retire": [keys]}', type: 'string' },
    { name: 'apply', description: 'Write to the live store when no fewer searches find their lesson', type: 'boolean' },
  ],
  examples: [
    { command: 'flo memory curate --plan plan.json', description: 'Try the plan on a copy and compare searches before and after' },
    { command: 'flo memory curate --plan plan.json --apply', description: 'The same, then apply it if nothing got worse' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const planPath = ctx.flags.plan as string | undefined;
    if (!planPath) {
      output.printError('Specify a plan: --plan <file.json>.');
      return { success: false, exitCode: 1 };
    }
    const projectRoot = findProjectRoot();
    let scratch: string | null = null;
    try {
      const plan = parsePlan(fs.readFileSync(path.resolve(planPath), 'utf-8'));
      const lessons = readLessons(memoryDbPath(projectRoot));
      const operations = planOperations(plan, lessons);
      const changes = operations.stores.length + operations.deletes.length > 0;

      // Inside the project: the store silently swaps any path outside it for the live one.
      scratch = fs.mkdtempSync(path.join(mofloDir(projectRoot), 'curate-'));
      const copy = path.join(scratch, 'copy.db');
      backupSnapshot({ projectRoot, toPath: copy });
      await shutdownBridge();
      const before = await measure(plan, copy);
      let after: Measurement | null = null;
      if (changes) {
        await applyToCopy(operations, copy);
        after = await measure(plan, copy);
      }
      await shutdownBridge();

      report(plan, before, after);
      const unmeasured = unmeasuredMerges(plan);
      if (unmeasured.length > 0) output.printWarning(`No search asks about ${unmeasured.length} of the merges, so they are not measured: ${unmeasured.join(', ')}`);
      const data = { before, after, stores: operations.stores.length, deletes: operations.deletes.length };
      if (!after) return { success: true, data };
      if (isWorse(before, after)) {
        output.printError('Fewer searches find their lesson after this plan. Nothing was changed. Add triggers in the words of the lost searches, or merge less.');
        return { success: false, exitCode: 1, data };
      }
      if (!ctx.flags.apply) {
        output.printInfo(`Nothing was changed. --apply writes ${data.stores} and deletes ${data.deletes} lessons.`);
        return { success: true, data };
      }
      const backup = path.join(mofloDir(projectRoot), 'backups', `pre-curate-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
      backupSnapshot({ projectRoot, toPath: backup });
      output.printInfo(`Undo with: flo memory restore --from "${backup}" --force`);
      const now = readLessons(memoryDbPath(projectRoot));
      const touched = [
        ...(plan.merge ?? []).flatMap((m) => [m.into, ...m.from]), ...(plan.rewrite ?? []).map((r) => r.key), ...(plan.retire ?? []),
      ];
      if (touched.some((key) => JSON.stringify(now.get(key)) !== JSON.stringify(lessons.get(key)))) {
        throw new Error('another session changed these lessons meanwhile. Nothing was changed; run it again');
      }
      await applyLive(operations);
      output.printSuccess(`Wrote ${data.stores} and deleted ${data.deletes} lessons.`);
      return { success: true, data: { ...data, backup } };
    } catch (error) {
      output.printError(`memory curate failed: ${errorDetail(error)}`);
      return { success: false, exitCode: 1 };
    } finally {
      await shutdownBridge();
      if (scratch) {
        // Windows may still hold the file for a moment.
        try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left in .moflo, which is not tracked */ }
      }
    }
  },
};
