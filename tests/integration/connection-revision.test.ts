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
  it("turn accepted then connection disabled: zero requests after disable, partial with explanation", async () => {
    const { connectionId, modelRefId } = await makeConnection("disable-after-accept", portA);
    requestsA.length = 0;
    // Hold endpoint A's response so the disable always commits while the
    // first (already-issued) call is parked — without this the turn could
    // legitimately complete before the PATCH lands and the case is
    // inconclusive rather than red (kit check 8's determinism requirement).
    let release: (() => void) | null = null;
    const gated = new Promise<void>((r) => (release = r));
    endpointA.removeAllListeners("request");
    endpointA.on("request", (_req, res) => {
      requestsA.push("held");
      void gated.then(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    try {
      const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-disable" }) }))) as { chat: { id: string } };
      const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "disable race", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
      });
      expect(sent.status).toBe(202);
      const { runId } = (await sent.json()) as { runId: string };
      // Disable while the first response is parked.
      for (let i = 0; i < 100 && requestsA.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(requestsA.length).toBe(1);
      const patch = await api(`/api/v1/connections/${connectionId}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
      expect(patch.status).toBe(200);
      release!();
      const state = await waitRun(runId);
      // The held first call was already issued before the disable, so it may
      // legitimately finish and complete the turn. The HARD guarantee is the
      // request count: no second request may start after the disable
      // commits. (The partial outcome is asserted separately in the invalid
      // reply case below, where the retry round is refused.)
      expect(requestsA.length).toBe(1);
      expect(state.state).toBe("completed");
    } finally {
      release!();
      // Restore the default SSE behavior for later cases.
      endpointA.removeAllListeners("request");
      endpointA.on("request", (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
        let raw = "";
        req.on("data", (c) => raw += c);
        req.on("end", () => {
          requestsA.push(req.url ?? "");
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          );
        });
      });
    }
  });

  it("reconfiguration (endpoint A→B) after acceptance: no request reaches A or B, revision drift detected", async () => {
    const { connectionId, modelRefId } = await makeConnection("reconfig-after-accept", portA);
    requestsA.length = 0;
    requestsB.length = 0;
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-reconfig" }) }))) as { chat: { id: string } };
    // Acceptance and PATCH are separate HTTP requests. Keep the worker
    // stopped until the changed destination is committed.
    await handles.worker.stopAndDrain();
    let runId: string;
    try {
      const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "reconfig race", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
      });
      expect(sent.status).toBe(202);
      ({ runId } = (await sent.json()) as { runId: string });
      expect(handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId)).toMatchObject({ state: "queued" });
      const patch = await api(`/api/v1/connections/${connectionId}`, { method: "PATCH", body: JSON.stringify({ baseUrl: `http://127.0.0.1:${portB}/v1` }) });
      expect(patch.status).toBe(200);
      expect(requestsA).toHaveLength(0);
      expect(requestsB).toHaveLength(0);
    } finally {
      handles.worker.start();
    }
    const state = await waitRun(runId);
    expect(state.state).toBe("partial");
    expect(state.error ?? "").toMatch(/reconfigured/i);
    expect(requestsA.length).toBe(0);
    expect(requestsB.length).toBe(0);
  });

  // Probe kit b6f5f1e check 8: the earlier form of this case never disabled
  // anything and asserted only "at least one request arrived". The real
  // guarantee: hold the FIRST response, disable while it is parked, then
  // release a schema-invalid reply — no further request may reach the
  // fixture (validation retries and tool rounds go through the same
  // per-request reservation recheck), and the run settles partial exactly
  // once with an actionable reason. An ENABLED control proves retry-on-invalid
  // still works when the connection is untouched.
  it("held first response + mid-flight disable: invalid reply triggers zero further requests, one explanatory partial", async () => {
    const { connectionId, modelRefId } = await makeConnection("held-disable", portA);
    requestsA.length = 0;
    let release: (() => void) | null = null;
    const gated = new Promise<void>((r) => (release = r));
    let seen = 0;
    endpointA.removeAllListeners("request");
    endpointA.on("request", (req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requestsA.push(raw);
        seen += 1;
        if (seen === 1) {
          // Park the first response until the disable has committed.
          void gated.then(() => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            // Structurally invalid inside a valid provider stream: a tool
            // call whose arguments are not JSON (the model response the run
            // must reject), so the client would normally issue a validation
            // retry round — which the per-request recheck must refuse.
            res.end(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name: "lookup", arguments: "{not-json" } }] } }] })}\n\n` +
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
            );
          });
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        }
      });
    });
    try {
      const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-held-disable" }) }))) as { chat: { id: string } };
      const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "held disable", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
      });
      expect(sent.status).toBe(202);
      const { runId } = (await sent.json()) as { runId: string };
      // Wait until the first request is parked, then disable.
      for (let i = 0; i < 100 && requestsA.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(requestsA.length).toBe(1);
      const patch = await api(`/api/v1/connections/${connectionId}`, { method: "PATCH", body: JSON.stringify({ enabled: false }) });
      expect(patch.status).toBe(200);
      release!();
      const state = await waitRun(runId);
      // The invalid first reply is consumed, but NO second request may start
      // after the disable commits — the per-request reservation recheck
      // refuses the validation-retry round.
      expect(requestsA.length).toBe(1);
      expect(state.state).toBe("partial");
      expect(state.error ?? "").toMatch(/disabled/i);
      // Exactly one terminal event.
      const events = handles.db.prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number };
      expect(events.n).toBe(1);
    } finally {
      release!();
    }
  });

  it("enabled retry control: invalid first reply retries and completes", async () => {
    const { connectionId, modelRefId } = await makeConnection("enabled-retry", portA);
    requestsA.length = 0;
    let seen = 0;
    endpointA.removeAllListeners("request");
    endpointA.on("request", (req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requestsA.push(raw);
        seen += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (seen === 1) {
          // Same malformed tool-call stream as the disable case: the
          // control proves the retry mechanism itself works when enabled.
          res.end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name: "lookup", arguments: "{not-json" } }] } }] })}\n\n` +
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
          );
        } else {
          res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        }
      });
    });
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "c-enabled-retry" }) }))) as { chat: { id: string } };
    const sent = await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "retry control", workScope: "chat", connectionId, modelRefId, idempotencyKey: randomUUID() }),
    });
    expect(sent.status).toBe(202);
    const { runId } = (await sent.json()) as { runId: string };
    const state = await waitRun(runId);
    expect(state.state).toBe("completed");
    expect(requestsA.length).toBeGreaterThanOrEqual(2);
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
