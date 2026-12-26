import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MIGRATIONS, SCHEMA_VERSION } from "../../apps/server/src/db/schema.js";
import {
  createSchedule,
  getSchedule,
  updateSchedule,
  deleteSchedule,
  listJobsFor,
  listRunHistory,
  tickScheduler,
  markOccurrenceQueued,
  markOccurrenceFinished,
  staleClaims,
} from "../../apps/server/src/automations/scheduler.js";
import { nextOccurrence, occurrencesBetween, parseCron, validateSchedule } from "../../apps/server/src/automations/cron.js";

/**
 * Automations subsystem regressions: persistence, atomic claiming, DST-safe
 * recurrence, missed-run honesty, overlap policy, recovery, and CRUD
 * authorization. All synthetic fixtures — no live inference (an occurrence
 * claim only enqueues through the worker path covered in worker tests).
 */
describe("automations scheduler", () => {
  const freshStore = () => {
    const db = new Database(":memory:");
    for (const m of MIGRATIONS) m.up(db);
    return { db };
  };

  it("migrates to v30 with scheduled job tables", () => {
    const { db } = freshStore();
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(30);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scheduled_jobs'").get()).toBeTruthy();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='scheduled_job_runs'").get()).toBeTruthy();
  });

  it("creates a schedule with computed next run and refuses invalid input", () => {
    const store = freshStore();
    const ok = createSchedule(store, { userId: "u1", name: "n", cron: "*/5 * * * *", timezone: "UTC", frozenInput: { text: "x" } });
    expect(ok.ok).toBe(true);
    expect(getSchedule(store, (ok as { job: { id: string } }).job.id)?.next_run_at).toBeTruthy();
    expect(createSchedule(store, { userId: "u1", name: "n", cron: "99 * * * *", timezone: "UTC", frozenInput: { text: "x" } }).ok).toBe(false);
    expect(createSchedule(store, { userId: "u1", name: "n", cron: "* * * * *", timezone: "Not/AZone", frozenInput: { text: "x" } }).ok).toBe(false);
    expect(createSchedule(store, { userId: "u1", name: "n", cron: "0 2 31 2 *", timezone: "UTC", frozenInput: { text: "x" } }).ok).toBe(false);
  });

  it("claims due occurrences exactly once across concurrent ticks", () => {
    const store = freshStore();
    const created = createSchedule(store, { userId: "u1", name: "m", cron: "* * * * *", timezone: "UTC", frozenInput: { text: "x" } });
    expect(created.ok).toBe(true);
    const job = (created as { job: { id: string } }).job;
    // Simulate a minute elapsing past the first occurrence.
    const next = nextOccurrence("* * * * *", "UTC", new Date());
    const after = new Date(next!.getTime() + 1_000);
    const store2 = { db: store.db }; // second "worker" on the same DB
    const a = tickScheduler(store, after);
    const b = tickScheduler(store2, after);
    expect(a.length).toBe(1);
    expect(b.length).toBe(0);
    void job;
  });

  it("overlap policy skip refuses concurrent claims; allow permits them", () => {
    // startAt pins first eligibility one minute out; the first occurrence
    // lands ~startAt+60s, so +130s guarantees it is due in both stores.
    const startAt = new Date(Date.now() + 60_000).toISOString();
    const skipStore = freshStore();
    createSchedule(skipStore, { userId: "u1", name: "s", cron: "* * * * *", timezone: "UTC", overlapPolicy: "skip", startAt, frozenInput: { text: "x" } });
    // Before start: nothing claims.
    expect(tickScheduler(skipStore, new Date(Date.now() + 5_000)).length).toBe(0);
    // First eligible occurrence claims exactly once.
    const t1 = new Date(Date.now() + 130_000);
    expect(tickScheduler(skipStore, t1).length).toBe(1);
    // Same occurrence cannot re-claim, and overlap=skip refuses while the
    // previous run is still active.
    expect(tickScheduler(skipStore, new Date(t1.getTime() + 500)).length).toBe(0);

    const allowStore = freshStore();
    createSchedule(allowStore, { userId: "u1", name: "a", cron: "* * * * *", timezone: "UTC", overlapPolicy: "allow", startAt, frozenInput: { text: "x" } });
    // The FIRST tick can also straddle one or two minute marks depending on
    // where `now` lands within the minute — the property under test is
    // overlap permission, not an exact count.
    expect(tickScheduler(allowStore, t1).length).toBeGreaterThanOrEqual(1);
    // allow: a later occurrence claims even though the first run never
    // finished (the property under test is overlap permission, not an exact
    // count — elapsed wall time can straddle one or two minute marks).
    const later = tickScheduler(allowStore, new Date(t1.getTime() + 125_000));
    expect(later.length).toBeGreaterThanOrEqual(1);
  });

  it("DOW ranges: 5-7 includes Sunday (7→0); 7-2 wraps Sun-Tue; 7 alone is Sunday", () => {
    // 0 9 * * 5-7 — Fri/Sat/SUN. Anchor: 2027-01-01 is a Friday.
    const fri = new Date("2027-01-01T12:00:00Z");
    // Next occurrence at 09:00 local — first eligible day after the anchor.
    // Fri Jan 1 12:00Z already past 09:00, so first hit is Sat Jan 2 09:00Z
    // unless SATURDAY is missing — a 5-6 clamp would answer Mon Jan 4.
    const sat = nextOccurrence("0 9 * * 5-7", "UTC", fri);
    expect(sat?.toISOString()).toBe("2027-01-02T09:00:00.000Z");
    // 0 9 * * 6-7 — Sat,SUN (7 alone in max position).
    const sat7 = nextOccurrence("0 9 * * 6-7", "UTC", new Date("2027-01-02T12:00:00Z"));
    expect(sat7?.toISOString()).toBe("2027-01-03T09:00:00.000Z");
    // 0 9 * * 7 — plain Sunday (min=max=7 normalizes to 0).
    const sun = nextOccurrence("0 9 * * 7", "UTC", new Date("2027-01-04T12:00:00Z"));
    expect(sun?.toISOString()).toBe("2027-01-10T09:00:00.000Z");
    // 0 9 * * 7-2 — wraparound Sun-Tue; from Wed Jan 6 first hit Sun Jan 10.
    const wrap = nextOccurrence("0 9 * * 7-2", "UTC", new Date("2027-01-06T12:00:00Z"));
    expect(wrap?.toISOString()).toBe("2027-01-10T09:00:00.000Z");
    // 0 9 * * 7-7 — a bare 7-7 range is ONLY Sunday; the min-7→0
    // normalization would otherwise expand it to the whole week.
    const only7 = nextOccurrence("0 9 * * 7-7", "UTC", new Date("2027-01-06T12:00:00Z"));
    expect(only7?.toISOString()).toBe("2027-01-10T09:00:00.000Z");
    expect(nextOccurrence("0 9 * * 7-7", "UTC", new Date("2027-01-10T12:00:00Z"))?.toISOString()).toBe("2027-01-17T09:00:00.000Z");
    // Guard: the pre-fix clamp would land on Monday — proves Sunday added.
    expect(sat!.getUTCDay()).toBe(6); // Saturday, not Monday
  });

  it("DST-safe: 02:30 daily in America/New_York resolves to correct UTC offsets across a transition", () => {
    // EST (UTC-5): 02:30 = 07:30Z. After the 2027-03-14 spring-forward, EDT (UTC-4): 02:30 = 06:30Z.
    const before = nextOccurrence("30 2 * * *", "America/New_York", new Date("2027-03-12T12:00:00Z"));
    expect(before?.toISOString()).toBe("2027-03-13T07:30:00.000Z");
    const after = nextOccurrence("30 2 * * *", "America/New_York", new Date("2027-03-14T12:00:00Z"));
    expect(after?.toISOString()).toBe("2027-03-15T06:30:00.000Z");
  });

  it("expired schedules disable themselves; CRUD is owner-scoped", () => {
    const store = freshStore();
    const exp = createSchedule(store, { userId: "u1", name: "e", cron: "* * * * *", timezone: "UTC", expireAt: new Date(Date.now() - 1_000).toISOString(), frozenInput: { text: "x" } });
    tickScheduler(store, new Date());
    expect(getSchedule(store, (exp as { job: { id: string } }).job.id)?.enabled).toBe(0);

    const job = createSchedule(store, { userId: "u1", name: "n", cron: "0 9 * * 1", timezone: "UTC", frozenInput: { text: "x" } });
    const jobId = (job as { job: { id: string } }).job.id;
    expect(updateSchedule(store, jobId, "u1", { cron: "0 10 * * 1" }).ok).toBe(true);
    expect(getSchedule(store, jobId)?.cron).toBe("0 10 * * 1");
    // Wrong user cannot update or delete.
    expect(updateSchedule(store, jobId, "u2", { name: "stolen" }).ok).toBe(false);
    expect(deleteSchedule(store, jobId, "u2")).toBe(false);
    expect(deleteSchedule(store, jobId, "u1")).toBe(true);
    // The expired job belongs to u1 but was disabled by its own expiry.
    expect(listJobsFor(store, "u1").every((j) => j.enabled === 0)).toBe(true);
  });

  it("records occurrence lifecycle and surfaces stale claims for recovery", () => {
    const store = freshStore();
    const created = createSchedule(store, { userId: "u1", name: "m", cron: "* * * * *", timezone: "UTC", frozenInput: { text: "x" } });
    const jobId = (created as { job: { id: string } }).job.id;
    const t = new Date(Date.now() + 61_000);
    tickScheduler(store, t);
    const history = listRunHistory(store, jobId);
    expect(history.length).toBeGreaterThan(0);
    const claim = history.find((h) => h.state === "claimed")!;
    markOccurrenceQueued(store, claim.schedule_id, claim.scheduled_for, "run_1");
    markOccurrenceFinished(store, claim.schedule_id, claim.scheduled_for, "completed");
    expect(listRunHistory(store, jobId).find((h) => h.scheduled_for === claim.scheduled_for)?.state).toBe("completed");
    // Age the claim and expect the reaper to list it (state reset to
    // 'claimed' with run_id still set — the runs table has no run_1 row, so
    // the missing-run rule applies).
    store.db.prepare("UPDATE scheduled_job_runs SET state='claimed', claimed_at=? WHERE schedule_id=? AND scheduled_for=?")
      .run(new Date(Date.now() - 120_000).toISOString(), claim.schedule_id, claim.scheduled_for);
    expect(staleClaims(store, 60_000, new Date()).length).toBe(1);
    // P0-4: a QUEUED occurrence backed by a STILL-RUNNING run is NOT stale —
    // long runs must not be failed by the reaper.
    markOccurrenceQueued(store, claim.schedule_id, claim.scheduled_for, "run_2");
    store.db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('c1', 'fixture', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    store.db.prepare("INSERT INTO branches (id, chat_id, created_at) VALUES ('b1', 'c1', ?)").run(new Date().toISOString());
    store.db.prepare("INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id, budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at) VALUES ('run_2', 'c1', 'b1', NULL, 'running', 1, 'chat', NULL, NULL, '{}', '{}', '{}', 'w', NULL, 0, NULL, ?, NULL, NULL)")
      .run(new Date().toISOString());
    store.db.prepare("UPDATE scheduled_job_runs SET claimed_at=? WHERE schedule_id=? AND scheduled_for=?")
      .run(new Date(Date.now() - 120_000).toISOString(), claim.schedule_id, claim.scheduled_for);
    expect(staleClaims(store, 60_000, new Date()).some((r) => r.run_id === "run_2")).toBe(false);
    // ...but a queued occurrence whose run already TERMINATED is stale.
    store.db.prepare("UPDATE runs SET state='failed' WHERE id='run_2'").run();
    expect(staleClaims(store, 60_000, new Date()).some((r) => r.run_id === "run_2")).toBe(true);
  });

  it("validateSchedule exposes precise errors and next-run preview", () => {
    const ok = validateSchedule("*/10 * * * *", "Europe/Berlin");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.next.getTime()).toBeGreaterThan(Date.now());
    expect(validateSchedule("* * * *", "UTC").ok).toBe(false);
  });

  it("catch-up overflow: claims at most MAX_CATCH_UP, records ONE missed summary, advances next_run_at past now, re-tick is a no-op", () => {
    const store = freshStore();
    const now = new Date("2027-03-01T12:00:00.000Z");
    // Hourly schedule created with next_run_at TEN HOURS in the past
    // (simulated downtime) — 10 overdue occurrences.
    const created = createSchedule(store, { userId: "u1", name: "overflow", cron: "0 * * * *", timezone: "UTC", frozenInput: { text: "x" }, overlapPolicy: "allow" });
    if (!created.ok) throw new Error("create failed");
    const jobId = (created as { job: { id: string } }).job.id;
    const tenHoursAgo = new Date(now.getTime() - 10 * 3_600_000);
    store.db.prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?").run(tenHoursAgo.toISOString(), jobId);

    const claims1 = tickScheduler(store, now);
    expect(claims1.length).toBe(4); // MAX_CATCH_UP (overlap=allow)
    const job1 = getSchedule(store, jobId)!;
    // Pointer advanced STRICTLY past now — the old lastClaimed-based
    // advance left it at t+1h (still overdue), wedging the tick forever.
    expect(new Date(job1.next_run_at!).getTime()).toBeGreaterThan(now.getTime());
    // Exactly ONE missed summary for the interval (the old code re-INSERTed
    // the same scheduled_for on every tick and threw on UNIQUE).
    const missedRows = store.db
      .prepare("SELECT COUNT(*) AS n FROM scheduled_job_runs WHERE schedule_id = ? AND state = 'missed'")
      .get(jobId) as { n: number };
    expect(missedRows.n).toBe(1);
    // last_run_at is the last ACTUAL claim, not a skipped timestamp.
    expect(new Date(job1.last_run_at!).getTime()).toBeLessThanOrEqual(now.getTime());
    expect(new Date(job1.last_run_at!).getTime()).toBeGreaterThan(tenHoursAgo.getTime());

    // Second tick with the SAME now: no throw, no duplicate claims.
    const claims2 = tickScheduler(store, now);
    expect(claims2.length).toBe(0);
    const missedRows2 = store.db
      .prepare("SELECT COUNT(*) AS n FROM scheduled_job_runs WHERE schedule_id = ? AND state = 'missed'")
      .get(jobId) as { n: number };
    expect(missedRows2.n).toBe(1);
  });

  it("catch-up beyond the 64-occurrence enumeration bound still advances the pointer", () => {
    const store = freshStore();
    const now = new Date("2027-03-01T12:00:00.000Z");
    const created = createSchedule(store, { userId: "u1", name: "way-back", cron: "0 * * * *", timezone: "UTC", frozenInput: { text: "x" }, overlapPolicy: "allow" });
    if (!created.ok) throw new Error("create failed");
    // 100 hours of downtime: occurrencesBetween's 64-entry cap truncates
    // the enumeration, but the pointer must still land past now.
    const jobId = (created as { job: { id: string } }).job.id;
    store.db
      .prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 100 * 3_600_000).toISOString(), jobId);
    const claims = tickScheduler(store, now);
    expect(claims.length).toBe(4);
    const job = getSchedule(store, jobId)!;
    expect(new Date(job.next_run_at!).getTime()).toBeGreaterThan(now.getTime());
  });

  it("missed-occurrence accounting is honest across truncation", () => {
    const store = freshStore();
    const now = new Date("2027-03-01T12:00:00.000Z");
    // 100 hours of downtime → 100 hourly occurrences due. Enumeration caps
    // at 64 (64 enumerated, 4 claimed), so the summary must record a LOWER
    // BOUND ("at least 60 ... truncated"), never present 60 as the exact
    // count of the 96 unclaimed occurrences.
    const created = createSchedule(store, { userId: "u1", name: "honest-missed", cron: "0 * * * *", timezone: "UTC", frozenInput: { text: "x" }, overlapPolicy: "allow" });
    if (!created.ok) throw new Error("create failed");
    const jobId = (created as { job: { id: string } }).job.id;
    store.db
      .prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 100 * 3_600_000).toISOString(), jobId);
    tickScheduler(store, now);
    const summaries = store.db
      .prepare("SELECT error FROM scheduled_job_runs WHERE schedule_id = ? AND state = 'missed'")
      .all(jobId) as Array<{ error: string }>;
    expect(summaries.length).toBe(1);
    expect(summaries[0]!.error).toContain("at least 60");
    expect(summaries[0]!.error).toContain("truncated");
    // Explicit: a truncated summary is NOT an exact count.
    expect(summaries[0]!.error).not.toBe("catch-up bound: 60 occurrence(s) skipped");

    // Sub-bound downtime (all occurrences enumerated, no truncation): the
    // summary is exact and carries no truncation qualifier. Window count is
    // derived from the enumerator itself, not hardcoded — the inclusive
    // (windowStart, now] bound depends on where next_run_at lands.
    const exact = createSchedule(store, { userId: "u1", name: "exact-missed", cron: "0 * * * *", timezone: "UTC", frozenInput: { text: "x" }, overlapPolicy: "allow" });
    if (!exact.ok) throw new Error("create failed");
    const exactId = (exact as { job: { id: string } }).job.id;
    store.db
      .prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 10 * 3_600_000).toISOString(), exactId);
    tickScheduler(store, now);
    const exactScan = occurrencesBetween("0 * * * *", "UTC", new Date(now.getTime() - 10 * 3_600_000 - 1), now);
    const expectedMissed = exactScan.occurrences.length - 4;
    const exactRows = store.db
      .prepare("SELECT error FROM scheduled_job_runs WHERE schedule_id = ? AND state = 'missed'")
      .all(exactId) as Array<{ error: string }>;
    expect(exactRows.length).toBe(1);
    expect(exactRows[0]!.error).toBe(`catch-up bound: ${expectedMissed} occurrence(s) skipped`);
    expect(exactScan.truncated).toBe(false);

    // Minutely schedule over the enumeration cap: also truncated + honest.
    const minutely = createSchedule(store, { userId: "u1", name: "minutely-missed", cron: "* * * * *", timezone: "UTC", frozenInput: { text: "x" }, overlapPolicy: "allow" });
    if (!minutely.ok) throw new Error("create failed");
    const minutelyId = (minutely as { job: { id: string } }).job.id;
    store.db
      .prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 200 * 60_000).toISOString(), minutelyId);
    tickScheduler(store, now);
    const minutelyRows = store.db
      .prepare("SELECT error FROM scheduled_job_runs WHERE schedule_id = ? AND state = 'missed'")
      .all(minutelyId) as Array<{ error: string }>;
    expect(minutelyRows.length).toBe(1);
    expect(minutelyRows[0]!.error).toContain("at least 60");
  });

  it("claimOccurrence: a non-unique database failure does NOT advance next_run_at; a genuine duplicate stays idempotent", () => {
    const store = freshStore();
    const now = new Date("2027-03-01T12:00:00.000Z");
    const created = createSchedule(store, { userId: "u1", name: "dbfail", cron: "0 * * * *", timezone: "UTC", frozenInput: { text: "x" }, overlapPolicy: "allow" });
    if (!created.ok) throw new Error("create failed");
    const jobId = (created as { job: { id: string } }).job.id;
    const before = getSchedule(store, jobId)!.next_run_at;
    // Simulate a mid-transaction database failure (disk I/O shaped): the
    // scheduler must abort the schedule's tick instead of treating the
    // failure as an already-claimed occurrence.
    const failingDb = new Proxy(store.db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("INSERT INTO scheduled_job_runs") && sql.includes("'claimed'")) {
              const e = new Error("disk I/O error") as Error & { code: string };
              e.code = "SQLITE_IOERR";
              throw e;
            }
            return target.prepare(sql);
          };
        }
        const value = target[prop as keyof typeof target];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as Database.Database;
    // The per-schedule transaction rolls back and the failure is contained
    // (logged, not swallowed as "already claimed"): the schedule's pointer
    // is untouched, so the next tick retries the window — and a sibling
    // schedule in the same tick still fires.
    tickScheduler({ db: failingDb }, now);
    expect(getSchedule(store, jobId)!.next_run_at).toBe(before);
    // A genuine duplicate stays idempotent: the retry claims the window
    // forward without throwing and never duplicates a (schedule_id,
    // scheduled_for) row — each claimed occurrence is distinct.
    const ok = tickScheduler(store, now);
    expect(ok.length).toBeGreaterThan(0);
    const distinct = store.db
      .prepare("SELECT COUNT(DISTINCT scheduled_for) AS n, COUNT(*) AS total FROM scheduled_job_runs WHERE schedule_id = ? AND state = 'claimed'")
      .get(jobId) as { n: number; total: number };
    expect(distinct.n).toBe(distinct.total);
  });

  it("a corrupted schedule does not starve later schedules in the same tick", () => {
    const store = freshStore();
    const now = new Date("2027-03-01T12:00:00.000Z");
    // A schedule whose stored cron is invalid (bypassing creation-time
    // validation, as a partial migration could leave behind).
    const corrupt = createSchedule(store, { userId: "u1", name: "bad", cron: "* * * * *", timezone: "UTC", frozenInput: { text: "x" } });
    if (!corrupt.ok) throw new Error("create failed");
    const corruptId = (corrupt as { job: { id: string } }).job.id;
    store.db.prepare("UPDATE scheduled_jobs SET cron = ? WHERE id = ?").run("9999 * * * *", corruptId);
    store.db
      .prepare("UPDATE scheduled_jobs SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 3_600_000).toISOString(), corruptId);
    const healthy = createSchedule(store, { userId: "u1", name: "good", cron: "* * * * *", timezone: "UTC", frozenInput: { text: "x" } });
    if (!healthy.ok) throw new Error("create failed");
    const healthyId = (healthy as { job: { id: string } }).job.id;
    const claims = tickScheduler(store, now);
    // The healthy schedule still fired.
    expect(claims.some((c) => c.job.id === healthyId)).toBe(true);
    expect(getSchedule(store, healthyId)!.next_run_at).toBeTruthy();
  });
});

