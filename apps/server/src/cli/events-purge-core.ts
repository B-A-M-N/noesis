/**
 * Event-purge core (audit F-10, option 3): shared logic for the operator CLI.
 * Kept dependency-free (only better-sqlite3 types) so integration tests
 * exercise exactly what the CLI runs.
 */

export const TERMINAL_RUN_STATES = "('completed','partial','failed','cancelled')" as const;

/**
 * Count event rows belonging to terminal runs whose `finished_at` precedes
 * the ISO cutoff. Events of non-terminal runs are never candidates — live
 * SSE replay depends on them.
 */
export function countEventsOfTerminalRunsFinishedBefore(db: import("better-sqlite3").Database, cutoffIso: string): number {
  return (
    db.prepare(
      `SELECT COUNT(*) n FROM events e
       JOIN runs r ON r.id = e.run_id
       WHERE r.state IN ${TERMINAL_RUN_STATES}
         AND r.finished_at IS NOT NULL
         AND r.finished_at < ?`,
    ).get(cutoffIso) as { n: number }
  ).n;
}

/**
 * Delete all event rows of terminal runs finished before the cutoff, in one
 * transaction. Returns the number of rows deleted. Run rows themselves are
 * never touched — only the archival event stream.
 */
export function purgeOldTerminalEvents(db: import("better-sqlite3").Database, cutoffIso: string): number {
  const info = db
    .prepare(
      `DELETE FROM events WHERE run_id IN (
         SELECT id FROM runs
         WHERE state IN ${TERMINAL_RUN_STATES}
           AND finished_at IS NOT NULL AND finished_at < ?
       )`,
    )
    .run(cutoffIso);
  return info.changes;
}
