/**
 * Unified backup service used by both the operator CLI and the HTTP API.
 *
 * A backup is built in a private staging directory and published atomically:
 * the destination directory only ever contains a complete, verified backup.
 * A failed operation leaves the previous good backup untouched.
 *
 * Sanitization derives from the SNAPSHOT, not the live database: temporary
 * chats and every dependent record (messages, branches, runs, attempts,
 * steps, events, drafts, attachments, sources, source_versions, excerpts,
 * questions, claims, claim_evidence, decisions, documents,
 * document_versions, pins, usage_ledger, FTS rows) are deleted from the
 * snapshot, which is then VACUUMed so deleted text does not survive in
 * unused pages. Retained blobs are computed solely from surviving records.
 */

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { sep } from "node:path";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SCHEMA_VERSION } from "./schema.js";

/**
 * P0-4 containment: an operator-supplied backup destination is resolved to
 * a single fixed location inside `backupRoot` and NOTHING else. The name
 * is a restricted token; traversal, absolute paths, symlinks and escapes
 * via realpath all refuse. Returns the resolved directory or a refusal.
 */
export function resolveBackupDestination(backupRoot: string, name: string): { ok: true; dir: string } | { ok: false; message: string } {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(name)) {
    return { ok: false, message: "Backup name must match [a-zA-Z0-9][a-zA-Z0-9._-]{0,119}" };
  }
  if (name.startsWith(".")) {
    return { ok: false, message: "Backup name may not start with a dot" };
  }
  // The ROOT itself must be a real directory, not a symlink: a planted
  // link at dataDir/backups would redirect every destination outside the
  // intended tree while the lexical startsWith check still "passes".
  try {
    const rootSt = lstatSync(backupRoot);
    if (rootSt.isSymbolicLink()) return { ok: false, message: "Backup root is a symbolic link; refusing" };
    if (!rootSt.isDirectory()) return { ok: false, message: "Backup root is not a directory" };
  } catch {
    // ENOENT: the root does not exist yet — createBackup's mkdir creates
    // it. No symlink can exist on a nonexistent path.
  }
  const dir = join(backupRoot, name);
  // Defense in depth: the joined path must stay inside the root even if
  // name somehow contained a separator after the regex (it cannot, but the
  // check documents intent and survives future regex edits).
  if (!dir.startsWith(backupRoot + sep) && dir !== backupRoot) {
    return { ok: false, message: "Backup destination escapes the backup root" };
  }
  // A pre-existing SYMLINK at the destination is never followed for
  // replacement: refusing costs nothing and defeats a planted link.
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return { ok: false, message: "Backup destination is a symbolic link; refusing" };
  } catch {
    // ENOENT: fine — createBackup will create it.
  }
  return { ok: true, dir };
}

/** Content digest of an in-memory buffer (blob verification). */
function sha256Buffer(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface BackupResult {
  ok: boolean;
  message: string;
  blobs?: number;
  messages?: number;
}

/** VACUUM the snapshot so deleted text leaves unused pages. */
function compactSnapshot(path: string): void {
  const db = new Database(path);
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
  } finally {
    db.close();
  }
}

function verifySnapshot(path: string): { ok: boolean; message: string } {
  const db = new Database(path, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") return { ok: false, message: `integrity_check: ${String(integrity)}` };
    const fk = db.pragma("foreign_key_check") as unknown[];
    if (fk.length > 0) return { ok: false, message: `foreign_key_check reported ${fk.length} violation(s)` };
    return { ok: true, message: "ok" };
  } finally {
    db.close();
  }
}

/**
 * Produce a sanitized, consistent snapshot of the live database at
 * `snapshotPath`. Returns the set of temporary chat IDs removed (for
 * diagnostics) and the surviving message count.
 */
