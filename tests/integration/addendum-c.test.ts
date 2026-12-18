import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The server issues a one-time setup secret into its data dir at startup. */
function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}


let handles: ServerHandles;
let baseUrl: string;
let cookie = "";

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-addc-"));
  const bootstrapDataDir = join(tmpDir, "data");
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "addendum-c-master-key-32-characters!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  const res = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupSecret: issuedSetupSecret(bootstrapDataDir), password: "strong-password-123" }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

describe("C: temporary chats", () => {
  it("creates a temporary chat excluded from normal history", async () => {
    const res = await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ temporary: true, temporaryTtlMinutes: 60 }),
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.chat.temporary).toBe(1);

    const list = (await json(await api("/api/v1/chats"))).chats as Array<{ id: string }>;
    expect(list.some((c) => c.id === body.chat.id)).toBe(false);
  });

  it("expired temporary chats are purged on listing", async () => {
    const res = await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ temporary: true, temporaryTtlMinutes: 1 }),
    });
    const chat = (await json(res)).chat;
    // Force expiry.
    handles.db.prepare("UPDATE chats SET temporary_expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), chat.id);
    // Listing triggers the lazy purge.
    await api("/api/v1/chats");
    const gone = handles.db.prepare("SELECT id FROM chats WHERE id = ?").get(chat.id);
    expect(gone).toBeUndefined();
  });
});

describe("C: memories", () => {
  it("creates, lists and deletes a user memory", async () => {
    const created = await api("/api/v1/memories", {
      method: "POST",
      body: JSON.stringify({ content: "Prefers concise answers in German.", scope: "global" }),
    });
    expect(created.status).toBe(201);
    const memory = (await json(created)).memory;

    const list = (await json(await api("/api/v1/memories"))).memories as Array<{ id: string; content: string }>;
    expect(list.some((m) => m.id === memory.id && m.content === "Prefers concise answers in German.")).toBe(true);

    const del = await api(`/api/v1/memories/${memory.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const after = (await json(await api("/api/v1/memories"))).memories as Array<{ id: string }>;
    expect(after.some((m) => m.id === memory.id)).toBe(false);
  });

  it("rejects empty memory content and unknown scope", async () => {
    const bad = await api("/api/v1/memories", { method: "POST", body: JSON.stringify({ content: "" }) });
    expect(bad.status).toBe(400);
    const badScope = await api("/api/v1/memories", { method: "POST", body: JSON.stringify({ content: "x", scope: "galaxy" }) });
    expect(badScope.status).toBe(400);
  });
});

describe("C: composer drafts", () => {
  it("saves and retrieves a per-branch draft", async () => {
    const chat = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = (await json(chat)).chat.id;
    const detail = await json(await api(`/api/v1/chats/${chatId}`));
    const branchId = detail.branches[0].id;

    const save = await api("/api/v1/drafts", {
      method: "PUT",
      body: JSON.stringify({ branchId, text: "Half-written question…" }),
    });
    expect(save.status).toBe(200);

    const drafts = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; text: string }>;
    expect(drafts.some((d) => d.branch_id === branchId && d.text === "Half-written question…")).toBe(true);

    // Update overwrites.
    await api("/api/v1/drafts", { method: "PUT", body: JSON.stringify({ branchId, text: "Revised draft" }) });
    const after = (await json(await api("/api/v1/drafts"))).drafts as Array<{ branch_id: string; text: string }>;
    const mine = after.filter((d) => d.branch_id === branchId);
    expect(mine.length).toBe(1);
    expect(mine[0]!.text).toBe("Revised draft");
  });
});

describe("C: automatic titles", () => {
  it("derives a local title from the first turn without a model call", async () => {
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "c-title", kind: "chat_completions", baseUrl: "http://127.0.0.1:9", modelIds: ["m"], defaultModelId: "m" }),
    });
    const connectionId = (await json(conn)).connection.id;
    const chat = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = (await json(chat)).chat.id;
    expect((await json(await api(`/api/v1/chats/${chatId}`))).chat.title).toBe("New chat");

    await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "Explain how database indexes choose between plans", workScope: "chat", connectionId, idempotencyKey: "addc-title-1" }),
    });
    const after = (await json(await api(`/api/v1/chats/${chatId}`))).chat;
    expect(after.title).toBe("Explain how database indexes choose between plans");
  });
});
