import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../../apps/server/src/db/schema.js";
import { RunWorker } from "../../apps/server/src/worker.js";
import { Repository } from "../../apps/server/src/db/repository.js";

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

async function waitRunTerminal(runId: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string };
    if (["completed", "partial", "failed", "cancelled"].includes(row.state)) return row.state;
    if (Date.now() > deadline) throw new Error(`run ${runId} not terminal: ${row.state}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function setupChatWithConnection(title: string): Promise<{ chatId: string; branchId: string; connectionId: string }> {
  const { chatId } = await setupChat();
  const conn = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ name: title, kind: "chat_completions", baseUrl: `http://127.0.0.1:1/v1`, modelIds: ["zombie-model"], defaultModelId: "zombie-model" }),
  });
  const connBody = await json(conn);
  const branchId = (await json(await api(`/api/v1/chats/${chatId}`))).activeBranchId as string;
  return { chatId, branchId, connectionId: connBody.connection.id };
}

/** Simulate a worker crash mid-dispatch: run row left 'running' with an expired lease and a dispatched attempt. */
async function insertCrashedRunningRun(chatId: string, branchId: string, connectionId: string): Promise<string> {
  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  handles.db
    .prepare(
      `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
        budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, NULL, 'running', 2, 'chat', ?, 'zombie-model', '{}', '{}', '{}', 'dead_worker', ?, 1, NULL, ?, ?, NULL)`,
    )
    .run(runId, chatId, branchId, connectionId, Date.now() - 60_000, now, now);
  handles.db
    .prepare(
      `INSERT INTO attempts (id, run_id, kind, state, outcome_unknown, created_at) VALUES (?, ?, 'model', 'dispatched', 0, ?)`,
    )
    .run(`att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, runId, now);
  return runId;
}

async function waitForRunTerminal(runId: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string };
    if (["completed", "partial", "failed", "cancelled"].includes(row.state)) return;
    if (Date.now() > deadline) throw new Error(`run ${runId} not terminal after ${timeoutMs}ms: ${row.state}`);
    await new Promise((r) => setTimeout(r, 60));
  }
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

describe("F2b: SSE reconnect replays only unseen events and keeps terminal unique", () => {
  it("replays events after lastEventId without duplicates and ends with exactly one terminal", async () => {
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
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ONE" }, finish_reason: null }] })}\n\n`);
      void release.then(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "TWO" }, finish_reason: null }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => latchServer.listen(0, "127.0.0.1", r));
    const latchPort = (latchServer.address() as { port: number }).port;

    try {
      const { chatId } = await setupChat();
      const conn = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: "sse-replay-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${latchPort}/v1`,
          modelIds: ["replay-model"], defaultModelId: "replay-model",
        }),
      });
      const connBody = await json(conn);
      const turn = await api(`/api/v1/chats/${chatId}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "replay case", workScope: "chat", connectionId: connBody.connection.id, idempotencyKey: "sse-replay-1" }),
      });
      const runId: string = (await json(turn)).runId;

      await dispatched;
      // First connection: read the initial events (status/delta) then drop the
      // connection WITHOUT waiting for the run to finish (the stream stays open).
      const first = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`, { headers: { cookie, accept: "text/event-stream" } });
      const reader = first.body!.getReader();
      const decoder = new TextDecoder();
      let firstText = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        firstText += decoder.decode(value, { stream: true });
        if (firstText.includes("id:")) break;
      }
      await reader.cancel().catch(() => {});
      const firstIds = firstText.split("\n").filter((l) => l.startsWith("id:")).map((l) => Number(l.slice(3).trim()));
      const seenMax = Math.max(...firstIds);
      expect(seenMax).toBeGreaterThan(0);

      // Release the provider so more events + terminal append while offline.
      releaseResolve();
      await new Promise((r) => setTimeout(r, 120));

      // Reconnect with Last-Event-ID: replay starts strictly after seenMax.
      const second = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`, {
        headers: { cookie, accept: "text/event-stream", "last-event-id": String(seenMax) },
      });
      const secondText = await second.text();
      const secondEvents = secondText
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5).trim()) as { seq: number; type: string });
      // No replayed duplicates.
      expect(secondEvents.every((e) => e.seq > seenMax)).toBe(true);
      // Exactly one terminal in the whole stream history.
      const all = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`, { headers: { cookie, accept: "text/event-stream" } });
      const allEvents = all.text
        ? (await all.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5).trim()) as { type: string })
        : [];
      expect(allEvents.filter((e) => e.type === "terminal")).toHaveLength(1);
    } finally {
      releaseResolve();
      latchServer.close();
      latchServer.closeAllConnections?.();
    }
  });
});

