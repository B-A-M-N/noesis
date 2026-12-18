#!/usr/bin/env node
/**
 * Operator CLI: apply database migrations under a lock.
 *
 * Usage: pnpm db:migrate
 *
 * Opens the configured database, runs any pending migrations, and reports
 * which versions were applied. Migrations are idempotent and safe to re-run.
 */

import { join } from "node:path";
import { openDatabase, runMigrations, SCHEMA_VERSION } from "../db/schema.js";
import { loadConfig } from "../config.js";

const config = loadConfig();
const dbPath = join(config.dataDir, "noesis.db");

const { db } = openDatabase(dbPath);
const result = runMigrations(db);

console.log(`[noesis] database: ${dbPath}`);
console.log(`[noesis] schema version: ${SCHEMA_VERSION}`);
if (result.applied.length > 0) {
  console.log(`[noesis] applied migrations: ${result.applied.join(", ")}`);
} else {
  console.log("[noesis] no pending migrations");
}
if (result.alreadyApplied.length > 0) {
  console.log(`[noesis] already applied: ${result.alreadyApplied.join(", ")}`);
}

db.close();
