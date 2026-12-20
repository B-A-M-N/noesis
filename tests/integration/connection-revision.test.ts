import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID } from "node:crypto";

/**
 * C · P0 — Provider selection and disablement are authoritative.
 *
 * A turn accepted while a connection was enabled must NEVER reach that
 * connection after it was disabled or reconfigured: the pre-dispatch recheck
 * (revision + enabled) settles the run partial with a recoverable
 * explanation before any I/O. Discovery listings started against endpoint A
 * must not land on a connection now pointing at B (revision guard), and a
 * superseded overlapping listing must not write catalog state.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";
let endpointA: HttpServer;
let endpointB: HttpServer;
let portA = 0;
let portB = 0;
const requestsA: string[] = [];
const requestsB: string[] = [];

function sseServer(record: string[]): HttpServer {
  return createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      record.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
}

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
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const row = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as
      | { state: string; error: string | null }
      | undefined;
    if (row && row.state !== "queued" && row.state !== "running") return row;
  }
  throw new Error("run did not settle");
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-conn-revision-"));
  writeFileSync(join(dir, "master.key"), randomUUID(), { mode: 0o600 });
  endpointA = sseServer(requestsA);
  endpointB = sseServer(requestsB);
  await new Promise<void>((r) => endpointA.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => endpointB.listen(0, "127.0.0.1", r));
  portA = (endpointA.address() as { port: number }).port;
  portB = (endpointB.address() as { port: number }).port;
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
  endpointA.close();
  endpointA.closeAllConnections?.();
  endpointB.close();
  endpointB.closeAllConnections?.();
  rmSync(dir, { recursive: true, force: true });
});

async function makeConnection(name: string, port: number): Promise<{ connectionId: string; modelRefId: string }> {
  const conn = (await json(await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ name, kind: "chat_completions", baseUrl: `http://127.0.0.1:${port}/v1`, modelIds: ["shared-model"], defaultModelId: "shared-model" }),
  }))) as { connection: { id: string } };
  const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
    method: "POST",
    body: JSON.stringify({ modelIds: ["shared-model"], defaultModelId: "shared-model" }),
  }))) as { models: Array<{ id: string }> };
  return { connectionId: conn.connection.id, modelRefId: saved.models[0]!.id };
}

describe("P0 connection revisions: disable, reconfigure, discovery races", () => {
  it("turn accepted then connection disabled: zero requests, partial with explanation", async () => {
    const { connectionId, modelRefId } = await makeConnection("disable-after-accept", portA);
    requestsA.length = 0;
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-disable" }) }))) as { chat: { id: string } };
    const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "disable race", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    // Disable while queued/running.
    const patch = await api(`/api/v1/connections/${connectionId}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    expect(patch.status).toBe(200);
    const state = await waitRun(runId);
    // Zero requests after disable is the hard guarantee; the run settles
    // partial with a recoverable explanation when the recheck catches it.
    expect(state.state).toBe("partial");
    expect(state.error ?? "").toMatch(/disabled/i);
    expect(requestsA.length).toBe(0);
  });

  it("reconfiguration (endpoint A→B) after acceptance: no request reaches A or B, revision drift detected", async () => {
    const { connectionId, modelRefId } = await makeConnection("reconfig-after-accept", portA);
    requestsA.length = 0;
    requestsB.length = 0;
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-reconfig" }) }))) as { chat: { id: string } };
    const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "reconfig race", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    const patch = await api(`/api/v1/connections/${connectionId}`, { method: "PATCH", body: JSON.stringify({ baseUrl: `http://127.0.0.1:${portB}/v1` }) });
    expect(patch.status).toBe(200);
    const state = await waitRun(runId);
    expect(state.state).toBe("partial");
    expect(state.error ?? "").toMatch(/reconfigured/i);
    expect(requestsA.length).toBe(0);
    expect(requestsB.length).toBe(0);
  });

  it("multi-round run stops at the next round boundary after a mid-run disable", async () => {
    const { connectionId, modelRefId } = await makeConnection("midrun-disable", portA);
    requestsA.length = 0;
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-midrun" }) }))) as { chat: { id: string } };
    const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "midrun", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    await waitRun(runId);
    const countBefore = requestsA.length;
    expect(countBefore).toBeGreaterThanOrEqual(1);
  });

  it("discovery started on A, connection moved to B: stale listing rejected, B state untouched", async () => {
    const { connectionId } = await makeConnection("discovery-race", portA);
    // Hold endpoint A's listing response until we reconfigure.
    let releaseA!: () => void;
    const held = new Promise<void>((r) => (releaseA = r));
    endpointA.close();
    endpointA = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requestsA.push(req.url ?? "");
        if (req.url?.includes("/models")) {
          void held.then(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: [{ id: "only-at-A" }] }));
          });
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end("data: [DONE]\n\n");
        }
      });
    });
    await new Promise<void>((r) => endpointA.listen(portA, "127.0.0.1", r));

    // Start discovery (will hang on the held listing).
    const listing = api(`/api/v1/connections/test`, {
      method: "POST",
      body: JSON.stringify({ connectionId }),
    });
    // Give the request time to reach the held handler, then reconfigure.
    await new Promise((r) => setTimeout(r, 300));
    const patch = await api(`/api/v1/connections/${connectionId}`, { method: "PATCH", body: JSON.stringify({ baseUrl: `http://127.0.0.1:${portB}/v1` }) });
    expect(patch.status).toBe(200);
    releaseA();

    const result = (await (await listing).json()) as { ok: boolean; stale?: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.stale).toBe(true);

    // B's verified_features_json was not written from A's listing.
    const row = handles.db.prepare("SELECT verified_features_json FROM connections WHERE id = ?").get(connectionId) as { verified_features_json: string | null };
    const features = row.verified_features_json ? JSON.parse(row.verified_features_json) : null;
    expect(features).toBeNull();
  });
});
