#!/usr/bin/env node
/**
 * Operator CLI: purge old event rows from terminal runs (audit F-10, option 3).
 *
 * Usage:
 *   pnpm events:purge --older-than 90d
 *   pnpm events:purge --older-than 30d --dry-run
 *
 * The events table records per-run execution history (stream coalesces,
 * status transitions, usage, terminal markers). It exists to serve live
 * replay and post-mortem debugging; once a run is terminal and old, its
 * rows are pure archival weight. Chat deletion removes these rows anyway
 * via the runs cascade — this tool only bounds the age of what remains.
 *
 * What is NEVER touched:
 *   - Events of non-terminal runs (queued/running/uncertain/claimed/
 *     dispatched/reserved): deleting those would break live SSE replay.
 *   - Messages, runs, usage_ledger or any other table: this tool deletes
 *     from events only. Cost attribution is unaffected (usage_ledger rows
 *     outlive runs by design).
 *
 * After a large purge, run `pnpm db:vacuum` (or plain VACUUM) to return
 * freed pages to the OS.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db/schema.js";
import { loadConfig } from "../config.js";
import { countEventsOfTerminalRunsFinishedBefore, purgeOldTerminalEvents } from "./events-purge-core.js";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

/** Parse human duration like "90d", "12h", "30m", or bare days ("90"). */
function parseDuration(raw: string): number | null {
  const m = /^(\d+)(d|h|m)?$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? "d").toLowerCase();
  const ms = unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000;
  return n * ms;
}

const config = loadConfig();
const dbPath = join(config.dataDir, "noesis.db");
const olderThanRaw = arg("older-than");
const dryRun = process.argv.includes("--dry-run");

if (!olderThanRaw) {
  console.error('Usage: pnpm events:purge --older-than <duration> [--dry-run]   (e.g. --older-than 90d)');
  process.exit(1);
}
const ageMs = parseDuration(olderThanRaw);
if (ageMs == null) {
  console.error(`Invalid duration "${olderThanRaw}". Use forms like 90d, 12h, 30m.`);
  process.exit(1);
}
if (!existsSync(dbPath)) {
  console.error(`No database found at ${dbPath}. Is NOESIS_DATA_DIR correct?`);
  process.exit(1);
}

const { db } = openDatabase(dbPath);
try {
  const cutoff = new Date(Date.now() - ageMs).toISOString();
  // Terminal runs only: states enforced by the shared core (events-purge-core).
  // Events of active runs are never candidates, so live replay cannot break.
  const target = { n: countEventsOfTerminalRunsFinishedBefore(db, cutoff) };
  const total = db.prepare("SELECT COUNT(*) n FROM events").get() as { n: number };

  console.log(`[noesis] events total: ${total.n}`);
  console.log(`[noesis] events from runs finished before ${cutoff}: ${target.n}`);
  if (dryRun) {
    console.log("[noesis] dry run — nothing deleted. Re-run without --dry-run to purge.");
    process.exit(0);
  }
  if (target.n === 0) {
    console.log("[noesis] nothing to purge.");
    process.exit(0);
  }

  db.transaction(() => purgeOldTerminalEvents(db, cutoff))();

  const after = db.prepare("SELECT COUNT(*) n FROM events").get() as { n: number };
  console.log(`[noesis] purged ${target.n} event rows (${total.n} -> ${after.n}).`);
  console.log("[noesis] tip: run `pnpm db:vacuum` to reclaim disk space.");
} finally {
  db.close();
}
