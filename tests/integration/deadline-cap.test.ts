import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID, randomBytes } from "node:crypto";

/**
 * E · P1 — Deadlines, limits and real run controls.
 *
 * The owner daily token cap is enforced at the reservation boundary: a
 * request that cannot fit is rejected before dispatch and no further
 * provider request is made. The root wall-clock deadline aborts a waiting
 * stream and settles partial with a precise reason, preserving usable
 * output.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";
let prov: HttpServer;
let provPort = 0;
let holdResponse: (() => void) | null = null;
const wireBodies: string[] = [];

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function waitRun(runId: string): Promise<{ state: string; error: string | null }> {
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const row = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as
      | { state: string; error: string | null }
      | undefined;
    if (row && row.state !== "queued" && row.state !== "running") return row;
  }
  throw new Error("run did not settle");
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-deadline-cap-"));
  writeFileSync(join(dir, "master.key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  prov = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      wireBodies.push(raw);
      if (holdResponse) {
        holdResponse();
        holdResponse = null;
        // Held: never respond; the deadline must abort the waiting stream.
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((r) => prov.listen(0, "127.0.0.1", () => r()));
  provPort = (prov.address() as { port: number }).port;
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
  prov.close();
  prov.closeAllConnections?.();
  rmSync(dir, { recursive: true, force: true });
});

async function setupTurn(): Promise<{ chatId: string; connId: string; refId: string }> {
  const conn = (await json(await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ name: `e-fixture-${randomUUID().slice(0, 6)}`, kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["e-model"], defaultModelId: "e-model" }),
  }))) as { connection: { id: string } };
  const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
    method: "POST",
    body: JSON.stringify({ modelIds: ["e-model"], defaultModelId: "e-model" }),
  }))) as { models: Array<{ id: string }> };
  const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "e" }) }))) as { chat: { id: string } };
  return { chatId: chat.chat.id, connId: conn.connection.id, refId: saved.models[0]!.id };
}

describe("P1 deadlines and daily cap", () => {
  it("daily token cap rejects dispatch before any provider request", async () => {
    const { chatId, connId, refId } = await setupTurn();
    // Cap of one token: nothing can fit.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ usageCapTokensPerDay: 1 }) });
    wireBodies.length = 0;
    const sent = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "cap test", workScope: "chat", connectionId: connId, modelRefId: refId, idempotencyKey: randomUUID() }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    const state = await waitRun(runId);
    expect(["partial", "failed"]).toContain(state.state);
    expect(state.error ?? "").toMatch(/cap/i);
    expect(wireBodies.length).toBe(0);
    // Restore an unbounded cap for later cases.
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ usageCapTokensPerDay: null }) });
  });

  it("wall-clock deadline aborts a waiting stream and settles partial with a precise reason", async () => {
    const { chatId, connId, refId } = await setupTurn();
    wireBodies.length = 0;
    // Hold the FIRST provider response so the deadline (not EOF) ends the wait.
    holdResponse = () => undefined;
    const sent = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "deadline test",
        workScope: "chat",
        connectionId: connId,
        modelRefId: refId,
        idempotencyKey: randomUUID(),
        budget: { maxWallClockMs: 800 },
      }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    const started = Date.now();
    const state = await waitRun(runId);
    const elapsed = Date.now() - started;
    expect(state.state).toBe("partial");
    expect(state.error ?? "").toMatch(/wall-clock|time limit/i);
    // The deadline (800 ms) actually interrupted the waiting stream.
    expect(elapsed).toBeLessThan(6_000);
  });

  it("daily cap counts settled usage: after the first turn consumes, a second cannot fit", async () => {
    const { chatId, connId, refId } = await setupTurn();
    // The provider reports usage only via usage frames; our simple fixture
    // omits them. Simulate settled usage directly in the ledger.
    handles.db
      .prepare("INSERT INTO usage_ledger (id, user_id, run_id, input_tokens, output_tokens, recorded_at) VALUES (?, (SELECT id FROM users ORDER BY created_at ASC LIMIT 1), 'run-none', 1000, 2000, ?)")
      .run(`ul-${randomUUID()}`, new Date().toISOString());
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ usageCapTokensPerDay: 3000 }) });
    wireBodies.length = 0;
    const sent = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "cap settled test", workScope: "chat", connectionId: connId, modelRefId: refId, idempotencyKey: randomUUID() }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    const state = await waitRun(runId);
    expect(["partial", "failed"]).toContain(state.state);
    expect(state.error ?? "").toMatch(/cap/i);
    expect(wireBodies.length).toBe(0);
    await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ usageCapTokensPerDay: null }) });
  });
});
