import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Database from "better-sqlite3";
import { runMigrations, openDatabase } from "../../apps/server/src/db/schema.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { hashPassword, verifyPassword } from "../../apps/server/src/auth/password.js";
import { createSession, resolveSession, revokeSession } from "../../apps/server/src/auth/sessions.js";
import { SecretVault } from "../../apps/server/src/storage/vault.js";
import { BlobStore } from "../../apps/server/src/storage/blobs.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let db: Database.Database;
let repo: Repository;
let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-int-"));
  const handle = openDatabase(join(tmpDir, "test.db"));
  db = handle.db;
  runMigrations(db);
  repo = new Repository(db);
});

afterAll(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("migrations", () => {
  it("applies all migrations idempotently", () => {
    const result1 = runMigrations(db);
    expect(result1.applied).toHaveLength(0); // already applied
    const result2 = runMigrations(db);
    expect(result2.applied).toHaveLength(0);
  });

  it("creates all core tables", () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    for (const table of ["users", "sessions", "chats", "branches", "messages", "runs", "events", "connections", "sources", "documents", "settings", "usage_ledger"]) {
      expect(names).toContain(table);
    }
  });

  it("creates FTS5 virtual table", () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='message_fts'").all();
    expect(tables).toHaveLength(1);
  });

  it("WAL mode is active on file database", () => {
    const mode = db.pragma("journal_mode", { simple: true });
    expect(mode).toBe("wal");
  });
});

