/**
 * Automations scheduler (P1 product gap): user-configurable recurring runs
 * over the durable run engine.
 *
 * Architecture:
 * - `scheduled_jobs` holds definitions; `scheduled_job_runs` holds one row
 *   per occurrence keyed by UNIQUE(schedule_id, scheduled_for). Claiming an
 *   occurrence IS inserting that row inside a transaction — two competing
 *   workers can never both run one occurrence, across processes or after a
 *   crash.
 * - Missed-run policy: catch-up is bounded (`maxCatchUp` occurrences per
 *   tick); anything older is marked `missed` so history is honest.
 * - Overlap policy: `skip` (default) refuses a new occurrence while the
 *   previous one's run is still active; `allow` queues regardless.
 * - Execution: an occurrence claim enqueues a normal Noesis run (the
 *   schedule's frozen input + budget) on the existing worker; the durable
 *   engine owns leases, recovery, and cancellation. No shell execution.
 */
import { nextOccurrence, occurrencesBetween, validateSchedule, parseCron } from "./cron.js";
import { newId } from "@noesis/sources/util";

export interface ScheduledJobRow {
  id: string;
  user_id: string;
  name: string;
  enabled: number;
  cron: string;
  timezone: string;
  start_at: string | null;
  expire_at: string | null;
  overlap_policy: string;
  max_duration_ms: number | null;
  chat_id: string | null;
  frozen_input_json: string;
  max_model_calls: number | null;
  max_cost_amount: number | null;
  max_cost_currency: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduledJobRunRow {
  id: string;
  schedule_id: string;
  scheduled_for: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  state: string;
  run_id: string | null;
  error: string | null;
  created_at: string;
}

export interface AutomationsStore {
  db: import("better-sqlite3").Database;
}

const MAX_CATCH_UP = 4;

/** Create a schedule; validates cron + timezone and computes the first
 * occurrence. Returns the row or an explicit error — bad input never
 * half-registers. */
export function createSchedule(
  store: AutomationsStore,
  input: {
    userId: string;
    name: string;
    cron: string;
    timezone: string;
    startAt?: string | null;
    expireAt?: string | null;
    overlapPolicy?: "skip" | "allow";
    maxDurationMs?: number | null;
    chatId?: string | null;
    frozenInput: Record<string, unknown>;
    maxModelCalls?: number | null;
    maxCostAmount?: number | null;
    maxCostCurrency?: string | null;
  },
): { ok: true; job: ScheduledJobRow } | { ok: false; error: string } {
  const check = validateSchedule(input.cron, input.timezone);
  if (!check.ok) return { ok: false, error: check.error };
  // The first occurrence must respect startAt: an occurrence before the
  // schedule's own start is not eligible (the next-run preview and the
  // claim window must agree).
  const firstAfter = input.startAt ? new Date(input.startAt) : new Date();
  const first = nextOccurrence(input.cron, input.timezone, firstAfter);
  if (!first) return { ok: false, error: `Cron expression never fires after startAt: "${input.cron}"` };
  if (input.overlapPolicy !== undefined && input.overlapPolicy !== "skip" && input.overlapPolicy !== "allow") {
    return { ok: false, error: `overlapPolicy must be "skip" or "allow"` };
  }
  const now = new Date();
  const id = newId("sched");
  store.db
    .prepare(
      `INSERT INTO scheduled_jobs (id, user_id, name, enabled, cron, timezone, start_at, expire_at, overlap_policy, max_duration_ms, chat_id, frozen_input_json, max_model_calls, max_cost_amount, max_cost_currency, next_run_at, last_run_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      id,
      input.userId,
      input.name,
      input.cron,
      input.timezone,
      input.startAt ?? null,
      input.expireAt ?? null,
      input.overlapPolicy ?? "skip",
      input.maxDurationMs ?? null,
      input.chatId ?? null,
      JSON.stringify(input.frozenInput),
      input.maxModelCalls ?? null,
      input.maxCostAmount ?? null,
      input.maxCostCurrency ?? null,
      first.toISOString(),
      now.toISOString(),
      now.toISOString(),
    );
  return { ok: true, job: getSchedule(store, id)! };
}

export function getSchedule(store: AutomationsStore, id: string): ScheduledJobRow | undefined {
  return store.db.prepare("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as ScheduledJobRow | undefined;
}

export function listJobsFor(store: AutomationsStore, userId: string): ScheduledJobRow[] {
  return store.db
    .prepare("SELECT * FROM scheduled_jobs WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as ScheduledJobRow[];
}

export function listAllJobs(store: AutomationsStore): ScheduledJobRow[] {
  return store.db.prepare("SELECT * FROM scheduled_jobs ORDER BY created_at DESC").all() as ScheduledJobRow[];
}

/** Update mutable fields; recomputes next_run_at when cron/timezone/start
 * changed. Undefined fields are untouched. */
export function updateSchedule(
  store: AutomationsStore,
  id: string,
  userId: string,
  patch: {
    name?: string;
    cron?: string;
    timezone?: string;
    startAt?: string | null;
    expireAt?: string | null;
    enabled?: boolean;
    overlapPolicy?: "skip" | "allow";
    maxDurationMs?: number | null;
    maxModelCalls?: number | null;
    maxCostAmount?: number | null;
    maxCostCurrency?: string | null;
    frozenInput?: Record<string, unknown>;
  },
): { ok: true } | { ok: false; error: string } {
  const existing = getSchedule(store, id);
  if (!existing || existing.user_id !== userId) return { ok: false, error: "Schedule not found" };
  const cron = patch.cron ?? existing.cron;
  const timezone = patch.timezone ?? existing.timezone;
  if (patch.cron !== undefined || patch.timezone !== undefined) {
    const check = validateSchedule(cron, timezone);
    if (!check.ok) return { ok: false, error: check.error };
  }
  // Validate the EFFECTIVE window (merged values), not just supplied fields:
  // startAt=2026-01-01 on an existing expireAt=2025-01-01 silently created
  // an inverted window.
  const effStart = patch.startAt !== undefined ? patch.startAt : existing.start_at;
  const effExpire = patch.expireAt !== undefined ? patch.expireAt : existing.expire_at;
  if (effStart != null && effExpire != null && new Date(effStart).getTime() >= new Date(effExpire).getTime()) {
    return { ok: false, error: "startAt must be earlier than expireAt" };
  }
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  if (patch.name !== undefined) { sets.push("name = ?"); values.push(patch.name); }
  if (patch.cron !== undefined) { sets.push("cron = ?"); values.push(patch.cron); }
  if (patch.timezone !== undefined) { sets.push("timezone = ?"); values.push(patch.timezone); }
  if (patch.startAt !== undefined) { sets.push("start_at = ?"); values.push(patch.startAt); }
  if (patch.expireAt !== undefined) { sets.push("expire_at = ?"); values.push(patch.expireAt); }
  const reEnabling = patch.enabled === true && existing.enabled !== 1;
  if (patch.enabled !== undefined) { sets.push("enabled = ?"); values.push(patch.enabled ? 1 : 0); }
  if (patch.overlapPolicy !== undefined) { sets.push("overlap_policy = ?"); values.push(patch.overlapPolicy); }
  if (patch.maxDurationMs !== undefined) { sets.push("max_duration_ms = ?"); values.push(patch.maxDurationMs); }
  if (patch.maxModelCalls !== undefined) { sets.push("max_model_calls = ?"); values.push(patch.maxModelCalls); }
  if (patch.maxCostAmount !== undefined) { sets.push("max_cost_amount = ?"); values.push(patch.maxCostAmount); }
  if (patch.maxCostCurrency !== undefined) { sets.push("max_cost_currency = ?"); values.push(patch.maxCostCurrency); }
  if (patch.frozenInput !== undefined) { sets.push("frozen_input_json = ?"); values.push(JSON.stringify(patch.frozenInput)); }
  // Recompute the pointer whenever the recurrence OR the eligibility window
  // moves. Re-enabling after a long pause MUST recompute: the stored
  // next_run_at is long past, and keeping it would burst-catch-up up to
  // MAX_CATCH_UP runs immediately. Resuming means "start firing from the
  // next occurrence", not "replay the pause".
  if (patch.cron !== undefined || patch.timezone !== undefined || patch.startAt !== undefined || reEnabling) {
    const notBefore = reEnabling && patch.startAt === undefined ? new Date() : patch.startAt ? new Date(patch.startAt) : new Date();
    const next = nextOccurrence(cron, timezone, notBefore);
    if (next) { sets.push("next_run_at = ?"); values.push(next.toISOString()); }
  }
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  values.push(id);
  store.db.prepare(`UPDATE scheduled_jobs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  return { ok: true };
}

export function deleteSchedule(store: AutomationsStore, id: string, userId: string): boolean {
  const existing = getSchedule(store, id);
  if (!existing || existing.user_id !== userId) return false;
  const tx = store.db.transaction(() => {
    store.db.prepare("DELETE FROM scheduled_job_runs WHERE schedule_id = ?").run(id);
    store.db.prepare("DELETE FROM scheduled_jobs WHERE id = ?").run(id);
  });
  tx();
  return true;
}

export function listRunHistory(store: AutomationsStore, scheduleId: string, limit = 50): ScheduledJobRunRow[] {
  return store.db
    .prepare("SELECT * FROM scheduled_job_runs WHERE schedule_id = ? ORDER BY scheduled_for DESC LIMIT ?")
    .all(scheduleId, limit) as ScheduledJobRunRow[];
}

/** History rows enriched with the produced run's chat id, so the UI can
 * link straight to the conversation an occurrence created. */
export function listRunHistoryWithChats(store: AutomationsStore, scheduleId: string, limit = 50): Array<ScheduledJobRunRow & { chat_id: string | null }> {
  return store.db
    .prepare(
      `SELECT sjr.*, r.chat_id AS chat_id FROM scheduled_job_runs sjr
       LEFT JOIN runs r ON r.id = sjr.run_id
       WHERE sjr.schedule_id = ? ORDER BY sjr.scheduled_for DESC LIMIT ?`,
    )
    .all(scheduleId, limit) as Array<ScheduledJobRunRow & { chat_id: string | null }>;
}

/**
 * The scheduler tick: find due jobs, claim occurrences atomically, mark
 * misses, and return the claims for the caller to enqueue as runs. One tick
 * is transactional per job — a claim is the INSERT of the occurrence row,
 * so concurrent ticks (or a second worker process) cannot double-run.
 */
export function tickScheduler(store: AutomationsStore, now: Date): Array<{ job: ScheduledJobRow; occurrence: Date }> {
  const claims: Array<{ job: ScheduledJobRow; occurrence: Date }> = [];
  const jobs = store.db.prepare("SELECT * FROM scheduled_jobs WHERE enabled = 1").all() as ScheduledJobRow[];
  for (const job of jobs) {
    // Start/expire window: an expired job disables itself; a not-yet-started
    // job is skipped (its next_run_at is refreshed past its start).
    if (job.expire_at && new Date(job.expire_at) <= now) {
      store.db.prepare("UPDATE scheduled_jobs SET enabled = 0, updated_at = ? WHERE id = ?").run(now.toISOString(), job.id);
      continue;
    }
    // The claim window: next_run_at is the SOLE pointer. It is set at
    // creation (respecting startAt) and advanced only when an occurrence
    // is claimed or skipped — an idle tick never writes. last_run_at is
    // bookkeeping of the last CLAIM, never a window boundary.
    const windowStart = job.next_run_at
      ? new Date(job.next_run_at)
      : job.start_at
        ? new Date(job.start_at)
        : now;
    if (windowStart > now) continue;

    // Due occurrences: inclusive of windowStart (that IS the due one) —
    // exclusive lower bound 1ms earlier.
    // Per-job transaction: claim + missed summary + pointer advance commit
    // or roll back TOGETHER. Previously the missed summary INSERT threw on
    // its UNIQUE key AFTER claims had been inserted — escaping the loop,
    // leaving next_run_at stuck at an overdue instant, and crashing every
    // 500 ms poll forever while starving every later schedule.
    const claimed: Array<Date> = [];
    let missed = 0;
    try {
      store.db.transaction(() => {
        const scan = occurrencesBetween(job.cron, job.timezone, new Date(windowStart.getTime() - 1), now);
        const due = scan.occurrences.filter((d) => d.getTime() <= now.getTime());
        const past = due.slice(0, MAX_CATCH_UP);
        for (const occurrence of past) {
          if (claimOccurrence(store, job, occurrence, now)) claimed.push(occurrence);
        }
        // A truncated enumeration reports a LOWER BOUND, not an exact count:
        // the summary text must say so, or a reader would mistake 60 for the
        // whole overdue window when 96+ were actually skipped.
        missed = due.length - past.length;
        if (missed > 0) {
          // Overflow summary is IDEMPOTENT (OR IGNORE): a re-tick with the
          // same overdue window must not throw on the summary row's UNIQUE
          // key. scheduled_for is the last due occurrence — a distinct key
          // from any claimed boundary.
          const summary = scan.truncated
            ? "catch-up bound: at least " + missed + " occurrence(s) skipped (enumeration truncated)"
            : "catch-up bound: " + missed + " occurrence(s) skipped";
          store.db
            .prepare("INSERT OR IGNORE INTO scheduled_job_runs (id, schedule_id, scheduled_for, state, error, created_at) VALUES (?, ?, ?, 'missed', ?, ?)")
            .run(newId("sjr"), job.id, due[due.length - 1]!.toISOString(), summary, now.toISOString());
        }
        if (past.length > 0 || missed > 0) {
          // Advance past the ENTIRE evaluated window — not the last claim.
          // lastClaimed stopped at MAX_CATCH_UP while older occurrences were
          // still due, wedging next_run_at in the past forever. next_run_at
          // is also CLAMPED to strictly after now so a second tick with the
          // same `now` finds nothing due.
          const next = nextOccurrence(job.cron, job.timezone, now);
          const nextIso = next && next.getTime() > now.getTime() ? next.toISOString() : new Date(now.getTime() + 60_000).toISOString();
          // last_run_at: the last ACTUAL claim, or existing bookkeeping —
          // never a skipped overflow timestamp.
          const lastRunIso = claimed.length > 0 ? claimed[claimed.length - 1]!.toISOString() : (job.last_run_at ?? null);
          store.db
            .prepare("UPDATE scheduled_jobs SET next_run_at = ?, last_run_at = COALESCE(?, last_run_at), updated_at = ? WHERE id = ?")
            .run(nextIso, lastRunIso, now.toISOString(), job.id);
        }
      })();
    } catch (err) {
      // One corrupted schedule (bad cron after a partial migration, etc.)
      // must not starve every later schedule in the loop.
      console.error(`[automations] schedule ${job.id} tick failed:`, err instanceof Error ? err.message : err);
      continue;
    }
    for (const occurrence of claimed) claims.push({ job, occurrence });
  }
  return claims;
}

/** Atomically claim one occurrence: the INSERT is the claim. A duplicate
 * (schedule_id, scheduled_for) UNIQUE violation means another worker got
 * it — returns false. Overlap policy refuses a claim when the previous
 * occurrence's run is still active. */
function claimOccurrence(store: AutomationsStore, job: ScheduledJobRow, occurrence: Date, now: Date): boolean {
  if (job.overlap_policy !== "allow") {
    const active = store.db
      .prepare(
        "SELECT 1 FROM scheduled_job_runs WHERE schedule_id = ? AND state IN ('claimed','queued','running') ORDER BY scheduled_for DESC LIMIT 1",
      )
      .get(job.id);
    if (active) return false;
  }
  try {
    const tx = store.db.transaction(() => {
      store.db
        .prepare(
          "INSERT INTO scheduled_job_runs (id, schedule_id, scheduled_for, claimed_at, state, created_at) VALUES (?, ?, ?, ?, 'claimed', ?)",
        )
        .run(newId("sjr"), job.id, occurrence.toISOString(), now.toISOString(), now.toISOString());
    });
    tx();
    return true;
  } catch (err) {
    // ONLY a uniqueness conflict means "already claimed". A database-full,
    // I/O, or foreign-key failure must NOT be mistaken for one: swallowing
    // it here would let the caller advance next_run_at and silently lose
    // the occurrence. Rethrow so the enclosing per-schedule transaction
    // rolls back and the next tick retries the whole schedule.
    if (isUniqueViolation(err)) return false; // already claimed
    throw err;
  }
}

/** Only a UNIQUE/PRIMARY-KEY conflict means "already claimed". SQLite
 * reports the generic class as SQLITE_CONSTRAINT and the specific source
 * as an extended code (better-sqlite3 exposes both on err.code). FK,
 * CHECK, and NOT NULL violations are NOT duplicate claims — they are
 * real database errors and must propagate. */
const UNIQUE_EXTENDED_CODES = ["SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_CONSTRAINT_UNIQUE"];
function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && UNIQUE_EXTENDED_CODES.includes(code);
}

/** Record that a claimed occurrence's run was enqueued (durable run id). */
export function markOccurrenceQueued(store: AutomationsStore, scheduleId: string, scheduledFor: string, runId: string): void {
  store.db
    .prepare("UPDATE scheduled_job_runs SET state = 'queued', run_id = ? WHERE schedule_id = ? AND scheduled_for = ?")
    .run(runId, scheduleId, scheduledFor);
}

/** Record terminal state for an occurrence's run. */
export function markOccurrenceFinished(store: AutomationsStore, scheduleId: string, scheduledFor: string, state: "completed" | "failed" | "cancelled" | "partial", error?: string): void {
  store.db
    .prepare("UPDATE scheduled_job_runs SET state = ?, finished_at = ?, error = ? WHERE schedule_id = ? AND scheduled_for = ?")
    .run(state, new Date().toISOString(), error ?? null, scheduleId, scheduledFor);
}

/** Crash recovery: occurrences claimed/queued but with no finished run and
 * whose claim is older than the staleness bound are re-listed for requeue.
 * The run engine's own fencing decides whether the original run is still
 * alive; this only repairs the scheduler's bookkeeping. */
export function staleClaims(store: AutomationsStore, olderThanMs: number, now: Date): ScheduledJobRunRow[] {
  const cutoff = new Date(now.getTime() - olderThanMs).toISOString();
  // P0-4: a 'queued' occurrence backed by a STILL-RUNNING durable run is
  // NOT stale — the run may legitimately take longer than the reaper bound.
  // Only fail it when there is no run at all, or the linked run is already
  // terminal. 'claimed' (never enqueued) stays stale by claim age alone.
  return store.db
    .prepare(
      `SELECT r.* FROM scheduled_job_runs r
       WHERE r.state IN ('claimed','queued') AND r.claimed_at < ?
       AND (
         r.run_id IS NULL
         OR NOT EXISTS (SELECT 1 FROM runs ru WHERE ru.id = r.run_id)
         OR EXISTS (SELECT 1 FROM runs ru WHERE ru.id = r.run_id AND ru.state IN ('completed','partial','failed','cancelled'))
       )
       ORDER BY r.claimed_at ASC LIMIT 64`,
    )
    .all(cutoff) as ScheduledJobRunRow[];
}

/** Ensure cron parses (creation-time validation already ran; this guards
 * programmatic updates). */
export function assertCronParses(expr: string): void {
  parseCron(expr);
}
