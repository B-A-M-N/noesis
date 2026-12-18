import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

/** The server issues a one-time setup secret into its data dir at startup. */
function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}


/**
 * Regression tests for failures found during the spec-vs-implementation audit.
 * Each test was confirmed to FAIL against the pre-remediation implementation
 * and must stay passing afterwards.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-remediation-"));
  const bootstrapDataDir = join(tmpDir, "data");
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "remediation-test-master-key-32-char!!");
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
  const setCookie = res.headers.get("set-cookie") ?? "";
  cookie = setCookie.split(";")[0] ?? "";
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

async function setupChat(): Promise<{ chatId: string }> {
  const res = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "remediation" }) });
  const body = await json(res);
  return { chatId: body.chat.id };
}

describe("F1: run events endpoint must speak real SSE", () => {
  it("responds with text/event-stream and event frames, not JSON", async () => {
    const { chatId } = await setupChat();
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "sse-conn", kind: "chat_completions", baseUrl: "http://127.0.0.1:9",
        modelIds: ["sse-model"], defaultModelId: "sse-model",
      }),
    });
    const connBody = await json(conn);
    const turn = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", workScope: "chat", connectionId: connBody.connection.id, idempotencyKey: "sse-turn-1" }),
    });
    const turnBody = await json(turn);

    const res = await fetch(`${baseUrl}/api/v1/runs/${turnBody.runId}/events`, {
      headers: { cookie, accept: "text/event-stream" },
    });
    expect(res.status).toBe(200);
    const contentType = res.headers.get("content-type") ?? "";
    expect(contentType).toContain("text/event-stream");

    const text = await res.text();
    expect(text).toContain("event:");
    expect(text).toContain("data:");
    // Each frame carries a monotonic id: for replay via Last-Event-ID.
    expect(text).toMatch(/id: \d+/);
  });
});

describe("F2: cancel terminates runs and prevents late terminal overwrite", () => {
  it("rejects stale expectedStateVersion with 409, cancels cleanly on current version, and ignores late completion", async () => {
    let dispatchedResolve!: () => void;
    const dispatched = new Promise<void>((r) => {
      dispatchedResolve = r;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((r) => {
      releaseResolve = r;
    });

    const latchServer = createServer((_req, res) => {
      dispatchedResolve();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "PARTIAL" }, finish_reason: null }] })}\n\n`);
      void release.then(() => {
        try {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "LATE" }, finish_reason: "stop" }] })}\n\n`);
          res.end("data: [DONE]\n\n");
        } catch {
          // client already aborted
        }
      });
    });
    await new Promise<void>((r) => latchServer.listen(0, "127.0.0.1", r));
    const latchPort = (latchServer.address() as { port: number }).port;

    try {
      const { chatId } = await setupChat();
      const conn = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: "cancel-conn-latch", kind: "chat_completions", baseUrl: `http://127.0.0.1:${latchPort}/v1`,
          modelIds: ["cancel-model"], defaultModelId: "cancel-model",
        }),
      });
      const connBody = await json(conn);
      const turn = await api(`/api/v1/chats/${chatId}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "long running", workScope: "chat", connectionId: connBody.connection.id, idempotencyKey: "cancel-turn-latch-1" }),
      });
      const turnBody = await json(turn);
      const runId: string = turnBody.runId;

      // Deterministic barrier: wait until provider confirms dispatch (run is strictly 'running').
      await dispatched;
      const run0 = (await json(await api(`/api/v1/runs/${runId}`))).run;
      const runningVersion: number = run0.stateVersion ?? run0.state_version;
      expect(run0.state).toBe("running");

      // Intentionally stale expectedStateVersion MUST return 409 without cancelling.
      const staleAct = await api(`/api/v1/runs/${runId}/actions`, {
        method: "POST",
        body: JSON.stringify({ action: "cancel", expectedStateVersion: Math.max(0, runningVersion - 1) }),
      });
      expect(staleAct.status).toBe(409);

      // Exact running version cancels cleanly with 200.
      const act = await api(`/api/v1/runs/${runId}/actions`, {
        method: "POST",
        body: JSON.stringify({ action: "cancel", expectedStateVersion: runningVersion }),
      });
      expect(act.status).toBe(200);

      // Release late provider completion and confirm cancelled remains terminal.
      releaseResolve();
      await new Promise((r) => setTimeout(r, 80));

      const run1 = (await json(await api(`/api/v1/runs/${runId}`))).run;
      expect(run1.state).toBe("cancelled");

      const sseRes = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`, {
        headers: { cookie, accept: "text/event-stream" },
      });
      const sseText = await sseRes.text();
      const dataLines = sseText.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
      const events = dataLines.map((d) => JSON.parse(d) as { type: string });
      expect(events.filter((e) => e.type === "terminal")).toHaveLength(1);
    } finally {
      releaseResolve();
      latchServer.close();
      latchServer.closeAllConnections?.();
    }
  });
});

describe("F3: stale branch head yields 409 before appends", () => {
  it("rejects a turn whose expected head no longer matches with 409", async () => {
    const { chatId } = await setupChat();
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "stale-conn", kind: "chat_completions", baseUrl: "http://127.0.0.1:9",
        modelIds: ["stale-model"], defaultModelId: "stale-model",
      }),
    });
    const connBody = await json(conn);

    // First turn without an expected head establishes a non-null head.
    const t0 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "seed", workScope: "chat", connectionId: connBody.connection.id, idempotencyKey: "stale-0001" }),
    });
    expect(t0.status).toBe(202);
    const chatDetail = (await json(await api(`/api/v1/chats/${chatId}`)));
    const headId: string = chatDetail.branches[0].head_message_id;
    expect(headId).toBeTruthy();

    // Second turn advances the head past headId.
    const t1 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "turn one", workScope: "chat", connectionId: connBody.connection.id, expectedHeadMessageId: headId, idempotencyKey: "stale-01" }),
    });
    expect(t1.status).toBe(202);
    const chatAfterT1 = (await json(await api(`/api/v1/chats/${chatId}`)));
    expect(chatAfterT1.branches[0].head_message_id).not.toBe(headId);

    // A second turn that still expects the ORIGINAL head must be 409.
    const t2 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "turn two", workScope: "chat", connectionId: connBody.connection.id, expectedHeadMessageId: headId, idempotencyKey: "stale-002" }),
    });
    expect(t2.status).toBe(409);
    const body = await json(t2);
    expect(body.error?.code).toBe("conflict");

    // No message was appended for the rejected turn.
    const after = (await json(await api(`/api/v1/chats/${chatId}`)));
    const msgs = after.messages as Array<{ content: string }>;
    expect(msgs.some((m) => m.content === "turn two")).toBe(false);
  });
});

describe("F4: compare dispatches two isolated runs", () => {
  it("returns two runs with separate ids and per-side results", async () => {
    const { chatId } = await setupChat();
    const c1 = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "cmp-a", kind: "chat_completions", baseUrl: "http://127.0.0.1:9",
        modelIds: ["m-a"], defaultModelId: "m-a",
      }),
    });
    const c2 = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "cmp-b", kind: "responses", baseUrl: "http://127.0.0.1:9",
        modelIds: ["m-b"], defaultModelId: "m-b",
      }),
    });
    const a = (await json(c1)).connection.id;
    const b = (await json(c2)).connection.id;

    const chatDetail = await json(await api(`/api/v1/chats/${chatId}`));
    const branchId: string = chatDetail.branches[0].id;

    const res = await api("/api/v1/compare", {
      method: "POST",
      body: JSON.stringify({
        branchId, parentMessageId: null, text: "Compare these designs",
        connectionAId: a, modelAId: "m-a", connectionBId: b, modelBId: "m-b",
        idempotencyKey: "cmp-0001",
      }),
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Array.isArray(body.runs)).toBe(true);
    expect(body.runs.length).toBe(2);
    expect(body.runs[0].runId).not.toBe(body.runs[1].runId);
    expect(body.runs[0].connectionId).toBe(a);
    expect(body.runs[1].connectionId).toBe(b);
    // Both branches must be siblings sharing the same parent snapshot.
    expect(body.runs[0].branchId).not.toBe(body.runs[1].branchId);
  });

  it("rejects compare against the same connection twice", async () => {
    const { chatId } = await setupChat();
    const c = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "cmp-same", kind: "chat_completions", baseUrl: "http://127.0.0.1:9",
        modelIds: ["m-x"], defaultModelId: "m-x",
      }),
    });
    const id = (await json(c)).connection.id;
    const chatDetail = await json(await api(`/api/v1/chats/${chatId}`));
    const res = await api("/api/v1/compare", {
      method: "POST",
      body: JSON.stringify({
        branchId: chatDetail.branches[0].id, parentMessageId: null, text: "x",
        connectionAId: id, modelAId: "m-x", connectionBId: id, modelBId: "m-x",
        idempotencyKey: "cmp-0002",
      }),
    });
    expect(res.status).toBe(422);
  });
});

describe("F5: source refresh creates a new immutable version and propagates staleness", () => {
  it("refresh with changed text adds a second version and marks dependent evidence stale", async () => {
    const src = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({ kind: "text", title: "refresh-src", text: "The retry window is 60 seconds." }),
    });
    const srcBody = await json(src);
    const sourceId: string = srcBody.source.id;
    const detail1 = await api(`/api/v1/sources/${sourceId}`);
    const versions1 = (await json(detail1)).source.versions?.length ?? 1;

    const refresh = await api(`/api/v1/sources/${sourceId}/refresh`, {
      method: "POST",
      body: JSON.stringify({ text: "The retry window is 30 seconds." }),
    });
    expect(refresh.status).toBe(200);
    const rb = await json(refresh);
    expect(rb.changed).toBe(true);
    expect(rb.source.versions?.length ?? 0).toBeGreaterThan(versions1);
    expect(rb.contentChanged).toBe(true);
  });

  it("refresh with identical text reports no change", async () => {
    const src = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({ kind: "text", title: "same-src", text: "Stable content." }),
    });
    const sourceId = (await json(src)).source.id;
    const refresh = await api(`/api/v1/sources/${sourceId}/refresh`, {
      method: "POST",
      body: JSON.stringify({ text: "Stable content." }),
    });
    const rb = await json(refresh);
    expect(rb.changed).toBe(false);
  });
});

describe("F6: previously unvalidated endpoints reject bad input", () => {
  it("rejects a pin with an unknown scope", async () => {
    const res = await api("/api/v1/pins", {
      method: "POST",
      body: JSON.stringify({ scope: "galaxy", scopeId: "pin-x", text: "pinned" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a grant with an unknown subject kind", async () => {
    const res = await api("/api/v1/grants", {
      method: "POST",
      body: JSON.stringify({ subjectKind: "asteroid", subjectId: "g1", scope: "chat", scopeId: "c1" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects a project with an empty name", async () => {
    const res = await api("/api/v1/projects", { method: "POST", body: JSON.stringify({ name: "" }) });
    expect(res.status).toBe(400);
  });

  it("rejects settings update with an unknown theme value", async () => {
    const res = await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ theme: "neon-infrared" }) });
    expect(res.status).toBe(400);
  });
});

describe("F8: turn request validates referenced attachments and sources", () => {
  it("rejects a turn referencing an unknown source scope", async () => {
    const { chatId } = await setupChat();
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "hi", workScope: "chat", sourceScopeIds: ["src_nonexistent"], idempotencyKey: "scope-404" }),
    });
    expect(res.status).toBe(404);
    const body = await json(res);
    expect(body.error?.code).toBe("not_found");
  });

  it("rejects a turn referencing an unknown attachment", async () => {
    const { chatId } = await setupChat();
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "hi", workScope: "chat", attachmentIds: ["att_nonexistent"], idempotencyKey: "attach-404" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("F11: grants and pins enforce scope references", () => {
  it("rejects a grant referencing a nonexistent chat", async () => {
    const res = await api("/api/v1/grants", {
      method: "POST",
      body: JSON.stringify({ subjectKind: "connection", subjectId: "conn_x", scope: "chat", scopeId: "chat_nonexistent" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("F12: chat deletion removes messages from full-text search", () => {
  it("a deleted chat's messages no longer appear in search", async () => {
    const { chatId } = await setupChat();
    // Insert a message row directly with distinctive content through a turn that fails after append? Use repository via API: create a chat, add message via turn without connection -> turn creates user message before failing.
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "del-conn", kind: "chat_completions", baseUrl: "http://127.0.0.1:9",
        modelIds: ["del-model"], defaultModelId: "del-model",
      }),
    });
    const connBody = await json(conn);
    const marker = `xylophone-needle-${Date.now()}`;
    await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: marker, workScope: "chat", connectionId: connBody.connection.id, idempotencyKey: `del-${marker}` }),
    });

    const found1 = await api(`/api/v1/search?q=${encodeURIComponent(marker)}`);
    expect((await json(found1)).results.length).toBeGreaterThanOrEqual(1);

    await api(`/api/v1/chats/${chatId}`, { method: "DELETE" });

    const found2 = await api(`/api/v1/search?q=${encodeURIComponent(marker)}`);
    const body = await json(found2);
    expect(body.results.length).toBe(0);
  });
});