describe("repository", () => {
  it("creates user and verifies password", async () => {
    const { hash, salt } = await hashPassword("test-password-123");
    const userId = repo.owner.createUser(hash, salt);
    expect(userId).toMatch(/^user_/);
    const user = repo.owner.getPrimaryUser();
    expect(user).not.toBeNull();
    expect(await verifyPassword("test-password-123", { hash: user!.password_hash, salt: user!.password_salt })).toBe(true);
    expect(await verifyPassword("wrong", { hash: user!.password_hash, salt: user!.password_salt })).toBe(false);
  });

  it("creates chat with branch", () => {
    const chat = repo.conversations.createChat("Test chat", null);
    expect(chat.id).toMatch(/^chat_/);
    const branches = repo.conversations.listBranches(chat.id);
    expect(branches).toHaveLength(1);
  });

  it("appends messages and updates head", () => {
    const chat = repo.conversations.createChat("Msg test", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    const msg = repo.conversations.appendMessage({ chatId: chat.id, branchId: branch.id, parentMessageId: null, role: "user", content: "hello", status: "complete" });
    repo.conversations.setBranchHead(branch.id, msg.id);
    const updated = repo.conversations.getBranch(branch.id);
    expect(updated?.head_message_id).toBe(msg.id);
  });

  it("idempotency: replay matching request", () => {
    const digest = "abc123";
    repo.owner.saveIdempotency("user_1", "key_1", digest, { ok: true });
    const found = repo.owner.findByIdempotency("user_1", "key_1");
    expect(found).not.toBeNull();
    expect(found!.request_digest).toBe(digest);
  });

  it("idempotency: different digest for same key is distinct row", () => {
    repo.owner.saveIdempotency("user_1", "key_2", "digest_a", { a: 1 });
    const found = repo.owner.findByIdempotency("user_1", "key_2");
    expect(found!.request_digest).toBe("digest_a");
  });

  it("creates run and transitions state", () => {
    const chat = repo.conversations.createChat("Run test", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    const run = repo.runs.createRun({
      chatId: chat.id, branchId: branch.id, parentMessageId: null,
      workScope: "chat", connectionId: null, modelId: "m1",
      budget: { maxModelCalls: 4, maxToolReads: 6, maxWallClockMs: 300000 },
      frozenInput: { text: "hi" },
    });
    expect(run.state).toBe("queued");
    const claimed = repo.runs.claimRun(run.id, "worker_1", 30000);
    expect(claimed).toBe(true);
    const updated = repo.runs.getRun(run.id);
    expect(updated?.state).toBe("running");
  });

  it("events persist in sequence", () => {
    const chat = repo.conversations.createChat("Event test", null);
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    const run = repo.runs.createRun({
      chatId: chat.id, branchId: branch.id, parentMessageId: null,
      workScope: "chat", connectionId: null, modelId: "m1",
      budget: { maxModelCalls: 4, maxToolReads: 6, maxWallClockMs: 300000 },
      frozenInput: {},
    });
    repo.runs.appendEvent(run.id, 1, "status", { state: "queued" });
    repo.runs.appendEvent(run.id, 2, "response.delta", { text: "hi" });
    const events = repo.runs.listEvents(run.id, 0);
    expect(events).toHaveLength(2);
    expect(events[0]!.seq).toBe(1);
    expect(events[1]!.seq).toBe(2);
  });

  it("connections store encrypted secret refs", () => {
    const vault = new SecretVault(Buffer.from("a".repeat(32)));
    const encrypted = vault.encrypt("sk-secret-key");
    const id = repo.catalog.createConnection({ name: "Test", kind: "chat_completions", baseUrl: "http://test", secretRef: encrypted, modelIds: ["m1"], defaultModelId: null });
    const conn = repo.catalog.getConnection(id) as Record<string, unknown>;
    expect(conn["secret_ref"]).toBe(encrypted);
    expect(vault.decrypt(conn["secret_ref"] as string)).toBe("sk-secret-key");
  });

  it("usage ledger records and sums", () => {
    repo.usage.recordUsage({ userId: "user_1", runId: null, connectionId: null, modelId: "m1", inputTokens: 100, outputTokens: 200, reasoningTokens: 0, costAmount: null, costCurrency: null, priceVersion: null });
    repo.usage.recordUsage({ userId: "user_1", runId: null, connectionId: null, modelId: "m1", inputTokens: 50, outputTokens: 100, reasoningTokens: 0, costAmount: null, costCurrency: null, priceVersion: null });
    const since = new Date(Date.now() - 60000).toISOString();
    const usage = repo.usage.sumUsage("user_1", since);
    expect(usage.inputTokens).toBe(150);
    expect(usage.outputTokens).toBe(300);
  });
});

describe("sessions", () => {
  it("creates and resolves session", async () => {
    const { hash, salt } = await hashPassword("session-test-pw");
    const userId = repo.owner.createUser(hash, salt);
    const { token } = createSession(db, userId, "test-agent");
    const session = resolveSession(db, token);
    expect(session).not.toBeNull();
    expect(session!.userId).toBe(userId);
  });

  it("revoked session is rejected", async () => {
    const { hash, salt } = await hashPassword("revoke-test-pw");
    const userId = repo.owner.createUser(hash, salt);
    const { token, sessionId } = createSession(db, userId, "test-agent");
    revokeSession(db, sessionId);
    const session = resolveSession(db, token);
    expect(session).toBeNull();
  });

  it("expired session is rejected", async () => {
    const { hash, salt } = await hashPassword("expire-test-pw");
    const userId = repo.owner.createUser(hash, salt);
    const { token } = createSession(db, userId, "test-agent");
    // Manually expire.
    db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = (SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1)")
      .run(new Date(Date.now() - 1000).toISOString(), userId);
    const session = resolveSession(db, token);
    expect(session).toBeNull();
  });
});

describe("vault", () => {
  it("encrypts and decrypts round-trip", () => {
    const vault = new SecretVault(Buffer.from("master-key-32-characters-longer!!"));
    const plaintext = "sk-test-secret";
    const encrypted = vault.encrypt(plaintext);
    expect(encrypted).not.toBe(plaintext);
    expect(vault.decrypt(encrypted)).toBe(plaintext);
  });

  it("rejects tampered ciphertext", () => {
    const vault = new SecretVault(Buffer.from("master-key-32-characters-longer!!"));
    const encrypted = vault.encrypt("secret");
    const tampered = encrypted.slice(0, -4) + "XXXX";
    expect(() => vault.decrypt(tampered)).toThrow();
  });

  it("rejects short master key", () => {
    expect(() => new SecretVault(Buffer.from("short"))).toThrow();
  });
});

describe("blob store", () => {
  it("puts and gets content", () => {
    const blobs = new BlobStore(join(tmpDir, "blobs-test"));
    const hash = blobs.put("hello world");
    expect(blobs.exists(hash)).toBe(true);
    expect(blobs.getText(hash)).toBe("hello world");
  });

  it("content-addressed: same content same hash", () => {
    const blobs = new BlobStore(join(tmpDir, "blobs-test2"));
    const h1 = blobs.put("same");
    const h2 = blobs.put("same");
    expect(h1).toBe(h2);
  });

  it("lists blobs", () => {
    const blobs = new BlobStore(join(tmpDir, "blobs-test3"));
    blobs.put("a");
    blobs.put("b");
    const list = blobs.list();
    expect(list.length).toBe(2);
  });
});
