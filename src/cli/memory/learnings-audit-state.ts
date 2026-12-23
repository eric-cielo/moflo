/**
 * The verdict record `flo memory audit-learnings --apply` keeps between runs
 * (#1466), at `.moflo/learnings-audit.json`.
 *
 * Carved out of the command so the session-start purge can read it without
 * importing CLI command machinery: the purge's run-summary count (#1495) skips
 * keys a human already judged, so the notice clears once the store is curated.
 *
 * It also holds how many lessons the last finished review left. The date the usage counts
 * restarted is read here too, from the migration manifest.
 *
 * Local-only — never part of the shared artifact.
 *
 * @module memory/learnings-audit-state
 */

import * as fs from 'fs';
import * as path from 'path';
import { mofloDir } from '../services/moflo-paths.js';
import { atomicWriteFileSync } from '../shared/utils/atomic-file-write.js';
import type { DecidedEntry } from './learnings-audit.js';

/** Where recorded verdicts live, under `.moflo/`. */
export const AUDIT_STATE_FILE = 'learnings-audit.json';
/** Bump when the record shape changes; an older file is discarded, not migrated. */
const AUDIT_STATE_VERSION = 1;

interface AuditState {
  version: number;
  decided: Record<string, DecidedEntry>;
  /** How many lessons were stored when someone last finished a review. */
  reviewedCount?: number;
}

function stateFilePath(projectRoot: string): string {
  return path.join(mofloDir(projectRoot), AUDIT_STATE_FILE);
}

function readState(projectRoot: string): AuditState {
  const empty: AuditState = { version: AUDIT_STATE_VERSION, decided: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(projectRoot), 'utf-8')) as AuditState;
    return parsed?.version === AUDIT_STATE_VERSION && parsed.decided ? parsed : empty;
  } catch {
    // Absent, truncated, or hand-edited into invalid JSON. Losing the record
    // costs one re-judgement; refusing to run over it costs the command.
    return empty;
  }
}

/** Read recorded verdicts. Any unreadable or stale-version file reads as empty. */
export function readAuditState(projectRoot: string): Map<string, DecidedEntry> {
  return new Map(Object.entries(readState(projectRoot).decided));
}

/**
 * How many lessons the last review left, or undefined if none is recorded.
 *
 * A count and not a date: imported lessons keep their old date, and editing one
 * gives it a new date, so dates cannot tell how many were added since.
 */
export function readReviewedCount(projectRoot: string): number | undefined {
  return readState(projectRoot).reviewedCount;
}

/** Record that a review of the whole namespace is finished. Verdicts are kept. */
export function markReviewed(projectRoot: string, lessonCount: number): void {
  writeState(projectRoot, { ...readState(projectRoot), reviewedCount: lessonCount });
}

/** The migration that restarts usage counts, in `bin/migrations/`. */
export const USAGE_RESTART_MIGRATION = 'restart-lesson-usage';

/** When usage counts started over (epoch ms), or undefined if they never did. */
export function readUsageCountedSince(projectRoot: string): number | undefined {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(mofloDir(projectRoot), 'migrations.json'), 'utf-8'));
    return Date.parse(manifest?.[USAGE_RESTART_MIGRATION]?.ranAt) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write the verdict record back.
 *
 * Read-modify-write with no lock: two `--apply` runs racing on the same project
 * would lose one run's verdicts. Not worth a lock — this is a hand-invoked
 * curation command, the loss costs one re-judgement, and `atomicWriteFileSync`
 * already rules out a torn file (its temp name is pid- and random-suffixed, so
 * concurrent writers cannot clobber each other's staging file either).
 */
export function writeAuditState(projectRoot: string, decided: ReadonlyMap<string, DecidedEntry>): void {
  writeState(projectRoot, { ...readState(projectRoot), decided: Object.fromEntries(decided) });
}

function writeState(projectRoot: string, state: AuditState): void {
  const file = stateFilePath(projectRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}