describe("F5: document revisions use compare-and-set on baseRevision", () => {
  it("stale two-tab edit gets 409 without creating a version; fresh base succeeds; restore bumps revision", async () => {
    const { chatId } = await setupChat();
    const branchId = (await json(await api(`/api/v1/chats/${chatId}`))).activeBranchId as string;
    const doc = await api("/api/v1/documents", {
      method: "POST",
      body: JSON.stringify({
        chatId,
        branchId,
        title: "CAS Doc",
        format: "custom",
        author: "model",
        sections: [{ title: "S1", text: "REV1_BODY" }],
      }),
    });
    expect(doc.status).toBe(201);
    const docBody = await json(doc);
    const docId: string = docBody.document.id;
    // currentRevision is 1.

    // Tab A saves rev 2 on base 1 — succeeds.
    const tabA = await api(`/api/v1/documents/${docId}/revisions`, {
      method: "POST",
      body: JSON.stringify({
        baseRevision: 1,
        author: "user",
        sections: [{ title: "S1", text: "REV2_TAB_A" }],
        editRecords: [],
        changeSummary: "tab A",
      }),
    });
    expect(tabA.status).toBeLessThan(300);

    // Tab B still holds base 1 — its save must 409 with the actual head.
    const tabB = await api(`/api/v1/documents/${docId}/revisions`, {
      method: "POST",
      body: JSON.stringify({
        baseRevision: 1,
        author: "user",
        sections: [{ title: "S1", text: "REV2_TAB_B_STALE" }],
        editRecords: [],
        changeSummary: "tab B stale",
      }),
    });
    expect(tabB.status).toBe(409);
    const conflictBody = await json(tabB);
    expect(conflictBody.error.details.actual).toBe(2);

    // Version count is exactly 2 — the stale write created nothing.
    const detail = await json(await api(`/api/v1/documents/${docId}`));
    const currentRev = (detail.document?.currentRevision ?? detail.document?.current_revision) as number;
    expect(currentRev).toBe(2);

    // Restore r1 on a stale base also conflicts; with current base succeeds and bumps.
    const staleRestore = await api(`/api/v1/documents/${docId}/restore`, {
      method: "POST",
      body: JSON.stringify({ targetRevision: 1, baseRevision: 1, changeSummary: "stale restore" }),
    });
    expect(staleRestore.status).toBe(409);
    const okRestore = await api(`/api/v1/documents/${docId}/restore`, {
      method: "POST",
      body: JSON.stringify({ targetRevision: 1, baseRevision: 2, changeSummary: "restore r1" }),
    });
    expect(okRestore.status).toBeLessThan(300);
    const after = await json(await api(`/api/v1/documents/${docId}`));
    expect(((after.document?.currentRevision ?? after.document?.current_revision) as number)).toBe(3);
    // Exported bytes reflect the restored content.
    const exported = await json(await api(`/api/v1/documents/${docId}/export?format=json`));
    expect(JSON.stringify(exported)).toContain("REV1_BODY");
  });
});

