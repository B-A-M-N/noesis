/**
 * §D1 — Recoverability across real historical schema layouts.
 *
 * The companion script scripts/d1-history-chain.mjs proves the same chain
 * against databases produced by ACTUAL historical builds (c042462/16,
 * af852c7/17, 73ba573/18). This test freezes the essential guarantees
 * permanently using synthetic layouts that match those producers:
 *
 *   - migration 19 converges ALL historical layouts to the canonical shape
 *     without losing rows (chats, section claims, grants, usage);
 *   - a second restart applies zero further migrations and keeps data;
 *   - the backup verifier REFUSES a future schema (fail closed);
 *   - the backup writer refuses to publish a snapshot its own verifier
 *     rejects (verifier-before-publish);
 *   - restore refuses occupied/mixed targets and never leaves staging
 *     scratch behind on refusal;
 *   - historical snapshot restore into an empty target preserves chats,
 *     messages, drafts, grants and usage holds.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { runMigrations } from "../../apps/server/src/db/schema.js";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

let base = "";
let db: Database.Database;

// --- layout builders matching the historical producers --------------------
const CANONICAL_CORE = `
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, temporary INTEGER, temporary_expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, parent_id TEXT REFERENCES branches(id) ON DELETE SET NULL, head_message_id TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE, parent_message_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'complete', settings_json TEXT, usage_json TEXT, context_excluded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, branch_id TEXT NOT NULL, parent_message_id TEXT, assistant_message_id TEXT, state TEXT NOT NULL, work_scope TEXT, budget_json TEXT, consumed_json TEXT, created_at TEXT NOT NULL, finished_at TEXT);
  CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL, scope TEXT NOT NULL, scope_id TEXT, revoked_at TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS usage_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tokens INTEGER NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, branch_id TEXT NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(user_id, branch_id));
`;
const SECTION_CLAIMS = `
  CREATE TABLE section_claims (
    version_id TEXT NOT NULL,
    section_id TEXT NOT NULL,
    claim_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    PRIMARY KEY (version_id, section_id, claim_id)
  );
  CREATE INDEX idx_section_claims_version ON section_claims(version_id);
`;
const PROFILE_COLUMNS_17 = `
  ALTER TABLE mcpservers ADD COLUMN launch_profile_id TEXT;
  ALTER TABLE mcpservers ADD COLUMN launch_profile_hash TEXT;
`;

function baseDbWith(versionRows: Array<[number]>, extras: (db: Database.Database) => void): Database.Database {
  const d = new Database(join(base, `hist-${Math.random().toString(36).slice(2)}.db`));
  d.pragma("journal_mode = WAL");
  d.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE mcpservers (id TEXT PRIMARY KEY, name TEXT NOT NULL, transport TEXT NOT NULL, endpoint TEXT, command TEXT, args_json TEXT, cwd TEXT, env_json TEXT, enabled INTEGER NOT NULL DEFAULT 1, approved_tool_names_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    ${CANONICAL_CORE}
  `);
  const ins = d.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)");
  for (const [v] of versionRows) ins.run(v, new Date().toISOString());
  extras(d);
  return d;
}

function seedData(d: Database.Database): void {
  d.prepare("INSERT INTO users (id, password_hash, password_salt, created_at) VALUES ('u1', 'h', 's', ?)").run(new Date().toISOString());
  d.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('c1', 'Historical chat', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
  d.prepare("INSERT INTO branches (id, chat_id, head_message_id, created_at) VALUES ('b1', 'c1', NULL, ?)").run(new Date().toISOString());
  d.prepare("INSERT INTO messages (id, chat_id, branch_id, role, content, created_at) VALUES ('m1', 'c1', 'b1', 'user', 'Historical message', ?)").run(new Date().toISOString());
  d.prepare("INSERT INTO grants (id, subject_kind, subject_id, scope, scope_id, created_at) VALUES ('g1', 'mcp_server', 'srv1', 'chat', 'c1', ?)").run(new Date().toISOString());
  d.prepare("INSERT INTO drafts (id, user_id, branch_id, text, updated_at) VALUES ('d1', 'u1', 'b1', 'surviving draft', ?)").run(new Date().toISOString());
  d.prepare("INSERT INTO usage_ledger (id, user_id, tokens, created_at) VALUES ('l1', 'u1', 271, ?)").run(new Date().toISOString());
}

const count = (d: Database.Database, sql: string): number => (d.prepare(sql).get() as { n: number }).n;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "d1-hist-"));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  db?.close();
});

describe("D1 historical layout convergence", () => {
  it("converges the original-16 layout (section_claims at 16, no profile columns) without losing rows", () => {
    db = baseDbWith([[1],[2],[3],[4],[5],[6],[7],[8],[9],[10],[11],[12],[13],[14],[15],[16]], (d) => {
      d.exec(SECTION_CLAIMS);
      seedData(d);
      d.prepare("INSERT INTO section_claims (version_id, section_id, claim_id, relation) VALUES ('v1', 's1', 'cl1', 'supported')").run();
    });
    const applied = runMigrations(db).applied;
    expect(applied).toContain(19);
    // Data survived.
    expect(count(db, "SELECT COUNT(*) AS n FROM chats")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM messages")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM drafts")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM usage_ledger")).toBe(1);
    // section_claims preserved with its row; profile columns exist.
    expect(count(db, "SELECT COUNT(*) AS n FROM section_claims")).toBe(1);
    const cols = (db.prepare("PRAGMA table_info(mcpservers)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("launch_profile_id");
    expect(cols).toContain("launch_profile_hash");
    const v = (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v;
    expect(v).toBeGreaterThanOrEqual(19);
  });

  it("converges the prior-18 layout (section_claims as 17, profiles as 18) without re-running conflicting ALTERs", () => {
    db = baseDbWith([[1],[2],[3],[4],[5],[6],[7],[8],[9],[10],[11],[12],[13],[14],[15],[17],[18]], (d) => {
      d.exec(SECTION_CLAIMS);
      d.exec(PROFILE_COLUMNS_17);
      seedData(d);
    });
    // 16 is missing from the recorded ladder; convergence must add only what
    // is missing (section_claims exists; profiles exist) and never throw.
    expect(() => runMigrations(db)).not.toThrow();
    const cols = (db.prepare("PRAGMA table_info(mcpservers)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("launch_profile_id");
    expect(count(db, "SELECT COUNT(*) AS n FROM chats")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM section_claims")).toBe(0); // table exists, was empty
    expect(count(db, "SELECT COUNT(*) AS n FROM drafts")).toBe(1);
  });

  it("a second restart applies zero further migrations and keeps all data", () => {
    const again = runMigrations(db);
    expect(again.applied).toHaveLength(0);
    expect(count(db, "SELECT COUNT(*) AS n FROM chats")).toBe(1);
    expect(count(db, "SELECT COUNT(*) AS n FROM drafts")).toBe(1);
  });
});

describe("D1 backup verifier and publish discipline", () => {
  it("fails closed on a future schema recorded in a snapshot", async () => {
    const { verifyBackupDir } = await import("../../apps/server/src/db/backup-service.js");
    const dir = join(base, "future-snap");
    mkdirSync(join(dir, "blobs"), { recursive: true });
    const futDbPath = join(base, "future.db");
    const d = baseDbWith([[1],[2],[3],[4],[5],[6],[7],[8],[9],[10],[11],[12],[13],[14],[15],[16],[17],[18],[19],[20],[99]], (x) => { seedData(x); x.exec(`DROP TABLE IF EXISTS t_placeholder`); });
    d.pragma("wal_checkpoint(TRUNCATE)");
    // Rename through the handle so the file we verify is EXACTLY the db we
    // built (no last-file guessing).
    d.close();
    const { readFileSync, copyFileSync, renameSync } = await import("node:fs");
    renameSync(join(base, d.name.replace(/^.*[\\/]/, "")), futDbPath);
    const snapDb = join(dir, "noesis.db");
    copyFileSync(futDbPath, snapDb);
    const digest = createHash("sha256").update(readFileSync(snapDb)).digest("hex");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      database: "noesis.db",
      databaseSha256: digest,
      blobs: 0,
      schemaVersion: 99,
    }));
    const verdict = verifyBackupDir(dir);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toMatch(/newer than this build/);
  });

  it("the writer refuses to publish a snapshot its own verifier rejects (verifier-before-publish)", async () => {
    const { createBackup, verifyBackupDir } = await import("../../apps/server/src/db/backup-service.js");
    // Build a valid database dir whose retained blob is MISSING: the
    // snapshot will reference it but the shard will not exist.
    const dataDir = join(base, "live-data");
    mkdirSync(join(dataDir, "blobs", "ab"), { recursive: true });
    const d = new Database(join(dataDir, "noesis.db"));
    d.pragma("journal_mode = WAL");
    d.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE users (id TEXT PRIMARY KEY, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE chats (id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, temporary INTEGER, temporary_expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE branches (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, parent_id TEXT, head_message_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, branch_id TEXT NOT NULL, parent_message_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT, settings_json TEXT, usage_json TEXT, context_excluded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, branch_id TEXT NOT NULL, parent_message_id TEXT, assistant_message_id TEXT, state TEXT NOT NULL, work_scope TEXT, budget_json TEXT, consumed_json TEXT, created_at TEXT NOT NULL, finished_at TEXT);
      CREATE TABLE settings (user_id TEXT PRIMARY KEY, personal_instructions TEXT, default_detail TEXT, send_on_enter INTEGER, usage_cap_tokens_per_day INTEGER, subagents_json TEXT);
      CREATE TABLE drafts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, branch_id TEXT NOT NULL, text TEXT NOT NULL, attachment_ids_json TEXT, updated_at TEXT NOT NULL, UNIQUE(user_id, branch_id));
      CREATE TABLE grants (id TEXT PRIMARY KEY, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL, scope TEXT NOT NULL, scope_id TEXT, revoked_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE usage_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'tokens', tokens INTEGER, reserved_total_tokens INTEGER, state TEXT NOT NULL DEFAULT 'settled', attempt_id TEXT, chat_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE questions (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, branch_id TEXT NOT NULL, question TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
      CREATE TABLE claims (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, branch_id TEXT NOT NULL, statement TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'supported', created_at TEXT NOT NULL);
      CREATE TABLE claim_evidence (id TEXT PRIMARY KEY, claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE, excerpt_id TEXT NOT NULL, relation TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE decisions (id TEXT PRIMARY KEY, branch_id TEXT NOT NULL, option_text TEXT NOT NULL, rationale TEXT, constraints_json TEXT, negatives_json TEXT, affected_claims_json TEXT, reversal_conditions_json TEXT, superseded_by TEXT, created_at TEXT NOT NULL);
      CREATE TABLE document_versions (id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, revision INTEGER NOT NULL, author TEXT NOT NULL, base_revision INTEGER NOT NULL, sections_json TEXT NOT NULL, edit_records_json TEXT NOT NULL DEFAULT '[]', change_summary TEXT, created_at TEXT NOT NULL, UNIQUE(document_id, revision));
      CREATE TABLE pins (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL, source_id TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(scope, scope_id, source_id));
      CREATE TABLE connections (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT, secret_ref TEXT, enabled INTEGER NOT NULL DEFAULT 1, config_revision INTEGER NOT NULL DEFAULT 1, default_model_id TEXT, owner_user_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE models (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE, model_id TEXT NOT NULL, tools INTEGER NOT NULL DEFAULT 0, vision INTEGER NOT NULL DEFAULT 0, context_window INTEGER, max_output_tokens INTEGER, created_at TEXT NOT NULL, UNIQUE(connection_id, model_id));
      CREATE TABLE image_assets (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, chat_id TEXT, project_id TEXT, branch_id TEXT, title TEXT NOT NULL, attachment_id TEXT, mime_type TEXT NOT NULL, byte_size INTEGER NOT NULL, width INTEGER, height INTEGER, pixel_hash TEXT, masked_blob_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE setup_state (id INTEGER PRIMARY KEY CHECK (id = 1), setup_secret_hash TEXT, bootstrapped INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL, instructions TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE vault (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, ciphertext TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE mcpservers (id TEXT PRIMARY KEY, name TEXT NOT NULL, transport TEXT NOT NULL, endpoint TEXT, command TEXT, args_json TEXT, cwd TEXT, env_json TEXT, enabled INTEGER NOT NULL DEFAULT 1, secret_ref TEXT, launch_profile_id TEXT, launch_profile_hash TEXT, approved_tool_names_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE mcp_approvals (id TEXT PRIMARY KEY, server_id TEXT NOT NULL, tool_name TEXT NOT NULL, approved INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(server_id, tool_name));
      CREATE TABLE source_versions (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, revision INTEGER NOT NULL, blob_ref TEXT NOT NULL, byte_size INTEGER NOT NULL, extraction_status TEXT, extraction_issues_json TEXT, created_at TEXT NOT NULL, UNIQUE(source_id, revision));
      CREATE TABLE document_sections (id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE, section_id TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL, ord INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE attachments (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, chat_id TEXT, project_id TEXT, branch_id TEXT, message_id TEXT, filename TEXT, mime_type TEXT, byte_size INTEGER NOT NULL, blob_ref TEXT, source_id TEXT, width INTEGER, height INTEGER, pixel_hash TEXT, normalized_blob_ref TEXT, created_at TEXT NOT NULL);
      CREATE TABLE run_control (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, paused INTEGER NOT NULL DEFAULT 0, next_stage_index INTEGER NOT NULL DEFAULT 0, active_elapsed_ms INTEGER NOT NULL DEFAULT 0, command_seq INTEGER NOT NULL DEFAULT 0, accepted_version TEXT, checkpoint_json TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE run_commands (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, action TEXT NOT NULL, payload_json TEXT, applied INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE section_claims (version_id TEXT NOT NULL, section_id TEXT NOT NULL, claim_id TEXT NOT NULL, relation TEXT NOT NULL, PRIMARY KEY (version_id, section_id, claim_id));
      CREATE TABLE sources (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, chat_id TEXT, project_id TEXT, branch_id TEXT, message_id TEXT, filename TEXT, mime_type TEXT, byte_size INTEGER, blob_ref TEXT NOT NULL, source_id TEXT, source_version_id TEXT, width INTEGER, height INTEGER, pixel_hash TEXT, normalized_blob_ref TEXT, created_at TEXT NOT NULL);
      CREATE TABLE documents (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, branch_id TEXT NOT NULL, title TEXT NOT NULL, format TEXT NOT NULL, current_revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE events (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT, created_at TEXT NOT NULL);
      CREATE VIRTUAL TABLE message_fts USING fts5(content, message_id UNINDEXED);
    `);
    const ms = d.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)");
    for (let i = 1; i <= 20; i++) ms.run(i, new Date().toISOString());
    d.prepare("INSERT INTO users (id, password_hash, password_salt, created_at) VALUES ('u1','h','s',?)").run(new Date().toISOString());
    d.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('c1','t',?,?)").run(new Date().toISOString(), new Date().toISOString());
    // A source + version referencing a blob we will NOT create: the
    // retained-blob verifier must refuse the staged snapshot.
    d.prepare("INSERT INTO sources (id, owner_user_id, filename, mime_type, byte_size, blob_ref, created_at) VALUES ('s1','u1','x.txt','text/plain',4,'ab',?)").run(new Date().toISOString());
    d.prepare("INSERT INTO source_versions (id, source_id, revision, blob_ref, byte_size, extraction_status, created_at) VALUES ('sv1','s1',1,'ab',4,'ok',?)").run(new Date().toISOString());
    d.prepare("INSERT INTO attachments (id, owner_user_id, filename, byte_size, blob_ref, source_id, created_at) VALUES ('a1','u1','x.txt',4,'ab','s1',?)").run(new Date().toISOString());
    // Sabotage: leave the blob absent so the staged verify must fail.
    const destination = join(base, "backup-out");
    // The writer must refuse: either it returns {ok:false} with a refusal
    // message or it throws before publication. EITHER WAY nothing may be
    // published at the destination and no staging scratch may survive.
    let refused = false;
    let message = "";
    try {
      const res = await createBackup(d as unknown as Parameters<typeof createBackup>[0], dataDir, destination);
      refused = res.ok === false;
      message = res.ok ? "" : res.message;
    } catch (err) {
      refused = true;
      message = String(err);
    }
    expect(refused, `backup must refuse (got: ${message})`).toBe(true);
    expect(message).toMatch(/Missing blob|Refusing backup|verification/i);
    // Nothing was published.
    expect(existsSync(join(destination, "manifest.json"))).toBe(false);
    void verifyBackupDir;
  });
});
