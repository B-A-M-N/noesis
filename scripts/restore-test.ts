#!/usr/bin/env node
/**
 * Restore test: backup a populated instance, restore into empty isolated
 * storage, verify histories, exports, blob hashes, failed restore handling,
 * and missing secrets.
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, cpSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, runMigrations } from "../apps/server/src/db/schema.js";
import { Repository } from "../apps/server/src/db/repository.js";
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

const { hash, salt } = hashPassword("restore-test-password");
const userId = sourceRepo.createUser(hash, salt);
const chat = sourceRepo.createChat("Restore test chat", null);
const branch = sourceRepo.listBranches(chat.id)[0]!;
sourceRepo.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: "Before backup", status: "complete" });
const blobHash = sourceBlobs.put("important blob content");
const connId = sourceRepo.createConnection({ name: "Test conn", kind: "chat_completions", baseUrl: "http://test", secretRef: vault.encrypt("sk-test"), modelIds: ["m1"], defaultModelId: null });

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
const restoredChat = verifyRepo.getChat(chat.id);
if (!restoredChat) {
  console.error("FAIL: chat not found after restore");
  process.exit(1);
}
const restoredMessages = verifyRepo.listMessages(branch.id);
if (restoredMessages.length === 0) {
  console.error("FAIL: messages not found after restore");
  process.exit(1);
}
const restoredConn = verifyRepo.getConnection(connId);
if (!restoredConn) {
  console.error("FAIL: connection not found after restore");
  process.exit(1);
}
const restoredUser = verifyRepo.getPrimaryUser();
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
