import { describe, it, expect, afterAll } from "vitest";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations, openDatabase } from "../../apps/server/src/db/schema.js";
import { resolve } from "node:path";
import { Repository } from "../../apps/server/src/db/repository.js";
import { purgeOldTerminalEvents, countEventsOfTerminalRunsFinishedBefore, parseDuration } from "../../apps/server/src/cli/events-purge-core.js";

/** Real Noesis schema in memory; drives runs through the actual store APIs. */
function freshDb(): Database.Database {
  const db = new Database(":memory:");
  runMigrations(db);
  return db;
}

function makeRun(repo: Repository): { runId: string; chatId: string; branchId: string } {
  const chat = repo.conversations.createChat("purge-test", null);
  const branch = repo.conversations.createBranch(chat.id, null, null);
  const run = repo.runs.createRun({
    chatId: chat.id,
    branchId: branch.id,
    parentMessageId: null,
    workScope: "chat",
    connectionId: null,
    modelId: null,
    budget: { maxModelCalls: 5, maxToolReads: 5, maxWallClockMs: 60_000, maxTotalTokens: 10_000 } as never,
    frozenInput: { v: 1 },
  });
  return { runId: run.id, chatId: chat.id, branchId: branch.id };
}

/** Drive a run to a terminal state through the real fenced finalize path. */
function finishRun(db: Database.Database, repo: Repository, runId: string, state: "completed" | "failed" = "completed", finishedAt?: string): void {
  const claimed = repo.runs.claimRun(runId, "purge-worker", 60_000);
  expect(claimed).toBe(true);
  const done = repo.runs.finalizeRunFenced({ runId, state, leaseOwner: "purge-worker", fencingGeneration: 1, nowMs: Date.now() });
  expect(done.ok).toBe(true);
  if (finishedAt) {
    // Backdate finished_at to simulate age (finalize stamps "now").
    db.prepare("UPDATE runs SET finished_at = ? WHERE id = ?").run(finishedAt, runId);
  }
}

function countEvents(db: Database.Database, runId: string): number {
  return (db.prepare("SELECT COUNT(*) n FROM events WHERE run_id = ?").get(runId) as { n: number }).n;
}

const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("parseDuration (events-purge-core)", () => {
  it("accepts d/h/m suffixes and bare days", () => {
    expect(parseDuration("90d")).toBe(90 * 86_400_000);
    expect(parseDuration("12h")).toBe(12 * 3_600_000);
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("7")).toBe(7 * 86_400_000);
    expect(parseDuration(" 90d ")).toBe(90 * 86_400_000); // trimmed
  });

  it("rejects zero, negative, and non-numeric input", () => {
    expect(parseDuration("0d")).toBeNull();
    expect(parseDuration("-5d")).toBeNull();
    expect(parseDuration("abc")).toBeNull();
    expect(parseDuration("")).toBeNull();
  });
});

describe("events purge CLI (end-to-end via tsx)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "noesis-purge-cli-"));
  const dataDir = join(scratch, "data");

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("dry-run deletes nothing; live purge deletes old terminal events; invalid duration exits 1", { timeout: 60_000 }, () => {
    // Build a real data dir through the app's own migration + store path.
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(scratch, "master.key"), "purge-cli-master-key-32-characters!!");
    const { db } = openDatabase(join(dataDir, "noesis.db"));
    runMigrations(db);
    const repo = new Repository(db);
    const old = makeRun(repo);
    const recent = makeRun(repo);
    repo.runs.appendEventAuto(old.runId, "response.delta", { t: "x" });
    repo.runs.appendEventAuto(recent.runId, "response.delta", { t: "y" });
    repo.runs.claimRun(old.runId, "w", 60_000);
    expect(repo.runs.finalizeRunFenced({ runId: old.runId, state: "completed", leaseOwner: "w", fencingGeneration: 1, nowMs: Date.now() }).ok).toBe(true);
    repo.runs.claimRun(recent.runId, "w", 60_000);
    expect(repo.runs.finalizeRunFenced({ runId: recent.runId, state: "completed", leaseOwner: "w", fencingGeneration: 1, nowMs: Date.now() }).ok).toBe(true);
    db.prepare("UPDATE runs SET finished_at = ? WHERE id = ?").run(new Date(Date.now() - 200 * 86_400_000).toISOString(), old.runId);
    db.close();

    const runCli = (args: string[]): { out: string; status: number } => {
      try {
        const out = execFileSync("node", ["--import", "tsx", "apps/server/src/cli/events-purge.ts", ...args], {
          cwd: REPO_ROOT,
          env: { ...process.env, NOESIS_DATA_DIR: dataDir },
          encoding: "utf8",
        });
        return { out, status: 0 };
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        return { out: (err.stdout ?? "") + (err.stderr ?? ""), status: err.status ?? 1 };
      }
    };

    // dry-run: reports 2 target rows, deletes none
    const dry = runCli(["--older-than", "90d", "--dry-run"]);
    expect(dry.status).toBe(0);
    expect(dry.out).toContain("dry run");
    expect(dry.out).toContain("finished before");
    // openDatabase(path) has no options param — use better-sqlite3 directly
    // for read-only verification handles.
    const checkDb = new Database(join(dataDir, "noesis.db"), { readonly: true });
    // 2 deltas + 2 terminal markers (one per finalized run)
    expect((checkDb.prepare("SELECT COUNT(*) n FROM events").get() as { n: number }).n).toBe(4);
    checkDb.close();

    // live purge: deletes exactly the old run's rows (recent run survives)
    const live = runCli(["--older-than", "90d"]);
    expect(live.status).toBe(0);
    expect(live.out).toContain("purged 2 event rows (4 -> 2)");
    const after = new Database(join(dataDir, "noesis.db"), { readonly: true });
    // recent run keeps its delta + terminal marker
    expect((after.prepare("SELECT COUNT(*) n FROM events").get() as { n: number }).n).toBe(2);
    expect((after.prepare("SELECT COUNT(*) n FROM runs").get() as { n: number }).n).toBe(2);
    after.close();

    // invalid duration: exit code 1
    const bad = runCli(["--older-than", "bogus"]);
    expect(bad.status).toBe(1);
    expect(bad.out).toContain("Invalid duration");

    // vacuum CLI runs clean on the same data dir
    const vac = execFileSync("node", ["--import", "tsx", "apps/server/src/cli/vacuum.ts"], {
      cwd: "/home/bamn/Noesis",
      env: { ...process.env, NOESIS_DATA_DIR: dataDir },
      encoding: "utf8",
    });
    expect(vac).toContain("vacuum complete");
  });
});

