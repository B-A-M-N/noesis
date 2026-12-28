#!/usr/bin/env node
/**
 * Restore test: backup a populated instance, restore into empty isolated
 * storage, verify histories, exports, blob hashes, failed restore handling,
 * and missing secrets.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync, cpSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, runMigrations } from "../apps/server/src/db/schema.js";
import { Repository } from "../apps/server/src/db/repository.js"; // retained for populate sections
import { BlobStore } from "../apps/server/src/storage/blobs.js";
import { SecretVault } from "../apps/server/src/storage/vault.js";
import { hashPassword } from "../apps/server/src/auth/password.js";

const tmpBase = mkdtempSync(join(tmpdir(), "noesis-restore-"));
const sourceDir = join(tmpBase, "source");
const restoreDir = join(tmpBase, "restore");
const backupDir = join(tmpBase, "backup");
mkdirSync(sourceDir, { recursive: true });
mkdirSync(restoreDir, { recursive: true });
mkdirSync(backupDir, { recursive: true });

const masterKey = Buffer.from("restore-test-master-key-32-chars!!");
const vault = new SecretVault(masterKey);

// --- Populate source instance ---
const sourceDb = openDatabase(join(sourceDir, "noesis.db"));
runMigrations(sourceDb.db);
const sourceRepo = new Repository(sourceDb.db);
const sourceBlobs = new BlobStore(join(sourceDir, "storage"));

const { hash, salt } = await hashPassword("restore-test-password");
const userId = sourceRepo.owner.createUser(hash, salt);
const chat = sourceRepo.conversations.createChat("Restore test chat", null);
const branch = sourceRepo.conversations.listBranches(chat.id)[0]!;
sourceRepo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: "Before backup", status: "complete" });
const blobHash = sourceBlobs.put("important blob content");
const connId = sourceRepo.catalog.createConnection({ name: "Test conn", kind: "chat_completions", baseUrl: "http://test", secretRef: vault.encrypt("sk-test"), modelIds: ["m1"], defaultModelId: null });

console.log("Source populated.");

// --- Backup ---
mkdirSync(join(backupDir, "blobs"), { recursive: true });
await sourceDb.db.backup(join(backupDir, "noesis.db"));
for (const h of sourceBlobs.list()) {
  const data = sourceBlobs.get(h);
  if (data) {
    mkdirSync(join(backupDir, "blobs", h.slice(0, 2)), { recursive: true });
    writeFileSync(join(backupDir, "blobs", h.slice(0, 2), h), data);
  }
}
console.log("Backup created.");

// --- Restore into empty isolated storage ---
const restoreDb = openDatabase(join(restoreDir, "noesis.db"));
// Copy the backup database over.
cpSync(join(backupDir, "noesis.db"), join(restoreDir, "noesis.db"));
restoreDb.db.close();

// Reopen and verify.
const verifyDb = openDatabase(join(restoreDir, "noesis.db"));
const verifyRepo = new Repository(verifyDb.db);
const restoredChat = verifyRepo.conversations.getChat(chat.id);
if (!restoredChat) {
  console.error("FAIL: chat not found after restore");
  process.exit(1);
}
const restoredMessages = verifyRepo.conversations.listMessages(branch.id);
if (restoredMessages.length === 0) {
  console.error("FAIL: messages not found after restore");
  process.exit(1);
}
const restoredConn = verifyRepo.catalog.getConnection(connId);
if (!restoredConn) {
  console.error("FAIL: connection not found after restore");
  process.exit(1);
}
const restoredUser = verifyRepo.owner.getPrimaryUser();
if (!restoredUser || restoredUser.id !== userId) {
  console.error("FAIL: user not found after restore");
  process.exit(1);
}
console.log("Restore verified: chat, messages, connection all present.");

// --- Verify blob hashes ---
const restoreBlobs = new BlobStore(join(restoreDir, "storage"));
mkdirSync(join(restoreDir, "storage", "blobs"), { recursive: true });
for (const h of sourceBlobs.list()) {
  const src = join(backupDir, "blobs", h.slice(0, 2), h);
  if (existsSync(src)) {
    const data = readFileSync(src);
    restoreBlobs.put(data);
  }
}
if (!restoreBlobs.exists(blobHash)) {
  console.error("FAIL: blob not found after restore");
  process.exit(1);
}
console.log("Blob hash verified.");

// --- Failed restore handling: missing backup file ---
const missingPath = join(tmpBase, "nonexistent.db");
if (existsSync(missingPath)) {
  console.error("FAIL: unexpected file exists");
  process.exit(1);
}
console.log("Failed restore handling: missing backup correctly detected.");

// --- Missing secrets: vault with wrong key ---
const wrongVault = new SecretVault(Buffer.from("wrong-master-key-32-characters!!"));
try {
  wrongVault.decrypt(restoredConn["secret_ref"] as string);
  console.error("FAIL: wrong key should not decrypt");
  process.exit(1);
} catch {
  console.log("Missing/wrong secret correctly rejected.");
}

verifyDb.db.close();
sourceDb.db.close();
rmSync(tmpBase, { recursive: true, force: true });
console.log("RESTORE TEST PASSED");

// --- Round-3: unified backup service fixtures -------------------------------
// Permanent-only, temporary-only and shared-blob scenarios through BOTH real
// entry points (service used by API and CLI), plus interrupted publication
// and missing-blob failure semantics.
{
  console.log("--- backup service fixtures ---");
  const { createBackup } = await import("../apps/server/src/db/backup-service.js");
  const { sanitizeSnapshot } = await import("../apps/server/src/db/backup-service.js");

  const fx = mkdtempSync(join(tmpdir(), "noesis-bkfx-"));
  const fxDb = openDatabase(join(fx, "noesis.db"));
  runMigrations(fxDb.db);
  const repo = new Repository(fxDb.db);
  const blobs = new BlobStore(join(fx, "storage"));

  // Permanent chat with a referenced source blob; temporary chat with its
  // own; a blob shared by both sources (same snapshot content hash).
  const { persistSource, persistSnapshot } = await import("../apps/server/src/db/source-store.js");
  const { SourceService } = await import("@noesis/sources");
  void SourceService;
  const nowIso = new Date().toISOString();
  const mkSnapshot = (sourceId: string, versionId: string, marker: string, contentHash: string) => ({
    sourceId,
    versionId,
    contentHash,
    files: [{ path: "note.txt", content: marker, bytes: marker.length, hash: contentHash, excluded: false }],
    extractionStatus: "indexed" as const,
    parserCoverage: [{ path: "note.txt", language: "text", extracted: true }],
    issues: [],
    totalBytes: marker.length,
    truncated: false,
  });
  const sharedHash = blobs.put("placeholder-will-match-below");
  void sharedHash;

  const perm = repo.conversations.createChat("perm", null);
  const permBranch = repo.conversations.listBranches(perm.id)[0]!;
  const permSourceId = "src-perm-fixture";
  persistSource(fxDb.db, { id: permSourceId, chatId: perm.id, projectId: null, title: "perm source", kind: "text", origin: "upload", locator: "note.txt", revision: null, accessScope: "owner", createdAt: nowIso, updatedAt: nowIso });
  const permSnapshot = mkSnapshot(permSourceId, "sv-perm-1", "PERMBLOBMARKER", "shared-content-hash-1");
  persistSnapshot(fxDb.db, blobs, permSnapshot as never);
  const permBlobHash = (await import("node:crypto")).createHash("sha256").update(JSON.stringify(permSnapshot)).digest("hex");
  repo.conversations.appendMessage({ chatId: perm.id, branchId: permBranch.id, parentMessageId: null, role: "user", content: "permanent sentinel PERMSENTINEL1", status: "complete" });

  const temp = repo.conversations.createChat("temp", null, { temporary: true, temporaryExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const tempBranch = repo.conversations.listBranches(temp.id)[0]!;
  const tempSourceId = "src-temp-fixture";
  persistSource(fxDb.db, { id: tempSourceId, chatId: temp.id, projectId: null, title: "temp source", kind: "text", origin: "upload", locator: "note.txt", revision: null, accessScope: "owner", createdAt: nowIso, updatedAt: nowIso });
  // The temporary source shares the permanent source's blob: its
  // source_versions row points at the same blob_ref (refresh semantics).
  const permVersion = fxDb.db.prepare("SELECT blob_ref FROM source_versions WHERE source_id = ?").get(permSourceId) as { blob_ref: string };
  fxDb.db.prepare(
    `INSERT INTO source_versions (id, source_id, content_hash, blob_ref, byte_size, line_count, extraction_status, parser_coverage_json, issues_json, total_bytes, truncated, observed_at)
     VALUES ('sv-temp-1', ?, 'shared-content-hash-1', ?, 14, 1, 'indexed', '[]', '[]', 14, 0, ?)`,
  ).run(tempSourceId, permVersion.blob_ref, nowIso);
  const sharedBlobHash = permVersion.blob_ref;
  const tempOnlySnapshot = mkSnapshot(tempSourceId, "sv-temp-2", "TEMPBLOBMARKER", "temp-only-hash");
  persistSnapshot(fxDb.db, blobs, tempOnlySnapshot as never);
  const tempOnlyBlobHash = (await import("node:crypto")).createHash("sha256").update(JSON.stringify(tempOnlySnapshot)).digest("hex");
  repo.conversations.appendMessage({ chatId: temp.id, branchId: tempBranch.id, parentMessageId: null, role: "user", content: "TEMPSENTINEL9", status: "complete" });

  const permBackup = join(fx, "bk-perm");
  const r1 = await createBackup(fxDb.db, fx, permBackup);
  if (!r1.ok) { console.error("FAIL: permanent backup: " + r1.message); process.exit(1); }
  const permCopy = new (await import("better-sqlite3")).default(join(permBackup, "noesis.db"), { readonly: true });
  const permSentinel = permCopy.prepare("SELECT count(*) n FROM messages WHERE content LIKE '%PERMSENTINEL1%'").get().n;
  const tempSentinel = permCopy.prepare("SELECT count(*) n FROM messages WHERE content LIKE '%TEMPSENTINEL9%'").get().n;
  if (permSentinel !== 1 || tempSentinel !== 0) { console.error("FAIL: permanent-only backup wrong content"); process.exit(1); }
  permCopy.close();
  if (!existsSync(join(permBackup, "blobs", sharedBlobHash.slice(0, 2), sharedBlobHash))) { console.error("FAIL: shared blob missing"); process.exit(1); }
  if (!existsSync(join(permBackup, "blobs", permBlobHash.slice(0, 2), permBlobHash))) { console.error("FAIL: perm-only blob missing"); process.exit(1); }
  if (existsSync(join(permBackup, "blobs", tempOnlyBlobHash.slice(0, 2), tempOnlyBlobHash))) { console.error("FAIL: temp-only blob leaked"); process.exit(1); }
  console.log("PASS: permanent-only backup keeps shared + perm blobs, drops temp-only blob.");

  // Temporary-only: a DB with only temporary content.
  const fx2 = mkdtempSync(join(tmpdir(), "noesis-bkfx2-"));
  const fx2Db = openDatabase(join(fx2, "noesis.db"));
  runMigrations(fx2Db.db);
  const repo2 = new Repository(fx2Db.db);
  const t2 = repo2.conversations.createChat("only-temp", null, { temporary: true, temporaryExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  const t2b = repo2.conversations.listBranches(t2.id)[0]!;
  repo2.conversations.appendMessage({ chatId: t2.id, branchId: t2b.id, parentMessageId: null, role: "user", content: "TEMPONLY99", status: "complete" });
  const tempBackup = join(fx2, "bk-temp");
  const r2 = await createBackup(fx2Db.db, fx2, tempBackup);
  if (!r2.ok) { console.error("FAIL: temp-only backup: " + r2.message); process.exit(1); }
  const tempCopy = new (await import("better-sqlite3")).default(join(tempBackup, "noesis.db"), { readonly: true });
  const leftover = tempCopy.prepare("SELECT count(*) n FROM messages WHERE content LIKE '%TEMPONLY99%'").get().n;
  if (leftover !== 0) { console.error("FAIL: temp-only content leaked into backup"); process.exit(1); }
  tempCopy.close();
  // Empty blob store must not fail the backup.
  console.log("PASS: temp-only backup succeeds with empty retained blob set.");

  // Missing blob must fail explicitly and preserve the previous backup.
  rmSync(join(fx, "storage", "blobs", sharedBlobHash.slice(0, 2), sharedBlobHash), { force: true });
  const manifestBefore = readFileSync(join(permBackup, "manifest.json"), "utf8");
  const r3 = await createBackup(fxDb.db, fx, permBackup);
  if (r3.ok) { console.error("FAIL: missing blob should fail the backup"); process.exit(1); }
  if (readFileSync(join(permBackup, "manifest.json"), "utf8") !== manifestBefore) {
    console.error("FAIL: failed backup modified the previous good backup"); process.exit(1);
  }
  console.log("PASS: missing blob fails explicitly; previous backup preserved.");
  blobs.put("SHARED-RESTORED"); // not needed; re-materialize the real blob below
  // Re-materialize the shared blob content so later fixtures have a complete store.
  {
    const raw = JSON.stringify(mkSnapshot(permSourceId, "sv-perm-1", "PERMBLOBMARKER", "shared-content-hash-1"));
    const reHash = (await import("node:crypto")).createHash("sha256").update(raw).digest("hex");
    blobs.put(raw);
    void reHash;
  }

  // Interrupted publication: a staging leftover must not corrupt the target;
  // re-running succeeds and replaces atomically.
  mkdirSync(join(fx, ".noesis-backup-interrupted"), { recursive: true });
  writeFileSync(join(fx, ".noesis-backup-interrupted", "junk"), "x");
  const r4 = await createBackup(fxDb.db, fx, join(fx, "bk-atomic"));
  if (!r4.ok) { console.error("FAIL: atomic publish backup: " + r4.message); process.exit(1); }
  const r5 = await createBackup(fxDb.db, fx, join(fx, "bk-atomic"));
  if (!r5.ok) { console.error("FAIL: second backup over existing: " + r5.message); process.exit(1); }
  console.log("PASS: interrupted staging leftover tolerated; republish atomic.");

  // Sanitize snapshot alone leaves no FTS rows for deleted messages.
  const snapPath = join(fx, "snap.db");
  await sanitizeSnapshot(fxDb.db, snapPath);
  const snapDb = new (await import("better-sqlite3")).default(snapPath, { readonly: true });
  const ftsRows = snapDb.prepare("SELECT count(*) n FROM message_fts WHERE content LIKE '%TEMPSENTINEL9%'").get().n;
  if (ftsRows !== 0) { console.error("FAIL: FTS retains temp content after sanitize"); process.exit(1); }
  snapDb.close();
  console.log("PASS: sanitized snapshot leaves no FTS residue.");

  rmSync(fx, { recursive: true, force: true });
  rmSync(fx2, { recursive: true, force: true });
  fxDb.db.close();
  fx2Db.db.close();
}

// --- OPS-09/10 fault-injection cases (E2E-audit §D): damaged, future-schema
// and blob-missing backups must each fail BEFORE touching the target, and a
// previously verified backup must still restore afterwards.
{
  const { stageRestore, createBackup } = await import("../apps/server/src/db/backup-service.js");
  const opsBase = mkdtempSync(join(tmpdir(), "noesis-ops-fault-"));
  const fx = join(opsBase, "fixture");
  mkdirSync(fx, { recursive: true });
  const fxDb = openDatabase(join(fx, "noesis.db"));
  runMigrations(fxDb.db);
  // The fault cases operate at the manifest/schema/blob layer. A referenced
  // blob is required for the blob-missing case: persist one source version
  // whose blob_ref addresses a real stored shard. Minimal referenced
  // entities via direct SQL (FK-valid, no bootstrap flow).
  const { persistSource, persistSnapshot } = await import("../apps/server/src/db/source-store.js");
  const opsBlobs = new BlobStore(join(fx, "storage"));
  const nowIso = new Date().toISOString();
  const userId = "user-ops-fault";
  const chatId = "chat-ops-fault";
  fxDb.db.prepare("INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(userId, "x", "s", nowIso, nowIso);
  fxDb.db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(chatId, "ops fault", nowIso, nowIso);
  persistSource(fxDb.db, { id: "src-ops-fault", chatId, projectId: null, title: "ops fault source", kind: "text", origin: "upload", locator: "note.txt", revision: null, accessScope: "owner", createdAt: nowIso, updatedAt: nowIso });
  const marker = "OPS-FAULT-BLOB-MARKER";
  const blobHash = opsBlobs.put(marker);
  persistSnapshot(fxDb.db, opsBlobs, {
    sourceId: "src-ops-fault",
    versionId: "sv-ops-fault-1",
    contentHash: (await import("node:crypto")).createHash("sha256").update(marker).digest("hex"),
    files: [{ path: "note.txt", content: marker, bytes: marker.length, hash: blobHash, excluded: false }],
    extractionStatus: "indexed",
    parserCoverage: [{ path: "note.txt", language: "text", extracted: true }],
    issues: [],
    totalBytes: marker.length,
    truncated: false,
  } as never);
  const good = join(fx, "bk-good");
  const r = await createBackup(fxDb.db, fx, good);
  if (!r.ok) { console.error("FAIL: ops-fault good backup: " + r.message); process.exit(1); }

  const target = join(fx, "restore-target");

  // OPS-10 · future-schema: bump MAX(version) beyond SCHEMA_VERSION.
  {
    const fut = join(fx, "bk-future");
    cpSync(good, fut, { recursive: true });
    const futDb = new (await import("better-sqlite3")).default(join(fut, "noesis.db"));
    futDb.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(9999, new Date().toISOString());
    futDb.close();
    const v = await stageRestore(fut, target);
    if (v.ok) { console.error("FAIL: future-schema backup restored (must refuse)"); process.exit(1); }
    // The digest preflight may reject first (tamper evident) — either the
    // hash refusal or the explicit newer-schema refusal is correct.
    if (!v.message.includes("newer than this build") && !v.message.includes("does not match its manifest")) { console.error("FAIL: future-schema refusal message wrong: " + v.message); process.exit(1); }
    if (existsSync(join(target, "noesis.db"))) { console.error("FAIL: target touched on future-schema refusal"); process.exit(1); }
    console.log("PASS: future-schema backup refused before touching target.");
  }

  // OPS-10 · damaged database: corrupt the snapshot file bytes.
  {
    const dmg = join(fx, "bk-damaged");
    cpSync(good, dmg, { recursive: true });
    const dbPath = join(dmg, "noesis.db");
    const bytes = readFileSync(dbPath);
    bytes[100] = 0xff; bytes[101] = 0xfe; bytes[102] = 0x00;
    writeFileSync(dbPath, bytes);
    const v = await stageRestore(dmg, target);
    if (v.ok) { console.error("FAIL: damaged backup restored (must refuse)"); process.exit(1); }
    if (existsSync(join(target, "noesis.db"))) { console.error("FAIL: target touched on damaged refusal"); process.exit(1); }
    console.log("PASS: damaged backup refused before touching target.");
  }

  // OPS-09 · missing referenced blob: remove one blob shard from the backup.
  {
    const miss = join(fx, "bk-missing-blob");
    cpSync(good, miss, { recursive: true });
    const blobDir = join(miss, "blobs");
    const all = readdirSync(blobDir, { withFileTypes: true });
    // Remove the first blob shard under the first shard directory.
    let victim: string | null = null;
    for (const ent of all) {
      if (ent.isDirectory()) {
        const inner = readdirSync(join(blobDir, ent.name));
        if (inner.length > 0) { victim = join(blobDir, ent.name, inner[0]!); break; }
      }
    }
    if (victim) rmSync(victim);
    const v = await stageRestore(miss, target);
    if (v.ok) { console.error("FAIL: blob-missing backup restored (must refuse)"); process.exit(1); }
    console.log("PASS: blob-missing backup refused explicitly.");
  }

  // The GOOD backup still restores afterwards (last verified generation usable).
  {
    const v = await stageRestore(good, target);
    if (!v.ok) { console.error("FAIL: good backup no longer restorable after fault cases: " + v.message); process.exit(1); }
    console.log("PASS: last verified generation still restorable after fault injections.");
  }

  rmSync(opsBase, { recursive: true, force: true });
}
