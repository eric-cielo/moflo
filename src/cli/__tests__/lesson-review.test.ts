/**
 * Keeping the lessons useful: the one-time restart of their usage counts, and the
 * healer check that suggests a review. Both run against a real database.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkLessonReview, LESSONS_BEFORE_REVIEW } from '../commands/doctor-checks-memory.js';
import { openDaemonDatabase } from '../memory/daemon-backend.js';
import { MEMORY_SCHEMA_V3 } from '../memory/schema.js';
import {
  markReviewed,
  readAuditState,
  readReviewedCount,
  readUsageCountedSince,
  writeAuditState,
} from '../memory/learnings-audit-state.js';

const RUNNER = join(process.cwd(), 'bin', 'run-migrations.mjs');
let root: string;
let dbPath: string;

function withDb<T>(use: (db: ReturnType<typeof openDaemonDatabase>) => T): T {
  const db = openDaemonDatabase(dbPath);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function addLessons(count: number, createdAt: number, { status = 'active', namespace = 'learnings', used = 0 } = {}): void {
  withDb((db) => {
    db.run(MEMORY_SCHEMA_V3);
    for (let i = 0; i < count; i++) {
      const id = `${namespace}-${status}-${createdAt}-${i}`;
      db.run(
        `INSERT INTO memory_entries (id, key, namespace, content, created_at, updated_at, access_count, status) VALUES (?, ?, ?, 'text', ?, ?, ?, ?)`,
        [id, id, namespace, createdAt, createdAt, used, status],
      );
    }
  });
}

const usage = (): unknown[] =>
  withDb((db) => db.exec(`SELECT namespace, SUM(access_count) AS used, COUNT(*) AS n FROM memory_entries GROUP BY namespace ORDER BY namespace`)[0]!.values);

const migrate = (): string =>
  execFileSync(process.execPath, [RUNNER], { cwd: root, encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'moflo-lesson-review-'));
  mkdirSync(join(root, '.moflo'), { recursive: true });
  dbPath = join(root, '.moflo', 'moflo.db');
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

describe('usage counts restart once', () => {
  it('clears the counts of lessons only, keeps every lesson, and records the date the audit reads', () => {
    addLessons(3, 1000, { used: 7 });
    addLessons(2, 1000, { namespace: 'patterns', used: 5 });
    const before = Date.now();

    expect(migrate()).toContain('restart-lesson-usage: done');
    expect(usage()).toEqual([['learnings', 0, 3], ['patterns', 10, 2]]);
    expect(readUsageCountedSince(root)).toBeGreaterThanOrEqual(before);
  });

  it('never clears them again', () => {
    addLessons(1, 1000, { used: 7 });
    migrate();
    withDb((db) => db.run('UPDATE memory_entries SET access_count = 2'));
    migrate();
    expect(usage()).toEqual([['learnings', 2, 1]]);
  });

  it('copes with a project that has no database, or an empty one', async () => {
    const { run } = await import('../../../bin/migrations/restart-lesson-usage.mjs');
    expect(await run(root)).toEqual({ restarted: 0 });
    expect(existsSync(dbPath)).toBe(false);

    withDb((db) => db.run('CREATE TABLE other (id TEXT)'));
    expect(await run(root)).toEqual({ restarted: 0 });
  });

  it('reads as never restarted when the record is missing or damaged', () => {
    expect(readUsageCountedSince(root)).toBeUndefined();
    writeFileSync(join(root, '.moflo', 'migrations.json'), '{ broken');
    expect(readUsageCountedSince(root)).toBeUndefined();
  });
});

describe('the healer suggests a review', () => {
  it('stays quiet without a database and below the limit', async () => {
    expect((await checkLessonReview(root)).status).toBe('pass');
    expect(existsSync(dbPath)).toBe(false);

    addLessons(LESSONS_BEFORE_REVIEW - 1, 1000);
    addLessons(50, 1000, { status: 'archived' });
    addLessons(50, 1000, { namespace: 'guidance' });
    expect((await checkLessonReview(root)).status).toBe('pass');
  });

  it('warns at the limit, and goes quiet after a review until as many lessons are added', async () => {
    addLessons(LESSONS_BEFORE_REVIEW, 1000);
    const warned = await checkLessonReview(root);
    expect(warned.status).toBe('warn');
    expect(warned.fix).toContain('/optimize-learnings');

    markReviewed(root, LESSONS_BEFORE_REVIEW);
    expect((await checkLessonReview(root)).status).toBe('pass');

    addLessons(LESSONS_BEFORE_REVIEW - 1, 3000);
    expect((await checkLessonReview(root)).status).toBe('pass');
    addLessons(1, 4000);
    expect((await checkLessonReview(root)).status).toBe('warn');
  });

  it('counts imported lessons with an old date, and not edits that change the date', async () => {
    addLessons(LESSONS_BEFORE_REVIEW, 5000);
    markReviewed(root, LESSONS_BEFORE_REVIEW);
    withDb((db) => db.run('UPDATE memory_entries SET created_at = ?', [Date.now() + 60_000]));
    expect((await checkLessonReview(root)).status).toBe('pass');

    addLessons(LESSONS_BEFORE_REVIEW, 1000);
    expect((await checkLessonReview(root)).status).toBe('warn');
  });

  it('keeps the review and the verdicts when either is written', () => {
    const verdicts = new Map([['k', { verdict: 'KEEP' as const, hash: 'h', at: 1 }]]);
    markReviewed(root, 20);
    writeAuditState(root, verdicts);
    expect(readReviewedCount(root)).toBe(20);
    markReviewed(root, 30);
    expect(readAuditState(root)).toEqual(verdicts);
    expect(JSON.parse(readFileSync(join(root, '.moflo', 'learnings-audit.json'), 'utf-8')).version).toBe(1);
  });
});