export async function sanitizeSnapshot(
  live: Database.Database,
  snapshotPath: string,
): Promise<{ tempChatIds: string[]; messages: number }> {
  rmSync(snapshotPath, { force: true });
  rmSync(`${snapshotPath}-wal`, { force: true });
  rmSync(`${snapshotPath}-shm`, { force: true });
  // Consistent online snapshot; safe while writers are active.
  await live.backup(snapshotPath);

  const snap = new Database(snapshotPath);
  try {
    snap.pragma("journal_mode = DELETE");
    // Enable foreign keys BEFORE deleting temporary chats so ON DELETE CASCADE
    // removes all temporary branches, messages, runs, attachments, image_assets,
    // image_revisions, and image_selections atomically.
    snap.pragma("foreign_keys = ON");
    const tempChatIds = (snap.prepare("SELECT id FROM chats WHERE temporary = 1").all() as Array<{ id: string }>).map(
      (r) => r.id,
    );
    let messages = 0;
    if (tempChatIds.length > 0) {
      const ph = tempChatIds.map(() => "?").join(",");
      const tx = snap.transaction(() => {
        // ONE deletion policy for live and snapshot data: the snapshot must
        // discard exactly what live deleteChat discards (checks 4/5/6).
        // Branch pins resolve while the parent chat still exists.
        snap
          .prepare(`DELETE FROM pins WHERE scope = 'branch' AND scope_id IN (SELECT id FROM branches WHERE chat_id IN (${ph}))`)
          .run(...tempChatIds);
        snap
          .prepare(`DELETE FROM pins WHERE scope = 'chat' AND scope_id IN (${ph})`)
          .run(...tempChatIds);
        snap
          .prepare(`DELETE FROM memories WHERE scope = 'chat' AND scope_id IN (${ph})`)
          .run(...tempChatIds);
        // Aggregate accounting is deliberately RETAINED (live parity): the
        // ledger's run linkage detaches, rows and totals survive (check 6).
        snap
          .prepare(`UPDATE usage_ledger SET run_id = NULL WHERE run_id IN (SELECT id FROM runs WHERE chat_id IN (${ph}))`)
          .run(...tempChatIds);
        snap
          .prepare(`DELETE FROM drafts WHERE branch_id IN (SELECT id FROM branches WHERE chat_id IN (${ph}))`)
          .run(...tempChatIds);
        // document_versions.origin_run_id is ON DELETE RESTRICT — cascade
        // order can hit runs before documents, so detach provenance first
        // (live deleteChat parity).
        snap
          .prepare(`UPDATE document_versions SET origin_run_id = NULL WHERE document_id IN (SELECT id FROM documents WHERE chat_id IN (${ph}))`)
          .run(...tempChatIds);
        // Deleting chats cascades branches, messages, runs (with attempts,
        // steps, events), attachments, documents, sources, questions, claims
        // and decisions through their FK chains.
        snap.prepare(`DELETE FROM chats WHERE id IN (${ph})`).run(...tempChatIds);
        // FTS rows must match surviving messages exactly.
        snap.prepare("DELETE FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)").run();
      });
      tx();
    } else {
      // Even without temporary chats, FTS and messages must be consistent.
      snap.prepare("DELETE FROM message_fts WHERE message_id NOT IN (SELECT id FROM messages)").run();
    }

    // Orphaned drafts must not survive sanitization even when their branch
    // was already gone at snapshot time (old-schema snapshots without the
    // drafts FK): a purged conversation leaves no unsent prompt behind.
    snap.prepare("DELETE FROM drafts WHERE branch_id NOT IN (SELECT id FROM branches)").run();

    // Default sanitization (P0 A4): sessions never travel in a snapshot. A
    // PENDING setup_state row (bootstrapped = 0, a half-finished first
    // launch) is dropped, but a COMPLETED one is preserved: the probe showed
    // a restored instance reporting bootstrapped=false while the owner
    // verifier still worked — an incoherent auth state where /setup would
    // offer to create a second owner. Stored provider/MCP credentials are
    // stripped and
    // credential-dependent connections start disabled until reconfigured on
    // restore. The owner account verifier is PRESERVED so local sign-in
    // keeps working. The master key never enters a backup: it lives outside
    // the data directory by contract.
    const sanitized = snap.transaction(() => {
      const hasSessions = snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
      if (hasSessions) snap.prepare("DELETE FROM sessions").run();
      // PATs are bearer credentials: a sanitized snapshot that preserved
      // them would hand every previously issued npat_ token to whoever
      // holds the backup file. Same contract as sessions.
      const hasApiTokens = snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'api_tokens'").get();
      if (hasApiTokens) snap.prepare("DELETE FROM api_tokens").run();
      // Service-principal tokens are machine bearer credentials with the
      // same leak profile as PATs: the digest must not travel in a backup.
      // Rows are soft-revoked rather than deleted so FK provenance on
      // project_bindings and reconciliation_receipts survives
      // foreign_key_check — matching the api_tokens/sessions contract.
      const hasServicePrincipals = snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'service_principals'").get();
      if (hasServicePrincipals) {
        // token_hash is UNIQUE: each revoked row gets its own sentinel so
        // multiple principals never collide on one value.
        snap.prepare(
          "UPDATE service_principals SET token_hash = 'sanitized:' || id, revoked_at = COALESCE(revoked_at, ?)",
        ).run(new Date().toISOString());
      }
      const hasSetup = snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'setup_state'").get();
      if (hasSetup) snap.prepare("DELETE FROM setup_state WHERE bootstrapped = 0").run();
      snap.prepare("UPDATE connections SET secret_ref = NULL").run();
      snap.prepare("UPDATE mcpservers SET secret_ref = NULL").run();
      // OAuth state (tokens, client registrations, secret references) is a
      // credential: it must not travel in a snapshot any more than a
      // connection secret does (probe: non-null oauth columns { metadata: 1,
      // refs: 1 } in the restored DB). Servers keep their identity and
      // approval records; they simply require reauthorization after restore.
      const hasOAuth = snap
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='mcpservers'")
        .get() as { n: number };
      if (hasOAuth.n > 0) {
        const cols = (snap.prepare("PRAGMA table_info(mcpservers)").all() as Array<{ name: string }>).map((c) => c.name);
        if (cols.includes("oauth_json")) snap.prepare("UPDATE mcpservers SET oauth_json = NULL").run();
        if (cols.includes("oauth_secret_ref")) snap.prepare("UPDATE mcpservers SET oauth_secret_ref = NULL").run();
      }
      snap.prepare("UPDATE connections SET enabled = 0").run();
    });
    sanitized();

    messages = (snap.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
    snap.pragma("foreign_keys = ON");
    snap.close();
    compactSnapshot(snapshotPath);
    const verdict = verifySnapshot(snapshotPath);
    if (!verdict.ok) throw new Error(`Snapshot verification failed: ${verdict.message}`);
    return { tempChatIds, messages };
  } catch (err) {
    try {
      snap.close();
    } catch {
      // already closed
    }
    rmSync(snapshotPath, { force: true });
    throw err;
  }
}

/** Blobs referenced by surviving authorized records in the snapshot. */
export function retainedBlobHashes(snapshotPath: string): Set<string> {
  return retainedBlobHashesFromDbFile(snapshotPath);
}

/** Copy the retained blobs into the sharded layout restore consumes. */
export function copyRetainedBlobs(
  blobRoot: string,
  hashes: Set<string>,
  destRoot: string,
): { copied: number; missing: string[] } {
  const dest = join(destRoot, "blobs");
  mkdirSync(dest, { recursive: true });
  let copied = 0;
  const missing: string[] = [];
  for (const hash of hashes) {
    const src = join(blobRoot, "blobs", hash.slice(0, 2), hash);
    if (!existsSync(src)) {
      missing.push(hash);
      continue;
    }
    const dir = join(dest, hash.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    copyFileSync(src, join(dir, hash));
    copied += 1;
  }
  return { copied, missing };
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Write a complete backup into `destination` atomically. Builds in a private
 * sibling staging directory, verifies hashes, integrity and foreign keys,
 * then renames it into place. A failure preserves the previous backup.
 */
export async function createBackup(
  live: Database.Database,
  dataDir: string,
  destination: string,
): Promise<BackupResult> {
  // Build in a private sibling directory so publish is a same-filesystem
  // rename and a crashed build never touches the destination.
  const parent = join(destination, "..");
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".noesis-backup-"));
  try {
    const snapshotPath = join(staging, "noesis.db");
    const { tempChatIds, messages } = await sanitizeSnapshot(live, snapshotPath);

    // Verify the snapshot hash before blob copy, and again at the end.
    const dbHashBefore = sha256File(snapshotPath);
    const hashes = retainedBlobHashes(snapshotPath);
    const blobs = copyRetainedBlobs(join(dataDir, "storage"), hashes, staging);
    if (blobs.missing.length > 0) {
      throw new Error(`Missing blob content for ${blobs.missing.length} retained reference(s)`);
    }

    // Verify every copied blob hashes to its content address.
    for (const hash of hashes) {
      const p = join(staging, "blobs", hash.slice(0, 2), hash);
      if (!existsSync(p) || sha256File(p) !== hash) {
        throw new Error(`Blob verification failed for ${hash}`);
      }
    }

    // Manifest records the snapshot digest so restore can detect corruption.
    writeFileSync(
      join(staging, "manifest.json"),
      JSON.stringify(
        {
          version: BACKUP_MANIFEST_VERSION,
          createdAt: new Date().toISOString(),
          database: "noesis.db",
          databaseSha256: dbHashBefore,
          schemaVersion: SCHEMA_VERSION,
          blobs: hashes.size,
          excludedTemporaryChats: tempChatIds.length,
          messages,
          note: "Master key is not included. Keep it separate to restore encrypted secrets.",
        },
        null,
        2,
      ),
    );

    const finalDbHash = sha256File(snapshotPath);
    if (finalDbHash !== dbHashBefore) throw new Error("Snapshot changed during backup");

    // §R12: the writer must never publish a snapshot that its own restore
    // path would refuse. Run the full read-only verifier against the STAGED
    // copy (manifest + database digest + integrity + FK + retained blobs)
    // before any rename. A refusal preserves the previous generation and
    // leaves no staging scratch behind.
    const stagedVerify = verifyBackupDir(staging);
    if (!stagedVerify.ok) {
      rmSync(staging, { recursive: true, force: true });
      return {
        ok: false,
        message: `Refusing backup: the staged snapshot fails verification (${stagedVerify.message}). No dataset was replaced.`,
      };
    }

    // Publish atomically. A mixed destination (valid backup + foreign
    // entries like notes.txt) is REFUSED — a prior design silently replaced
    // the directory and destroyed the note (check 1). Only a complete,
    // verified prior generation may be replaced, it is retired first, and a
    // failed publish rolls it back WITHOUT deleting it in the failure path
    // (rollback failure preserves the retired generation and reports it).
    if (existsSync(destination)) {
      const looksLikeUs = validatePriorGeneration(destination);
      if (!looksLikeUs.ok) {
        // A refusal must leave NO staging scratch behind (check 3): the
        // throw path cleans up, but an early return would not.
        rmSync(staging, { recursive: true, force: true });
        return { ok: false, message: `Refusing backup: ${looksLikeUs.message}` };
      }
      const retired = `${destination}.retired-${process.pid}-${Date.now()}`;
      renameSync(destination, retired);
      try {
        renameSync(staging, destination);
      } catch (err) {
        // Rollback failure must NOT delete the retired generation: report
        // the recovery path instead of destroying the last good dataset.
        try {
          renameSync(retired, destination);
        } catch (rollbackErr) {
          return {
            ok: false,
            message: `Publish failed (${String(err)}) AND rollback failed (${String(rollbackErr)}); the previous generation is preserved at ${retired}. Restore it manually before retrying.`,
          };
        }
        throw err;
      }
      // Publish succeeded: the retired generation is now redundant. Removal
      // happens ONLY here, never in a finally that a failure path shares.
      rmSync(retired, { recursive: true, force: true });
    } else {
      renameSync(staging, destination);
    }
    return { ok: true, message: `Backup completed to ${destination}`, blobs: hashes.size, messages };
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, message: String(err) };
  }
}