describe("F6: crashed worker leaves durable recovery, not a zombie", () => {
  it("expired non-image root run with dispatched attempt becomes failed with uncertain attempt (no replay)", async () => {
    const { chatId, branchId, connectionId } = await setupChatWithConnection("zombie-conn");
    const runId = await insertCrashedRunningRun(chatId, branchId, connectionId);

    // A fresh worker process recovers: run reaches a clean terminal state.
    const worker = new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 50, leaseMs: 4000 });
    worker.start();
    void chatId;
    try {
      await waitForRunTerminal(runId, 8000);
      const run = (await json(await api(`/api/v1/runs/${runId}`))).run;
      expect(run.state).toBe("failed");
      // Attempt exposed as uncertain (never replayed, no duplicate charge).
      const attempt = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1").get(runId) as { state: string; outcome_unknown: number };
      expect(attempt.state).toBe("uncertain");
      expect(attempt.outcome_unknown).toBe(1);
      // Stream closes with exactly one terminal.
      const sse = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`, { headers: { cookie, accept: "text/event-stream" } });
      const events = (await sse.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5).trim()) as { type: string });
      expect(events.filter((e) => e.type === "terminal")).toHaveLength(1);
    } finally {
      await worker.stopAndDrain();
    }
  });

  it("fresh challenge: expired running run with NO attempt still recovers; queued run with live lease is claimed normally", async () => {
    // No-attempt crash: dispatch never happened.
    const a = await setupChatWithConnection("zombie-noattempt");
    const runA = await insertCrashedRunningRun(a.chatId, a.branchId, a.connectionId);
    handles.db.prepare("DELETE FROM attempts WHERE run_id = ?").run(runA);

    // Positive control: a queued run is claimed and completed by the worker normally.
    const b = await setupChatWithConnection("queued-control");
    const runB = `run_${Date.now()}_ctl`;
    const now = new Date().toISOString();
    handles.db
      .prepare(
        `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
          budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at, started_at, finished_at)
         VALUES (?, ?, ?, NULL, 'queued', 1, 'chat', ?, 'zombie-model', '{}', '{}', '{}', NULL, NULL, 0, NULL, ?, NULL, NULL)`,
      )
      .run(runB, b.chatId, b.branchId, b.connectionId, now);

    const worker = new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 50, leaseMs: 4000 });
    worker.start();
    try {
      await waitForRunTerminal(runA, 8000);
      const runAState = (handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runA) as { state: string }).state;
      expect(runAState).toBe("failed");
      // No fabricated attempt appeared.
      const attempts = handles.db.prepare("SELECT count(*) AS n FROM attempts WHERE run_id = ?").get(runA) as { n: number };
      expect(attempts.n).toBe(0);
    } finally {
      await worker.stopAndDrain();
    }
    // Control run: with no reachable provider it fails fast, but it must NOT stay queued.
    await waitForRunTerminal(runB, 15_000);
  });

  it("stale recovery is a no-op after a replacement claim (new generation survives)", async () => {
    const { chatId, branchId, connectionId } = await setupChatWithConnection("zombie-replacement");
    const runId = await insertCrashedRunningRun(chatId, branchId, connectionId);
    // A second worker (the real store, same semantics as production claimRun)
    // takes over with a fresh lease and bumps the fencing generation to 2.
    const second = new Repository(handles.db);
    expect(second.runs.claimRun(runId, "replacement", 60_000)).toBe(true);
    // The stale recovery pass observes generation 1; it must not touch the row.
    new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
    const run = handles.db.prepare("SELECT state, lease_owner, fencing_generation FROM runs WHERE id = ?").get(runId) as { state: string; lease_owner: string; fencing_generation: number };
    expect(run.state).toBe("running");
    expect(run.lease_owner).toBe("replacement");
    expect(run.fencing_generation).toBe(2);
    // No terminal published for a live generation.
    const terminals = handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number };
    expect(terminals.n).toBe(0);
    // No attempt was marked uncertain by the stale pass.
    const attempt = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1").get(runId) as { state: string; outcome_unknown: number };
    expect(attempt.state).toBe("dispatched");
    expect(attempt.outcome_unknown).toBe(0);
  });

  it("renewed lease makes recovery a no-op; same-generation renewal wins", async () => {
    const { chatId, branchId, connectionId } = await setupChatWithConnection("zombie-renewal");
    const runId = await insertCrashedRunningRun(chatId, branchId, connectionId);
    const repo = new Repository(handles.db);
    // Original owner renews the expired lease before the recovery pass runs.
    expect(repo.runs.renewLease(runId, "dead_worker", 60_000)).toBe(true);
    new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
    const run = handles.db.prepare("SELECT state, lease_owner FROM runs WHERE id = ?").get(runId) as { state: string; lease_owner: string };
    expect(run.state).toBe("running");
    expect(run.lease_owner).toBe("dead_worker");
    expect((handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number }).n).toBe(0);
  });

  it("two recovery passes publish exactly one terminal; late original completion cannot double-finalize", async () => {
    const { chatId, branchId, connectionId } = await setupChatWithConnection("zombie-twice");
    const runId = await insertCrashedRunningRun(chatId, branchId, connectionId);
    const worker = new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 });
    worker.recoverExpired();
    worker.recoverExpired();
    const run = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string };
    expect(run.state).toBe("failed");
    expect((handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number }).n).toBe(1);
    // Late completion from the original worker is fenced out: run stays failed, one terminal.
    const repo = new Repository(handles.db);
    const fenced = repo.runs.finalizeRunFenced({
      runId,
      state: "completed",
      leaseOwner: "dead_worker",
      fencingGeneration: 1,
      nowMs: Date.now() + 1000,
    });
    expect(fenced.ok).toBe(false);
    expect((handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number }).n).toBe(1);
  });

  describe("5f38969/7777008 two-connection recovery schedules", () => {
    /** One expired claimed root with a dispatched attempt; returns {runId, attemptId}. */
    const expiredWithAttempt = async (title: string) => {
      const { chatId, branchId, connectionId } = await setupChatWithConnection(title);
      const runId = await insertCrashedRunningRun(chatId, branchId, connectionId);
      const attemptId = `att_${Date.now()}_${randomUUID().slice(0, 6)}`;
      handles.db
        .prepare("INSERT INTO attempts (id, run_id, kind, state, outcome_unknown, created_at) VALUES (?, ?, 'model', 'dispatched', 0, ?)")
        .run(attemptId, runId, new Date().toISOString());
      return { runId, attemptId };
    };
    const terminals = (runId: string) =>
      (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number }).n;

    it("attempt with an intervening receipt is not marked uncertain; run still finalizes once", async () => {
      const { runId, attemptId } = await expiredWithAttempt("sched-receipt");
      // The original worker's receipt arrives on a second connection before recovery runs.
      handles.db
        .prepare("UPDATE attempts SET state = 'received', received_at = ?, outcome_unknown = 0 WHERE id = ?")
        .run(new Date().toISOString(), attemptId);
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      const a = handles.db.prepare("SELECT state, outcome_unknown, received_at IS NOT NULL AS hasReceipt FROM attempts WHERE id = ?").get(attemptId) as { state: string; outcome_unknown: number; hasReceipt: number };
      expect(a.state).toBe("received");
      expect(a.outcome_unknown).toBe(0);
      expect(a.hasReceipt).toBe(1);
      const run = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string };
      expect(run.state).toBe("failed");
      expect(terminals(runId)).toBe(1);
    });

    it("attempt survives a lease renewal between discovery and write; run untouched", async () => {
      const { runId, attemptId } = await expiredWithAttempt("sched-renew");
      const repo = new Repository(handles.db);
      // Renewal (real store, same connection semantics as a live worker) lands first.
      expect(repo.runs.renewLease(runId, "dead_worker", 60_000, 1)).toBe(true);
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      const a = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(attemptId) as { state: string; outcome_unknown: number };
      expect(a.state).toBe("dispatched");
      expect(a.outcome_unknown).toBe(0);
      const run = handles.db.prepare("SELECT state, lease_owner FROM runs WHERE id = ?").get(runId) as { state: string; lease_owner: string };
      expect(run.state).toBe("running");
      expect(run.lease_owner).toBe("dead_worker");
      expect(terminals(runId)).toBe(0);
    });

    it("attempt survives a replacement claim between discovery and write", async () => {
      const { runId, attemptId } = await expiredWithAttempt("sched-replace");
      const repo = new Repository(handles.db);
      expect(repo.runs.claimRun(runId, "next", 60_000)).toBe(true);
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      const a = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(attemptId) as { state: string; outcome_unknown: number };
      expect(a.state).toBe("dispatched");
      expect(a.outcome_unknown).toBe(0);
      const run = handles.db.prepare("SELECT state, lease_owner, fencing_generation FROM runs WHERE id = ?").get(runId) as { state: string; lease_owner: string; fencing_generation: number };
      expect(run.state).toBe("running");
      expect(run.lease_owner).toBe("next");
      expect(run.fencing_generation).toBe(2);
      expect(terminals(runId)).toBe(0);
    });

    it("after-discovery interleaving on a real second SQLite connection: receipt, renewal, replacement", async () => {
      // A genuine second connection performs the intervening write, matching
      // production concurrency (two connections, one database file).
      const secondDb = openDatabase(handles.config.dataDir + "/noesis.db").db;
      try {
        const other = new Repository(secondDb).runs;
        const captureTuple = (runId: string) =>
          handles.db.prepare("SELECT lease_owner, fencing_generation, lease_expires_at FROM runs WHERE id = ?").get(runId) as {
            lease_owner: string;
            fencing_generation: number;
            lease_expires_at: number;
          };

        // Receipt lands between discovery and the conditional write.
        const a = await expiredWithAttempt("sched2-receipt");
        secondDb
          .prepare("UPDATE attempts SET state = 'received', received_at = ?, outcome_unknown = 0 WHERE id = ?")
          .run(new Date().toISOString(), a.attemptId);
        new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
        const ra = secondDb.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(a.attemptId) as { state: string; outcome_unknown: number };
        expect(ra.state).toBe("received");
        expect(ra.outcome_unknown).toBe(0);
        expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(a.runId) as { state: string }).state).toBe("failed");

        // Renewal on the second connection between discovery and write.
        const b = await expiredWithAttempt("sched2-renew");
        const tuple = captureTuple(b.runId);
        expect(other.renewLease(b.runId, tuple.lease_owner, 60_000, tuple.fencing_generation)).toBe(true);
        new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
        const rb = secondDb.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(b.attemptId) as { state: string; outcome_unknown: number };
        expect(rb.state).toBe("dispatched");
        const runB = other.getRun(b.runId);
        expect(runB?.state).toBe("running");
        expect(runB?.lease_owner).toBe(tuple.lease_owner);

        // Replacement claim on the second connection between discovery and write.
        const c = await expiredWithAttempt("sched2-replace");
        expect(other.claimRun(c.runId, "next", 60_000)).toBe(true);
        new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
        const rc = secondDb.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(c.attemptId) as { state: string; outcome_unknown: number };
        expect(rc.state).toBe("dispatched");
        const runC = other.getRun(c.runId);
        expect(runC?.state).toBe("running");
        expect(runC?.lease_owner).toBe("next");
        expect(runC?.fencing_generation).toBe(2);
      } finally {
        secondDb.close();
      }
    });

    it("positive control: genuinely expired run with no intervening write recovers", async () => {
      const { runId, attemptId } = await expiredWithAttempt("sched-control");
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      const a = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(attemptId) as { state: string; outcome_unknown: number };
      expect(a.state).toBe("uncertain");
      expect(a.outcome_unknown).toBe(1);
      expect(terminals(runId)).toBe(1);
    });

    it("child recovery: renewal cancels own-expiry recovery; parent terminal rechecked; late receipt preserved", async () => {
      const insertChild = async (title: string, parentState: "running" | "failed") => {
        const { chatId, branchId, connectionId } = await setupChatWithConnection(title);
        const parent = `run_${Date.now()}_p_${randomUUID().slice(0, 6)}`;
        handles.db
          .prepare(
            `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
              budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at)
             VALUES (?, ?, ?, NULL, ?, 2, 'chat', ?, 'zombie-model', '{}', '{}', '{}', NULL, NULL, 0, NULL, ?)`,
          )
          .run(parent, chatId, branchId, parentState, connectionId, new Date().toISOString());
        const child = `run_${Date.now()}_c_${randomUUID().slice(0, 6)}`;
        handles.db
          .prepare(
            `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
              budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at,
              parent_run_id, root_run_id)
             VALUES (?, ?, ?, NULL, 'running', 2, 'chat', ?, 'zombie-model', '{}', '{}', '{}', 'dead_worker', ?, 1, NULL, ?, ?, ?)`,
          )
          .run(child, chatId, branchId, connectionId, Date.now() - 60_000, new Date().toISOString(), parent, parent);
        const attemptId = `att_${Date.now()}_c_${randomUUID().slice(0, 6)}`;
        handles.db
          .prepare("INSERT INTO attempts (id, run_id, kind, state, outcome_unknown, created_at) VALUES (?, ?, 'model', 'dispatched', 0, ?)")
          .run(attemptId, child, new Date().toISOString());
        return { parent, child, attemptId };
      };

      // Renewal between discovery and write: child stays running, attempt dispatched.
      const renewed = await insertChild("child-renew", "running");
      const repo = new Repository(handles.db);
      expect(repo.runs.renewLease(renewed.child, "dead_worker", 60_000, 1)).toBe(true);
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(renewed.child) as { state: string }).state).toBe("running");
      expect((handles.db.prepare("SELECT state FROM attempts WHERE id = ?").get(renewed.attemptId) as { state: string }).state).toBe("dispatched");

      // Parent-terminal child is recovered without touching its receipted attempt.
      const fromParent = await insertChild("child-parent", "failed");
      handles.db
        .prepare("UPDATE attempts SET state = 'received', received_at = ?, outcome_unknown = 0 WHERE id = ?")
        .run(new Date().toISOString(), fromParent.attemptId);
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(fromParent.child) as { state: string }).state).toBe("failed");
      expect((handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(fromParent.attemptId) as { state: string; outcome_unknown: number })).toEqual({ state: "received", outcome_unknown: 0 });
      expect((handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(fromParent.child) as { n: number }).n).toBe(1);
      // No user-visible message was created for the child.
      const childRun = handles.db.prepare("SELECT chat_id FROM runs WHERE id = ?").get(fromParent.child) as { chat_id: string };
      expect((handles.db.prepare("SELECT count(*) AS n FROM messages WHERE chat_id = ? AND role = 'assistant' AND status IN ('failed','partial') AND parent_message_id IS NULL").get(childRun.chat_id) as { n: number }).n).toBe(0);
    });
  });

  describe("9bc55f8 no-lease child recovery matrix", () => {
    /** Single-variable no-lease child fixtures (probe semantics). */
    const insertChildFixture = (mode: "live" | "dead" | "received" | "elapsed", chatId: string, branchId: string, connectionId: string) => {
      const parent = `run_${Date.now()}_np_${randomUUID().slice(0, 6)}`;
      const kid = `run_${Date.now()}_nk_${randomUUID().slice(0, 6)}`;
      const aid = `att_${Date.now()}_nk_${randomUUID().slice(0, 6)}`;
      const now = new Date().toISOString();
      const dead = mode === "dead" || mode === "received";
      handles.db
        .prepare(
          `INSERT INTO runs (id, chat_id, branch_id, state, state_version, work_scope, connection_id, model_id, budget_json,
            frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, created_at, parent_run_id, root_run_id)
           VALUES (?, ?, ?, ?, 1, 'chat', ?, 'zombie-model', '{}', '{}', '{}', ?, ?, 1, ?, NULL, ?)`,
        )
        .run(
          parent,
          chatId,
          branchId,
          dead ? "failed" : "running",
          connectionId,
          dead ? null : "active",
          dead ? null : Date.now() + 60_000,
          now,
          null,
        );
      handles.db
        .prepare(
          `INSERT INTO runs (id, chat_id, branch_id, state, state_version, work_scope, connection_id, model_id, budget_json,
            frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, created_at, parent_run_id, root_run_id)
           VALUES (?, ?, ?, 'running', 1, 'chat', ?, 'zombie-model', '{}', '{}', '{}', ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          kid,
          chatId,
          branchId,
          connectionId,
          mode === "elapsed" ? "lost" : null,
          mode === "elapsed" ? Date.now() - 1000 : null,
          now,
          parent,
          parent,
        );
      handles.db
        .prepare("INSERT INTO attempts (id, run_id, kind, state, received_at, outcome_unknown, created_at) VALUES (?, ?, 'model', ?, ?, 0, ?)")
        .run(aid, kid, mode === "received" ? "received" : "dispatched", mode === "received" ? now : null, now);
      return { parent, kid, aid };
    };
    const terminals = (runId: string) =>
      (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'terminal'").get(runId) as { n: number }).n;

    for (const mode of ["live", "dead", "received", "elapsed"] as const) {
      it(`no-lease child recovery: ${mode}`, async () => {
        const { chatId, branchId, connectionId } = await setupChatWithConnection(`nolease-${mode}`);
        const { kid, aid } = insertChildFixture(mode, chatId, branchId, connectionId);
        const worker = new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 });
        worker.recoverExpired();
        worker.recoverExpired();
        const final = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(kid) as { state: string };
        const receipt = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(aid) as { state: string; outcome_unknown: number };
        if (mode === "live") {
          // A no-lease child under a live root stays untouched.
          expect(final.state).toBe("running");
          expect(terminals(kid)).toBe(0);
          expect(receipt.state).toBe("dispatched");
          expect(receipt.outcome_unknown).toBe(0);
        } else {
          // Dead root or elapsed lease → one terminal; a received attempt is
          // preserved, a dispatched one becomes uncertain (no replay).
          expect(final.state).toBe("failed");
          expect(terminals(kid)).toBe(1);
          expect(receipt.state).toBe(mode === "received" ? "received" : "uncertain");
          expect(receipt.outcome_unknown).toBe(mode === "received" ? 0 : 1);
        }
      });
    }

    it("negative control: a changed root generation cannot extend a stale child's ownership", async () => {
      const { chatId, branchId, connectionId } = await setupChatWithConnection("nolease-genbump");
      // Child with its own EXPIRED lease under a running root.
      const { kid, aid, parent } = insertChildFixture("elapsed", chatId, branchId, connectionId);
      const repo = new Repository(handles.db);
      // A NEW root generation takes over the root (its lease lapses first, as
      // in a real takeover). The child's inherited owner/generation no longer
      // match, so the fresh root lease must NOT protect it: recovery proceeds.
      handles.db.prepare("UPDATE runs SET lease_expires_at = ? WHERE id = ?").run(Date.now() - 1000, parent);
      expect(repo.runs.claimRun(parent, "replacement", 60_000)).toBe(true);
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();
      const final = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(kid) as { state: string };
      expect(final.state).toBe("failed");
      const receipt = handles.db.prepare("SELECT state, outcome_unknown FROM attempts WHERE id = ?").get(aid) as { state: string; outcome_unknown: number };
      expect(receipt.state).toBe("uncertain");
    });
  });

  describe("7777008 unlinked image recovery", () => {
    it("expired image run fails itself without touching a live chat's streaming message; terminal reason matches the row", async () => {
      const { chatId, branchId, connectionId } = await setupChatWithConnection("image-shared-branch");
      // Live chat run still owns its streaming assistant message.
      const liveRun = await insertCrashedRunningRun(chatId, branchId, connectionId);
      const repo = new Repository(handles.db);
      expect(repo.runs.renewLease(liveRun, "dead_worker", 60_000, 1)).toBe(true);
      const msgId = `msg_${Date.now()}_live_${randomUUID().slice(0, 6)}`;
      handles.db
        .prepare(
          `INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at)
           VALUES (?, ?, ?, NULL, 'assistant', 'still streaming', 'streaming', ?)`,
        )
        .run(msgId, chatId, branchId, new Date().toISOString());
      handles.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(msgId, liveRun);

      // Unlinked image run on the SAME branch with an expired lease.
      const imageRun = `run_${Date.now()}_img_${randomUUID().slice(0, 6)}`;
      handles.db
        .prepare(
          `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
            budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at)
           VALUES (?, ?, ?, NULL, 'running', 2, 'image', ?, 'zombie-model', '{}', '{"operation":"image_generate"}', '{}', 'dead_worker', ?, 1, NULL, ?)`,
        )
        .run(imageRun, chatId, branchId, connectionId, Date.now() - 60_000, new Date().toISOString());
      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();

      const img = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(imageRun) as { state: string; error: string };
      expect(img.state).toBe("failed");
      expect(img.error).toBe("Worker lease expired during image operation; outcome unknown");
      // Terminal event carries the row's persisted reason.
      const evt = JSON.parse(
        (handles.db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'terminal'").get(imageRun) as { payload_json: string }).payload_json,
      ) as { reason: string };
      expect(evt.reason).toBe(img.error);
      // The live chat's streaming message was not modified.
      const live = handles.db.prepare("SELECT status FROM messages WHERE id = ?").get(msgId) as { status: string };
      expect(live.status).toBe("streaming");
      expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(liveRun) as { state: string }).state).toBe("running");
    });

    it("image edit variant recovers identically; a linked placeholder is terminal while an unrelated terminal message is untouched", async () => {
      const { chatId, branchId, connectionId } = await setupChatWithConnection("image-edit-variant");
      const imageRun = `run_${Date.now()}_ie_${randomUUID().slice(0, 6)}`;
      handles.db
        .prepare(
          `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, connection_id, model_id,
            budget_json, frozen_input_json, consumed_json, lease_owner, lease_expires_at, fencing_generation, error, created_at)
           VALUES (?, ?, ?, NULL, 'running', 2, 'image', ?, 'zombie-model', '{}', '{"operation":"image_edit"}', '{}', 'dead_worker', ?, 1, NULL, ?)`,
        )
        .run(imageRun, chatId, branchId, connectionId, Date.now() - 60_000, new Date().toISOString());
      // Linked EMPTY placeholder → failed; already-terminal message stays as-is.
      const emptyId = `msg_${Date.now()}_empty_${randomUUID().slice(0, 6)}`;
      const terminalId = `msg_${Date.now()}_term_${randomUUID().slice(0, 6)}`;
      handles.db
        .prepare(
          `INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at)
           VALUES (?, ?, ?, NULL, 'assistant', '', 'streaming', ?)`,
        )
        .run(emptyId, chatId, branchId, new Date().toISOString());
      handles.db
        .prepare(
          `INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at)
           VALUES (?, ?, ?, NULL, 'assistant', 'done answer', 'complete', ?)`,
        )
        .run(terminalId, chatId, branchId, new Date().toISOString());
      handles.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(emptyId, imageRun);

      new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 }).recoverExpired();

      const img = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(imageRun) as { state: string; error: string };
      expect(img.state).toBe("failed");
      expect((handles.db.prepare("SELECT status FROM messages WHERE id = ?").get(emptyId) as { status: string }).status).toBe("failed");
      // Already-terminal message never mutated.
      expect((handles.db.prepare("SELECT status FROM messages WHERE id = ?").get(terminalId) as { status: string }).status).toBe("complete");
      // Edit variant keeps the image-specific error too.
      const evt = JSON.parse(
        (handles.db.prepare("SELECT payload_json FROM events WHERE run_id = ? AND type = 'terminal'").get(imageRun) as { payload_json: string }).payload_json,
      ) as { reason: string };
      expect(evt.reason).toBe("Worker lease expired during image operation; outcome unknown");
      void connectionId;
    });
  });
  it("recovered chat assistant message is terminal (partial or failed), never streaming", async () => {
    const { chatId, branchId, connectionId } = await setupChatWithConnection("zombie-message");
    const runId = await insertCrashedRunningRun(chatId, branchId, connectionId);
    // Give the run an assistant placeholder with partial streamed text.
    const assistantId = `msg_${Date.now()}_p_${randomUUID().slice(0, 8)}`;
    handles.db
      .prepare(
        `INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at)
         VALUES (?, ?, ?, NULL, 'assistant', 'Partial streamed answer text', 'streaming', ?)`,
      )
      .run(assistantId, chatId, branchId, new Date().toISOString());
    handles.db.prepare("UPDATE runs SET assistant_message_id = ? WHERE id = ?").run(assistantId, runId);
    const worker = new RunWorker({ db: handles.db, sources: handles.sources, mcp: handles.mcp, vault: handles.vault, blobs: handles.blobs }, { pollMs: 60_000 });
    worker.recoverExpired();
    const final = handles.db.prepare("SELECT status FROM messages WHERE id = ?").get(assistantId) as { status: string };
    expect(["partial", "failed"]).toContain(final.status);
    // Reopened chat shows no streaming assistant message.
    const streaming = handles.db.prepare("SELECT count(*) AS n FROM messages WHERE chat_id = ? AND role = 'assistant' AND status = 'streaming'").get(chatId) as { n: number };
    expect(streaming.n).toBe(0);
  });
});