describe("events purge core (F-10 option 3)", () => {
  it("purges events of old terminal runs, keeps recent ones and active runs", () => {
    const db = freshDb();
    const repo = new Repository(db);
    const old = makeRun(repo);
    const recent = makeRun(repo);
    const active = makeRun(repo);
    for (const r of [old, recent, active]) {
      repo.runs.appendEventAuto(r.runId, "response.delta", { text: "x" });
    }
    const oldFinish = new Date(Date.now() - 120 * 86_400_000).toISOString();
    finishRun(db, repo, old.runId, "completed", oldFinish);
    finishRun(db, repo, recent.runId, "completed"); // finished now
    // Active run: claim only, still 'running'.
    expect(repo.runs.claimRun(active.runId, "purge-worker", 60_000)).toBe(true);

    const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString();
    expect(countEvents(db, old.runId)).toBeGreaterThan(0);
    expect(countEvents(db, active.runId)).toBeGreaterThan(0);

    const target = countEventsOfTerminalRunsFinishedBefore(db, cutoff);
    expect(target).toBeGreaterThan(0);
    const purged = purgeOldTerminalEvents(db, cutoff);
    expect(purged).toBe(target);

    expect(countEvents(db, old.runId)).toBe(0);        // old terminal: purged
    expect(countEvents(db, recent.runId)).toBeGreaterThan(0); // recent terminal: kept
    expect(countEvents(db, active.runId)).toBeGreaterThan(0); // active: kept
  });

  it("covers every terminal state, not just 'completed'", () => {
    const db = freshDb();
    const repo = new Repository(db);
    const states = ["completed", "partial", "failed", "cancelled"] as const;
    const ids: string[] = [];
    const oldFinish = new Date(Date.now() - 400 * 86_400_000).toISOString();
    for (const s of states) {
      const r = makeRun(repo);
      ids.push(r.runId);
      finishRun(db, repo, r.runId, s === "failed" ? "failed" : "completed", oldFinish);
      if (s !== "completed" && s !== "failed") {
        db.prepare("UPDATE runs SET state = ? WHERE id = ?").run(s, r.runId);
      }
    }
    const purged = purgeOldTerminalEvents(db, new Date(Date.now() - 90 * 86_400_000).toISOString());
    for (const id of ids) expect(countEvents(db, id)).toBe(0);
    expect(purged).toBeGreaterThan(0);
  });

  it("repeated runs are idempotent (second purge deletes nothing)", () => {
    const db = freshDb();
    const repo = new Repository(db);
    const r = makeRun(repo);
    finishRun(db, repo, r.runId, "completed", new Date(Date.now() - 120 * 86_400_000).toISOString());
    const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString();
    expect(purgeOldTerminalEvents(db, cutoff)).toBeGreaterThan(0);
    expect(purgeOldTerminalEvents(db, cutoff)).toBe(0);
  });

  it("run whose terminal events include a terminal marker plus deltas dies whole (no orphans, no partial purge)", () => {
    const db = freshDb();
    const repo = new Repository(db);
    const r = makeRun(repo);
    repo.runs.appendEventAuto(r.runId, "status", { state: "running" });
    repo.runs.appendEventAuto(r.runId, "response.delta", { text: "chunk" });
    finishRun(db, repo, r.runId, "completed", new Date(Date.now() - 120 * 86_400_000).toISOString());
    expect((db.prepare("SELECT COUNT(*) n FROM events WHERE run_id = ?").get(r.runId) as { n: number }).n).toBeGreaterThanOrEqual(2);
    purgeOldTerminalEvents(db, new Date(Date.now() - 90 * 86_400_000).toISOString());
    // Whole run's event set gone — replay of a purged run starts from zero, cleanly.
    expect(countEvents(db, r.runId)).toBe(0);
    // And the run row itself survives: only events are archival.
    const run = db.prepare("SELECT state FROM runs WHERE id = ?").get(r.runId) as { state: string };
    expect(run.state).toBe("completed");
  });
});