/**
 * A destination may only be replaced when it is EXACTLY a complete Noesis
 * backup generation: managed entries only (noesis.db, manifest.json, blobs/
 * with valid hex shards at depth 2), the verifier passing, and no unknown
 * file at any depth. Unknown entries, links or unreadable paths refuse.
 */
function validatePriorGeneration(dir: string): { ok: true } | { ok: false; message: string } {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    return { ok: false, message: `destination is not readable: ${String(err)}` };
  }
  const managed = new Set(["noesis.db", "manifest.json", "blobs"]);
  for (const name of entries) {
    if (!managed.has(name)) {
      return { ok: false, message: `destination contains an unmanaged entry ("${name}"); a mixed directory is never replaced` };
    }
    const p = join(dir, name);
    // lstat: a planted symlink in a prior generation must REFUSE, not be
    // followed into whatever it points at (statSync followed links).
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return { ok: false, message: `destination entry "${name}" is a symbolic link; refusing` };
    }
  }
  if (!entries.includes("noesis.db") || !entries.includes("manifest.json")) {
    return { ok: false, message: "destination lacks a complete prior backup (noesis.db + manifest.json)" };
  }
  const blobDir = join(dir, "blobs");
  if (entries.includes("blobs")) {
    if (!statSync(blobDir).isDirectory()) return { ok: false, message: "blobs is not a directory" };
    for (const prefix of readdirSync(blobDir)) {
      if (!/^[0-9a-f]{2}$/.test(prefix)) {
        return { ok: false, message: `unexpected blob shard directory "${prefix}"` };
      }
      for (const shard of readdirSync(join(blobDir, prefix))) {
        if (!/^[0-9a-f]{64}$/.test(shard)) {
          return { ok: false, message: `unexpected blob shard entry "${prefix}/${shard}"` };
        }
      }
    }
  }
  const verdict = verifyBackupDir(dir);
  if (!verdict.ok) return { ok: false, message: `prior generation failed verification: ${verdict.message}` };
  return { ok: true };
}

