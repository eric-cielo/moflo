/**
 * Migration: restart the usage counts of saved lessons, once.
 *
 * Searches used to count every lesson they fetched, including the ones they left
 * out of the results, so nearly every lesson reads as used and the audit's
 * "unused" check could not find any. Only the counts change, never a lesson.
 *
 * `flo memory audit-learnings` reads the date this ran from the migration
 * manifest and waits its full age limit from there before calling one unused.
 *
 * @module bin/migrations/restart-lesson-usage
 */

import { existsSync } from 'fs';
import { memoryDbPath } from '../lib/moflo-paths.mjs';
import { openBackend } from '../lib/get-backend.mjs';

export const name = 'restart-lesson-usage';

/**
 * @param {string} projectRoot
 * @returns {Promise<{restarted:number}>}
 */
export async function run(projectRoot) {
  if (!existsSync(memoryDbPath(projectRoot))) return { restarted: 0 };

  const db = await openBackend(projectRoot, { create: false });
  try {
    const table = db.prepare(`SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries'`);
    table.step();
    const exists = Number(table.getAsObject().cnt ?? 0) > 0;
    table.free();
    if (!exists) return { restarted: 0 };

    db.run(`UPDATE memory_entries SET access_count = 0 WHERE namespace = 'learnings' AND access_count > 0`);
    const restarted = db.getRowsModified?.() ?? 0;
    if (restarted > 0) db.save();
    return { restarted };
  } finally {
    db.close();
  }
}
