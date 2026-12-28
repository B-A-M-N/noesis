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

/** Parse human duration like "90d", "12h", "30m", or bare days ("90"). */
export function parseDuration(raw: string): number | null {
  const m = /^(\d+)(d|h|m)?$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? "d").toLowerCase();
  const ms = unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000;
  return n * ms;
}

/**
 * Delete all event rows of terminal runs finished before the cutoff, inside
 * the caller's transaction (the CLI wraps this in db.transaction). Returns
 * the number of rows deleted. Run rows themselves are never touched — only
 * the archival event stream.
 */
export function purgeOldTerminalEvents(db: import("better-sqlite3").Database, cutoffIso: string): number {
  const run = db.transaction(() =>
    db
      .prepare(
        `DELETE FROM events WHERE run_id IN (
           SELECT id FROM runs
           WHERE state IN ${TERMINAL_RUN_STATES}
             AND finished_at IS NOT NULL AND finished_at < ?
         )`,
      )
      .run(cutoffIso),
  );
  return run().changes;
}