/** Supported backup manifest version. */
export const BACKUP_MANIFEST_VERSION = 1;

export interface BackupManifest {
  version: number;
  createdAt: string;
  database: string;
  databaseSha256: string;
  schemaVersion: number;
  blobs: number;
  excludedTemporaryChats: number;
  messages: number;
  note?: string;
}

export interface BackupVerification {
  ok: boolean;
  message: string;
  manifest?: BackupManifest;
  blobHashes?: Set<string>;
}

/**
 * Single read-only verifier for backup and restore. Validates the versioned
 * manifest (digest, supported schema, counts), SQLite integrity and foreign
 * keys, required tables, migration range, and every retained blob shard
 * against the manifest counts. Directory read errors are never swallowed:
 * a missing or unreadable shard fails the backup explicitly.
 */
export function verifyBackupDir(sourceDir: string): BackupVerification {
  const manifestPath = join(sourceDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return { ok: false, message: "Backup manifest missing (manifest.json)" };
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
  } catch (err) {
    return { ok: false, message: `Backup manifest unreadable: ${String(err)}` };
  }
  if (typeof manifest.version !== "number" || manifest.version > BACKUP_MANIFEST_VERSION) {
    return { ok: false, message: `Unsupported backup manifest version: ${String(manifest.version)}` };
  }
  if (!manifest.databaseSha256 || typeof manifest.databaseSha256 !== "string") {
    return { ok: false, message: "Backup manifest lacks databaseSha256" };
  }
  // Manifest DB filename is a fixed constant for the supported version —
  // accepting arbitrary relative paths let a crafted manifest point the
  // verifier at ANY file on disk (traversal/information disclosure).
  if (manifest.database !== "noesis.db") {
    return { ok: false, message: `Unsupported backup manifest database filename: ${String(manifest.database)}` };
  }
  const sourceDb = join(sourceDir, "noesis.db");
  if (!existsSync(sourceDb)) return { ok: false, message: `Backup database missing: ${sourceDb}` };
  const actualHash = sha256File(sourceDb);
  if (actualHash !== manifest.databaseSha256) {
    return { ok: false, message: "Backup database hash does not match its manifest" };
  }

  const db = new Database(sourceDb, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") return { ok: false, message: `Backup failed integrity check: ${String(integrity)}` };
    const fk = db.pragma("foreign_key_check") as unknown[];
    if (fk.length > 0) return { ok: false, message: `Backup failed foreign_key_check (${fk.length} violations)` };
    const hasCore = db
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('chats','messages','users','runs','schema_migrations')")
      .get() as { n: number };
    if (hasCore.n < 5) return { ok: false, message: "Backup schema is not a Noesis database (core tables missing)" };
    const versionRow = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
    const backupVersion = versionRow.v ?? 0;
    if (backupVersion > SCHEMA_VERSION) {
      return {
        ok: false,
        message: `Backup schema version ${backupVersion} is newer than this build (${SCHEMA_VERSION}). Refusing to restore.`,
      };
    }
    manifest.schemaVersion = backupVersion;
    // Every retained blob shard must exist and hash to its address; a shard
    // count mismatch with the manifest also fails.
    const hashes = retainedBlobHashesFromDb(db);
    if (typeof manifest.blobs === "number" && hashes.size !== manifest.blobs) {
      return {
        ok: false,
        message: `Manifest blob count ${manifest.blobs} does not match retained references (${hashes.size})`,
      };
    }
    for (const hash of hashes) {
      if (!/^[0-9a-f]{64}$/.test(hash)) {
        return { ok: false, message: `Malformed blob address in backup: ${hash.slice(0, 12)}…` };
      }
      const p = join(sourceDir, "blobs", hash.slice(0, 2), hash);
      let data: Buffer;
      try {
        data = readFileSync(p);
      } catch (err) {
        return { ok: false, message: `Backup blob missing or unreadable (${hash.slice(0, 12)}…): ${String(err)}` };
      }
      if (sha256Buffer(data) !== hash) {
        return { ok: false, message: `Backup blob corrupt: ${hash.slice(0, 12)}…` };
      }
    }
    return { ok: true, message: "ok", manifest, blobHashes: hashes };
  } finally {
    db.close();
  }
}