describe("cron parser edge cases", () => {
  it("rejects empty field tokens and empty range endpoints instead of parsing them as 0", () => {
    // Number("") === 0 previously made "1,,* * * * *" and "-5 * * * *" valid.
    expect(() => parseCron("1,,* * * * *")).toThrow();
    expect(() => parseCron("-5 * * * *")).toThrow();
    expect(() => parseCron("1- * * * *")).toThrow();
    expect(() => parseCron("*/ * * * *")).toThrow();
    // 7-7 is Sunday-only; 5-7 includes Sunday (0).
    expect([...parseCron("0 9 * * 7-7").daysOfWeek]).toEqual([0]);
    expect([...parseCron("0 9 * * 5-7").daysOfWeek].sort((a, b) => a - b)).toEqual([0, 5, 6]);
    // Numeric DOW wraparound mirrors FRI-MON (Fri, Sat, Sun, Mon).
    expect([...parseCron("0 9 * * 5-1").daysOfWeek].sort((a, b) => a - b)).toEqual([0, 1, 5, 6]);
  });

  it("DST fall-back fires at both repeated UTC instants (cursor is the answer)", () => {
    // America/New_York: 2026-11-01, 01:30 EDT (05:30Z) and 01:30 EST (06:30Z)
    // are the same wall-clock time twice.
    const a = nextOccurrence("30 1 * * *", "America/New_York", new Date("2026-11-01T04:00:00.000Z"));
    const b = nextOccurrence("30 1 * * *", "America/New_York", new Date(a!.getTime() + 60_000));
    expect(a!.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(b!.toISOString()).toBe("2026-11-01T06:30:00.000Z");
  });

  it("union expressions with impossible DOM remain valid and scheduleable (R37)", () => {
    // '0 9 31 * *': the 31st OR any weekday (union) — valid everywhere.
    expect(validateSchedule("0 9 31 * *", "UTC").ok).toBe(true);
    // Restricted months with a mix of feasible/infeasible DOMs: the DOW side
    // keeps the schedule alive even where the DOM never occurs.
    expect(validateSchedule("0 9 15,31 2 *", "UTC").ok).toBe(true);
    // Restricted DOW: the union fires on the weekday in every selected month.
    expect(validateSchedule("0 9 31 2 1", "UTC").ok).toBe(true);
    // Genuinely never-firing: DOW unrestricted AND no selected month can
    // contain any selected day-of-month.
    expect(validateSchedule("0 2 31 2 *", "UTC").ok).toBe(false);
    expect(validateSchedule("0 0 31 4,6,9,11 *", "UTC").ok).toBe(false);
  });

  it("non-UTC timezones resolve the next local occurrence, not UTC midnight artifacts (R37)", () => {
    // Tokyo is UTC+9: 02:00 JST Tuesday = 17:00Z Monday. The UTC-midnight
    // day-jump previously skipped this entirely (returned null after the
    // whole scan cap).
    const tokyo = nextOccurrence("0 2 * * 2", "Asia/Tokyo", new Date("2027-01-04T14:58:00Z"));
    expect(tokyo!.toISOString()).toBe("2027-01-04T17:00:00.000Z");
    // UTC+13 (Pacific/Auckland): a UTC-midnight jump lands 13h into the
    // next local day and skipped its morning hours.
    const auckland = nextOccurrence("0 9 8 * *", "Pacific/Auckland", new Date("2027-01-06T12:00:00Z"));
    expect(auckland!.toISOString()).toBe("2027-01-07T20:00:00.000Z"); // Jan 8 09:00 NZDT
    // UTC-11 (Pago Pago): a UTC-midnight jump re-evaluated the same local
    // day forever, burning the scan cap (returned null).
    const pago = nextOccurrence("0 9 8 * *", "Pacific/Pago_Pago", new Date("2027-01-06T12:00:00Z"));
    expect(pago!.toISOString()).toBe("2027-01-08T20:00:00.000Z"); // Jan 8 09:00 SST
  });

  it("occurrencesBetween honors DOM/DOW union semantics exactly (R37)", () => {
    // '0 9 15 * 1': 9:00 on the 15th OR Mondays — both sides must fire.
    const scan = occurrencesBetween("0 9 15 * 1", "UTC", new Date("2027-01-01T00:00:00Z"), new Date("2027-01-31T00:00:00Z"));
    const days = scan.occurrences.map((d) => d.getUTCDate());
    expect(days).toContain(4); // Monday
    expect(days).toContain(15); // DOM side
    expect(scan.occurrences.every((d) => d.getUTCHours() === 9)).toBe(true);
    expect(scan.truncated).toBe(false);
  });
});
