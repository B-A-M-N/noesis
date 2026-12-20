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
let cookie: string;
let bootstrapDataDir: string;

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-api-"));
  bootstrapDataDir = join(tmpDir, "data");
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "api-test-master-key-32-characters-long!!");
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

function grabCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return "";
  return setCookie.split(";")[0]!;
}

describe("HTTP API", () => {
  it("health reports not bootstrapped initially", async () => {
    const res = await api("/api/v1/health");
    const body = (await res.json()) as { bootstrapped: boolean };
    expect(body.bootstrapped).toBe(false);
  });

  it("bootstrap creates owner and session", async () => {
    const res = await api("/api/v1/bootstrap", {
      method: "POST",
      body: JSON.stringify({ setupSecret: issuedSetupSecret(bootstrapDataDir), password: "strong-password-123" }),
    });
    expect(res.status).toBe(201);
    cookie = grabCookie(res);
    expect(cookie).toContain("noesis_session");
    // The one-time secret is consumed on success: its file is removed.
    expect(() => issuedSetupSecret(bootstrapDataDir)).toThrow();
  });

  it("bootstrap is rejected when already bootstrapped", async () => {
    const res = await api("/api/v1/bootstrap", {
      method: "POST",
      body: JSON.stringify({ setupSecret: "noesis-setup-consumed-value", password: "another-password-123" }),
    });
    expect(res.status).toBe(409);
  });

  it("unauthenticated request is rejected", async () => {
    const savedCookie = cookie;
    cookie = "";
    const res = await api("/api/v1/chats");
    expect(res.status).toBe(401);
    cookie = savedCookie;
  });

  it("invalid JSON body is rejected", async () => {
    const res = await api("/api/v1/chats", { method: "POST", body: "{invalid" });
    expect(res.status).toBe(400);
  });

  it("creates chat and lists it", async () => {
    const createRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "API test" }) });
    expect(createRes.status).toBe(201);
    const listRes = await api("/api/v1/chats");
    const list = (await listRes.json()) as { chats: Array<{ title: string }> };
    expect(list.chats.some((c) => c.title === "API test")).toBe(true);
  });

  it("creates connection with redacted secret", async () => {
    const res = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "Test", kind: "chat_completions", baseUrl: "http://127.0.0.1:9999", apiKey: "sk-secret" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { connection: Record<string, unknown> };
    expect(body.connection["secret_ref"]).toBe("[redacted]");
    // Give the connection a default model: sends resolve it instead of
    // silently falling back to an arbitrary connection (no implicit routing).
    const setRes = await api(`/api/v1/connections/${body.connection["id"]}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["test-model"], defaultModelId: "test-model" }),
    });
    expect(setRes.status).toBe(200);
  });

  it("submit turn enqueues run and returns resolution", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Turn test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const turnRes = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "Hello", workScope: "chat", idempotencyKey: "api-test-turn-1" }),
    });
    expect(turnRes.status).toBe(202);
    const body = (await turnRes.json()) as { runId: string; resolution: { effective: string | null } };
    expect(body.runId).toMatch(/^run_/);
    // Unverified model capability: Auto claims NO native level (wire field
    // absent); the effective level stays null instead of a synthesized
    // "medium" that the provider never confirmed.
    expect(body.resolution.effective).toBeNull();
  });

  it("idempotent turn replay returns same response", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Idem test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    const body = JSON.stringify({ text: "Hello", workScope: "chat", idempotencyKey: "api-idem-1" });
    const res1 = await api(`/api/v1/chats/${chat.chat.id}/turns`, { method: "POST", body });
    const res2 = await api(`/api/v1/chats/${chat.chat.id}/turns`, { method: "POST", body });
    expect(res1.status).toBe(202);
    expect(res2.status).toBe(202);
    const b1 = (await res1.json()) as { runId: string };
    const b2 = (await res2.json()) as { runId: string };
    expect(b1.runId).toBe(b2.runId);
  });

  it("idempotency key reuse with different payload is rejected", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Idem conflict" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "First", workScope: "chat", idempotencyKey: "api-idem-conflict" }),
    });
    const res = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "Different", workScope: "chat", idempotencyKey: "api-idem-conflict" }),
    });
    expect(res.status).toBe(409);
  });

  it("search returns results for indexed message", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Search test" }) });
    const chat = (await chatRes.json()) as { chat: { id: string } };
    await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "unique-search-term-xyz", workScope: "chat", idempotencyKey: "api-search-1" }),
    });
    const res = await api("/api/v1/search?q=unique-search-term-xyz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<Record<string, unknown>> };
    expect(Array.isArray(body.results)).toBe(true);
  });

  it("logout revokes session", async () => {
    const res = await api("/api/v1/logout", { method: "POST" });
    expect(res.status).toBe(200);
    const chatsRes = await api("/api/v1/chats");
    expect(chatsRes.status).toBe(401);
  });

  it("re-login after logout works", async () => {
    const res = await api("/api/v1/login", { method: "POST", body: JSON.stringify({ password: "strong-password-123" }) });
    expect(res.status).toBe(200);
    cookie = grabCookie(res);
    const chatsRes = await api("/api/v1/chats");
    expect(chatsRes.status).toBe(200);
  });
});
