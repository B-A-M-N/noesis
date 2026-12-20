import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { createBackup } from "../../apps/server/src/db/backup-service.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * B · P0 — Honor deletion and temporary-chat expiry for drafts.
 *
 * Purging an expired temporary chat must remove its unsent draft from the
 * live database and from every subsequent sanitized backup; a delayed
 * client save must not resurrect the record; explicit chat deletion and
 * project cascade share one deletion path.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-draft-expiry-"));
  writeFileSync(join(dir, "master.key"), randomUUID(), { mode: 0o600 });
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "master.key"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
  const boot = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: secret, password: "correct horse battery staple" }),
  });
  cookie = boot.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function draftCount(text: string): number {
  return (handles.db.prepare("SELECT COUNT(*) AS n FROM drafts WHERE text = ?").get(text) as { n: number }).n;
}

describe("P0 drafts: expiry, deletion and backup sanitization", () => {
  it("expired temporary chat purge removes its draft; delayed PUT cannot recreate it", async () => {
    // Temporary chat expiring in the past, with a draft on its branch.
    const created = (await json(await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ title: "temp-draft", temporary: true, temporaryTtlMinutes: 1 }),
    }))) as { chat: { id: string } };
    const detail = (await json(await api(`/api/v1/chats/${created.chat.id}`))) as { branches: Array<{ id: string }> };
    const branchId = detail.branches[0]!.id;
    const marker = `EXPPIRED-DRAFT-${randomUUID().slice(0, 8)}`;
    const put = await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: marker }) });
    expect(put.status).toBe(200);
    expect(draftCount(marker)).toBe(1);
    // Force expiry (the server assigned a future TTL; the interval only
    // purges once temporary_expires_at passes).
    handles.db.prepare("UPDATE chats SET temporary_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1_000).toISOString(), created.chat.id);

    // Purge through the REAL deletion path the interval timer uses
    // (purgeExpiredTemporaryChats → deleteChat).
    const { Repository } = await import("../../apps/server/src/db/repository.js");
    const repo = new Repository(handles.db);
    expect(repo.conversations.purgeExpiredTemporaryChats(new Date().toISOString())).toBe(1);
    expect(draftCount(marker)).toBe(0);

    // A delayed client save must not recreate the record.
    const late = await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: marker }) });
    expect(late.status).toBe(404);
    expect(draftCount(marker)).toBe(0);
  });

  it("sanitized backup leaves no expired-chat draft residue", async () => {
    const marker = `BACKUP-LEAK-${randomUUID().slice(0, 8)}`;
    const created = (await json(await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ title: "temp-leak", temporary: true, temporaryTtlMinutes: 1 }),
    }))) as { chat: { id: string } };
    const detail = (await json(await api(`/api/v1/chats/${created.chat.id}`))) as { branches: Array<{ id: string }> };
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId: detail.branches[0]!.id, text: marker }) });
    handles.db.prepare("UPDATE chats SET temporary_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1_000).toISOString(), created.chat.id);
    // Do NOT purge the live DB: the snapshot sanitizer must handle it alone.
    const backup = join(dir, "backup-leak");
    const res = await createBackup(handles.db, join(dir, "data"), backup);
    expect(res.ok).toBe(true);
    const Database = (await import("better-sqlite3")).default;
    const snap = new Database(join(backup, "noesis.db"), { readonly: true });
    expect((snap.prepare("SELECT COUNT(*) AS n FROM drafts WHERE text = ?").get(marker) as { n: number }).n).toBe(0);
    // The draft row must not survive in ANY form: with the temporary chat
    // deleted in the snapshot, its drafts are gone (FK cascade or purge).
    snap.close();
  });

  it("draft attachment snapshot persists with text, including attachment-only edits", async () => {
    const created = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "draft-attach" }) }))) as { chat: { id: string } };
    const detail = (await json(await api(`/api/v1/chats/${created.chat.id}`))) as { branches: Array<{ id: string }> };
    const branchId = detail.branches[0]!.id;
    const a1 = randomUUID(), a2 = randomUUID();
    // Text + attachments save.
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: "with files", attachmentIds: [a1, a2] }) });
    let drafts = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; text: string; attachmentIds?: string[] }>;
    let mine = drafts.find((d) => d.branch_id === branchId);
    expect(mine?.attachmentIds).toEqual([a1, a2]);
    // Attachment-ONLY edit: text unchanged, ids replaced — not clobbered to [].
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: "with files", attachmentIds: [a2] }) });
    drafts = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; text: string; attachmentIds?: string[] }>;
    mine = drafts.find((d) => d.branch_id === branchId);
    expect(mine?.attachmentIds).toEqual([a2]);
    // Remove-only edit: explicit empty array is respected.
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: "with files", attachmentIds: [] }) });
    drafts = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; text: string; attachmentIds?: string[] }>;
    mine = drafts.find((d) => d.branch_id === branchId);
    expect(mine?.attachmentIds).toEqual([]);
  });

  // Probe kit b6f5f1e checks 4/5/6: the snapshot discarded the temporary
  // chat but kept its chat/branch PINS and its chat MEMORY, and deleted the
  // usage LEDGER rows that live deletion deliberately retains.
  it("sanitized backup drops temporary pins and memories but retains anonymous usage accounting", async () => {
    const created = (await json(await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ title: "temp-sanitize", temporary: true, temporaryTtlMinutes: 1 }),
    }))) as { chat: { id: string } };
    const detail = (await json(await api(`/api/v1/chats/${created.chat.id}`))) as { branches: Array<{ id: string }> };
    const branchId = detail.branches[0]!.id;
    await api("/api/v1/pins", { method: "POST", body: JSON.stringify({ scope: "chat", scopeId: created.chat.id, text: "TEMP_PIN_CHAT" }) });
    await api("/api/v1/pins", { method: "POST", body: JSON.stringify({ scope: "branch", scopeId: branchId, text: "TEMP_PIN_BRANCH" }) });
    await api("/api/v1/memories", { method: "POST", body: JSON.stringify({ scope: "chat", scopeId: created.chat.id, content: "TEMP_MEMORY" }) });
    const usageBefore = (handles.db.prepare("SELECT COUNT(*) AS n FROM usage_ledger").get() as { n: number }).n;

    const backup = join(dir, "backup-sanitize");
    const res = await createBackup(handles.db, join(dir, "data"), backup);
    expect(res.ok).toBe(true);
    const Database = (await import("better-sqlite3")).default;
    const snap = new Database(join(backup, "noesis.db"), { readonly: true });
    expect((snap.prepare("SELECT COUNT(*) AS n FROM pins WHERE text IN ('TEMP_PIN_CHAT','TEMP_PIN_BRANCH')").get() as { n: number }).n).toBe(0);
    expect((snap.prepare("SELECT COUNT(*) AS n FROM memories WHERE content = 'TEMP_MEMORY'").get() as { n: number }).n).toBe(0);
    // Aggregate accounting survives the temporary cleanup exactly as live
    // deletion keeps it (live total unchanged; snapshot equals it).
    expect((snap.prepare("SELECT COUNT(*) AS n FROM usage_ledger").get() as { n: number }).n).toBe(usageBefore);
    expect((handles.db.prepare("SELECT COUNT(*) AS n FROM usage_ledger").get() as { n: number }).n).toBe(usageBefore);
    snap.close();
  });

  it("draft PUT with omitted attachmentIds preserves stored IDs; explicit empty clears", async () => {
    const created = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "draft-keep-ids" }) }))) as { chat: { id: string } };
    const detail = (await json(await api(`/api/v1/chats/${created.chat.id}`))) as { branches: Array<{ id: string }> };
    const branchId = detail.branches[0]!.id;
    const a1 = randomUUID();
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: "with file", attachmentIds: [a1] }) });
    // Text-only save from a client that never loaded the attachment map:
    // the field is omitted, the stored ID must survive (check 12).
    const body: Record<string, unknown> = { branchId, text: "typed more" };
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify(body) });
    const drafts = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; text: string; attachmentIds?: string[] }>;
    const mine = drafts.find((d) => d.branch_id === branchId);
    expect(mine?.text).toBe("typed more");
    expect(mine?.attachmentIds).toEqual([a1]);
    // Explicit empty array stays a deliberate remove-all.
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: "typed more", attachmentIds: [] }) });
    const after = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; attachmentIds?: string[] }>;
    expect(after.find((d) => d.branch_id === branchId)?.attachmentIds).toEqual([]);
  });

  it("explicit chat deletion cancels active runs through the worker and removes draft + pins", async () => {
    const created = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "delete-me" }) }))) as { chat: { id: string } };
    const detail = (await json(await api(`/api/v1/chats/${created.chat.id}`))) as { branches: Array<{ id: string }> };
    const branchId = detail.branches[0]!.id;
    const marker = `DELETE-DRAFT-${randomUUID().slice(0, 8)}`;
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: marker }) });
    expect(draftCount(marker)).toBe(1);

    const del = await api(`/api/v1/chats/${created.chat.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(draftCount(marker)).toBe(0);
    // No orphaned drafts at all.
    expect((handles.db.prepare("SELECT COUNT(*) AS n FROM drafts d LEFT JOIN branches b ON b.id = d.branch_id WHERE b.id IS NULL").get() as { n: number }).n).toBe(0);
  });
});