/** Read retained blob hashes from the snapshot DB (must exist before staging). */
function retainedBlobHashesFromDbFile(snapshotPath: string): Set<string> {
  const snap = new Database(snapshotPath, { readonly: true, fileMustExist: true });
  try {
    return retainedBlobHashesFromDb(snap);
  } finally {
    snap.close();
  }
}

function retainedBlobHashesFromDb(snap: Database.Database): Set<string> {
  const hashes = new Set<string>();
  const hasTable = (name: string): boolean =>
    Boolean(snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  const hasColumn = (table: string, col: string): boolean =>
    (snap.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col);

  for (const row of snap
    .prepare("SELECT blob_ref AS h FROM source_versions WHERE blob_ref IS NOT NULL")
    .all() as Array<{ h: string }>) {
    hashes.add(row.h);
  }
  for (const row of snap
    .prepare(
      `SELECT sv.blob_ref AS h FROM attachments a
       JOIN source_versions sv ON sv.source_id = a.source_id
       WHERE a.source_id IS NOT NULL AND sv.blob_ref IS NOT NULL`,
    )
    .all() as Array<{ h: string }>) {
    hashes.add(row.h);
  }
  for (const row of snap
    .prepare("SELECT blob_ref AS h FROM attachments WHERE source_id IS NULL AND blob_ref IS NOT NULL")
    .all() as Array<{ h: string }>) {
    hashes.add(row.h);
  }
  if (hasColumn("attachments", "normalized_blob_ref")) {
    for (const row of snap
      .prepare("SELECT normalized_blob_ref AS h FROM attachments WHERE normalized_blob_ref IS NOT NULL")
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
  }
  if (hasTable("image_revisions")) {
    for (const row of snap
      .prepare("SELECT blob_ref AS h FROM image_revisions WHERE blob_ref IS NOT NULL")
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
    for (const row of snap
      .prepare("SELECT mask_blob_ref AS h FROM image_revisions WHERE mask_blob_ref IS NOT NULL")
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
  }
  if (hasTable("image_selections")) {
    for (const row of snap
      .prepare("SELECT mask_blob_ref AS h FROM image_selections WHERE mask_blob_ref IS NOT NULL")
      .all() as Array<{ h: string }>) {
      hashes.add(row.h);
    }
  }
  return hashes;
}

/** List every file under a directory tree, relative paths included. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

export interface RestoreResult {
  ok: boolean;
  message: string;
}

/**
 * Restore a verified backup into a TARGET that no live process is serving.
 *
 * The single restore implementation: verify the backup (manifest digest,
 * schema range, integrity, foreign keys, every retained blob shard), stage
 * the entire data tree in a private sibling of the target on the target
 * filesystem, migrate the staged copy if needed, recheck, then publish into
 * a NEW empty target directory. Existing occupied targets are refused — a
 * restore never replaces data that another process may hold open.
 *
 * Returns the staged tree; the CLI reopens and rechecks before publishing.
 * Every failure leaves the target and the backup untouched.
 */
export async function stageRestore(
  sourceDir: string,
  targetDir: string,
): Promise<{ ok: false; message: string } | { ok: true; staged: string; blobHashes: Set<string>; schemaVersion: number }> {
  // Refuse occupied targets: restore publishes into a new empty directory.
  if (existsSync(join(targetDir, "noesis.db"))) {
    return { ok: false, message: `Target already contains a database: ${targetDir}. Choose an empty target directory.` };
  }
  // Refuse restoring a directory into itself or a parent/child overlap.
  const resolvedSource = join(sourceDir, "noesis.db");
  const resolvedTarget = join(targetDir, "noesis.db");
  if (resolvedSource === resolvedTarget) {
    return { ok: false, message: "Source and target refer to the same database" };
  }

  const verify = verifyBackupDir(sourceDir);
  if (!verify.ok || !verify.manifest || !verify.blobHashes) {
    return { ok: false, message: verify.message };
  }

  const staging = mkdtempSync(join(targetDir, "..", ".noesis-restore-"));
  try {
    // Stage the entire data tree: database + blobs, nothing else is trusted.
    mkdirSync(join(staging, "storage"), { recursive: true });
    copyFileSync(resolvedSource, join(staging, "noesis.db"));

    const stagedBlobs = join(staging, "storage", "blobs");
    for (const hash of verify.blobHashes) {
      const dir = join(stagedBlobs, hash.slice(0, 2));
      mkdirSync(dir, { recursive: true });
      copyFileSync(join(sourceDir, "blobs", hash.slice(0, 2), hash), join(dir, hash));
    }

    // Recheck the staged copy: integrity + foreign keys on the staged file.
    const stagedPath = join(staging, "noesis.db");
    const stagedCheck = new Database(stagedPath, { readonly: true, fileMustExist: true });
    try {
      if ((stagedCheck.pragma("integrity_check", { simple: true })) !== "ok") {
        return { ok: false, message: "Staged copy failed integrity check" };
      }
      const fk = stagedCheck.pragma("foreign_key_check") as unknown[];
      if (fk.length > 0) return { ok: false, message: `Staged copy failed foreign_key_check (${fk.length} violations)` };
    } finally {
      stagedCheck.close();
    }

    // Migrate the staged copy forward if the backup is older. A migration
    // failure leaves the staging directory for inspection and the target
    // untouched.
    const { openDatabase, runMigrations } = await import("./schema.js");
    const { db: stagedDb } = openDatabase(stagedPath);
    try {
      runMigrations(stagedDb);
    } catch (err) {
      stagedDb.close();
      return { ok: false, message: `Staged migration failed: ${String(err)}` };
    }
    stagedDb.close();

    return { ok: true, staged: staging, blobHashes: verify.blobHashes, schemaVersion: verify.manifest.schemaVersion ?? 0 };
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, message: `Restore staging failed: ${String(err)}` };
  }
}

/**
 * Publish the staged, rechecked tree into the target. The target must be
 * absent or empty; the rename happens DIRECTLY on the same filesystem and
 * a late occupancy (a file added while staging, check 2) makes the rename
 * fail on Linux where a nonempty directory cannot be replaced — the
 * foreign file is preserved, no database is published, exit is nonzero.
 * A pre-created EMPTY target still succeeds.
 */
export function publishRestore(stagedDir: string, targetDir: string): { ok: false; message: string } | { ok: true } {
  if (existsSync(targetDir)) {
    const entries = readdirSync(targetDir);
    if (entries.length > 0) {
      return {
        ok: false,
        message: `Refusing restore: target gained content during staging: ${targetDir}. Nothing was published; the target was not modified or deleted.`,
      };
    }
  }
  try {
    // Direct rename onto the target: Linux refuses to replace a nonempty
    // directory, so late occupancy fails here instead of destroying files.
    renameSync(stagedDir, targetDir);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      message: `Refusing restore: publish failed without touching the target: ${String(err)}. If the target is occupied, remove the staged copy and retry into an empty target.`,
    };
  }
}