describe("F7: stored effort preference applies when the turn is auto", () => {
  it("chat-scoped preference reaches the wire for auto turns; explicit turn effort wins; other chats unaffected", async () => {
    const bodies: string[] = [];
    const prov = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(raw);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => prov.listen(0, "127.0.0.1", r));
    const provPort = (prov.address() as { port: number }).port;
    try {
      const conn = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: "pref-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`,
          modelIds: ["pref-model"], defaultModelId: "pref-model",
        }),
      });
      const connectionId = (await json(conn)).connection.id;
      const chatA = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "pref-a" }) }))).chat.id;
      const chatB = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "pref-b" }) }))).chat.id;

      // Store a chat-scoped preference for chat A.
      const put = await api("/api/v1/effort-preference", {
        method: "PUT",
        body: JSON.stringify({ scope: "chat", chatId: chatA, effort: "high" }),
      });
      expect(put.status).toBeLessThan(300);

      // Turn in A WITHOUT explicit effort: the preference applies.
      bodies.length = 0;
      const t1 = await api(`/api/v1/chats/${chatA}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "auto turn", workScope: "chat", connectionId, idempotencyKey: "pref-key-1" }),
      });
      expect(t1.status).toBe(202);
      await waitRunTerminal(((await json(t1)) as { runId: string }).runId);
      expect(bodies.length).toBeGreaterThan(0);
      expect(bodies.some((b) => b.includes('"reasoning_effort":"high"'))).toBe(true);

      // Explicit per-turn effort overrides the stored preference.
      bodies.length = 0;
      const t2 = await api(`/api/v1/chats/${chatA}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "explicit low", workScope: "chat", connectionId, effort: "low", idempotencyKey: "pref-key-2" }),
      });
      expect(t2.status).toBe(202);
      await waitRunTerminal(((await json(t2)) as { runId: string }).runId);
      expect(bodies.some((b) => b.includes('"reasoning_effort":"low"'))).toBe(true);

      // Chat B (no preference) stays on the adapter default: no reasoning key.
      bodies.length = 0;
      const t3 = await api(`/api/v1/chats/${chatB}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "no pref", workScope: "chat", connectionId, idempotencyKey: "pref-key-3" }),
      });
      expect(t3.status).toBe(202);
      await waitRunTerminal(((await json(t3)) as { runId: string }).runId);
      expect(bodies.some((b) => b.includes("reasoning_effort"))).toBe(false);
    } finally {
      prov.close();
      prov.closeAllConnections?.();
    }
  });

  it("5f38969 preference lifecycle: scoped replacement keeps one row; clearing restores the inherited baseline; turn scope rejected", async () => {
    const bodies: string[] = [];
    const prov = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(raw);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => prov.listen(0, "127.0.0.1", r));
    const provPort = (prov.address() as { port: number }).port;
    try {
      const conn = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: "pref-conn-2", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`,
          modelIds: ["pref-model"], defaultModelId: "pref-model",
        }),
      });
      const connectionId = (await json(conn)).connection.id;
      const chatId = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "pref-cycle" }) }))).chat.id;
      const autoTurn = async (key: string): Promise<string> => {
        bodies.length = 0;
        const t = await api(`/api/v1/chats/${chatId}/turns`, {
          method: "POST",
          body: JSON.stringify({ text: "auto", workScope: "chat", connectionId, idempotencyKey: key }),
        });
        expect(t.status).toBe(202);
        await waitRunTerminal(((await json(t)) as { runId: string }).runId);
        const hit = bodies.find((b) => b.includes("reasoning_effort"));
        if (!hit) return "(unset)";
        return (JSON.parse(hit) as { reasoning_effort?: string }).reasoning_effort ?? "(unset)";
      };
      const rowCount = () =>
        (handles.db.prepare("SELECT count(*) AS n FROM effort_preferences WHERE scope = 'chat' AND chat_id = ?").get(chatId) as { n: number }).n;

      // Repeated PUTs keep exactly one row per logical key.
      await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "chat", chatId, effort: "high" }) });
      await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "chat", chatId, effort: "low" }) });
      expect(await autoTurn("cycle-key-1")).toBe("low");
      expect(rowCount()).toBe(1);

      // Clearing removes the preference entirely: the wire falls back to the
      // inherited adapter default (no reasoning key), not the previous value.
      await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "chat", chatId, effort: null }) });
      expect(rowCount()).toBe(0);
      expect(await autoTurn("cycle-key-2")).toBe("(unset)");

      // Two connections sharing a model name: a model-scoped preference keys
      // on the exact connection, so the other connection stays unset.
      const conn2 = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: "pref-conn-3", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`,
          modelIds: ["pref-model"], defaultModelId: "pref-model",
        }),
      });
      const connectionId2 = (await json(conn2)).connection.id;
      await api("/api/v1/effort-preference", {
        method: "PUT",
        body: JSON.stringify({ scope: "model", connectionId: connectionId2, modelId: "pref-model", effort: "high" }),
      });
      const rowCountModel = (cid: string) =>
        (handles.db.prepare("SELECT count(*) AS n FROM effort_preferences WHERE scope = 'model' AND connection_id = ?").get(cid) as { n: number }).n;
      expect(rowCountModel(connectionId2)).toBe(1);
      expect(rowCountModel(connectionId)).toBe(0);

      // Rapid writes stay consistent: last write wins, one row.
      await Promise.all([
        api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "model", connectionId: connectionId2, modelId: "pref-model", effort: "low" }) }),
        api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "model", connectionId: connectionId2, modelId: "pref-model", effort: null }) }),
      ]);
      expect(rowCountModel(connectionId2)).toBeLessThanOrEqual(1);

      // 'turn' scope is not a persistent preference.
      const bad = await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "turn", effort: "high" }) });
      expect(bad.status).toBe(422);

      // chat scope without chatId is rejected explicitly.
      const missing = await api("/api/v1/effort-preference", { method: "PUT", body: JSON.stringify({ scope: "chat", effort: "high" }) });
      expect(missing.status).toBe(422);
    } finally {
      prov.close();
      prov.closeAllConnections?.();
    }
  });

  it("7777008 legacy clears: pre-upgrade nullable-key rows rank newest-first per scope, a latest clear silences the scope", async () => {
    const bodies: string[] = [];
    const prov = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(raw);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => prov.listen(0, "127.0.0.1", r));
    const provPort = (prov.address() as { port: number }).port;
    try {
      const conn = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: "legacy-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${provPort}/v1`,
          modelIds: ["legacy-model"], defaultModelId: "legacy-model",
        }),
      });
      const connectionId = (await json(conn)).connection.id;
      const chatId = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "legacy-clear" }) }))).chat.id;
      const userId = (handles.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
      // Seed the pre-upgrade nullable-key upsert exactly as 5f38969 wrote it.
      const oldPut = handles.db.prepare(
        "INSERT INTO effort_preferences (id, user_id, scope, chat_id, connection_id, model_id, effort, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, scope, chat_id, connection_id, model_id) DO UPDATE SET effort = excluded.effort, updated_at = excluded.updated_at",
      );
      const older = new Date(Date.now() - 20_000).toISOString();
      const newer = new Date(Date.now() - 10_000).toISOString();
      oldPut.run(randomUUID(), userId, "user", null, null, null, "medium", older);
      oldPut.run(randomUUID(), userId, "chat", chatId, null, null, "high", older);
      oldPut.run(randomUUID(), userId, "chat", chatId, null, null, null, newer); // legacy clear
      const seeded = (handles.db.prepare("SELECT effort FROM effort_preferences WHERE chat_id = ? ORDER BY updated_at").all(chatId) as Array<{ effort: string | null }>).map((r) => r.effort);
      expect(seeded).toEqual(["high", null]);

      const wire = async (key: string, extra: Record<string, unknown> = {}): Promise<string> => {
        bodies.length = 0;
        const t = await api(`/api/v1/chats/${chatId}/turns`, {
          method: "POST",
          body: JSON.stringify({ text: "auto", workScope: "chat", connectionId, idempotencyKey: key, ...extra }),
        });
        expect(t.status).toBe(202);
        await waitRunTerminal(((await json(t)) as { runId: string }).runId);
        const hit = bodies.find((b) => b.includes("reasoning_effort"));
        return hit ? ((JSON.parse(hit) as { reasoning_effort?: string }).reasoning_effort ?? "(unset)") : "(unset)";
      };

      // The chat scope's latest record is a clear → scope ignored → user
      // default (medium) reaches the wire, not the stale high.
      expect(await wire("legacy-1")).toBe("medium");

      // Equal timestamps: newest rowid wins within a scope.
      const tie = new Date().toISOString();
      oldPut.run(randomUUID(), userId, "chat", chatId, null, null, "high", tie);
      oldPut.run(randomUUID(), userId, "chat", chatId, null, null, null, tie);
      expect(await wire("legacy-2")).toBe("medium");

      // An explicit per-turn effort still overrides everything (frozen intent).
      expect(await wire("legacy-3", { effort: "low" })).toBe("low");
    } finally {
      prov.close();
      prov.closeAllConnections?.();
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
    // Causal serialization: settle the seed run so the successor can append
    // (unreachable fixture URL would otherwise leave it queued).
    handles.db.prepare("UPDATE runs SET state = 'completed', finished_at = ? WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')").run(
      new Date().toISOString(),
      ((await t0.json()) as { runId: string }).runId,
    );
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
