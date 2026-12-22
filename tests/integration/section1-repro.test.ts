import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { RunEventType } from "@noesis/contracts";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { Repository } from "../../apps/server/src/db/repository.js";

/**
 * §1 Characterization & regression tests for findings C–J.
 * Each test exercises the real production HTTP/worker/SQLite path with
 * isolated ephemeral fixtures (zero live gateways).
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let tmpDir = "";

type ScriptHandler = (index: number, body: Record<string, unknown>) => {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; args: unknown }>;
  usage?: { prompt_tokens: number; completion_tokens: number };
  delayMs?: number;
};

const bodies: Array<Record<string, unknown>> = [];
let script: ScriptHandler | null = null;
let requestIndex = 0;
let provider: HttpServer | null = null;
let providerPort = 0;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-s1-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "section1-repro-master-key-32-bytes!");

  provider = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", async () => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(parsed);
      const idx = requestIndex++;
      const scripted = script?.(idx, parsed);
      if (scripted?.delayMs) {
        await new Promise((r) => setTimeout(r, scripted.delayMs));
      }
      if (s.writableEnded || q.destroyed) return;
      s.writeHead(200, { "content-type": "text/event-stream" });
      if (scripted?.toolCalls && scripted.toolCalls.length > 0) {
        scripted.toolCalls.forEach((tc, i) => {
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] }, finish_reason: null }] })}\n\n`);
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: JSON.stringify(tc.args) } }] }, finish_reason: null }] })}\n\n`);
        });
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        const reply = scripted?.text ?? "OK";
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      if (scripted?.usage) {
        s.write(`data: ${JSON.stringify({ choices: [], usage: scripted.usage })}\n\n`);
      }
      s.write("data: [DONE]\n\n");
      s.end();
    });
  });
  await new Promise<void>((r) => provider!.listen(0, "127.0.0.1", () => r()));
  providerPort = (provider.address() as { port: number }).port;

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
    body: JSON.stringify({
      setupSecret: readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim(),
      password: "strong-password-123",
    }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  provider?.close();
  provider?.closeAllConnections?.();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null && !(init.body instanceof FormData) && !("content-type" in headers)) {
    headers["content-type"] = "application/json";
  }
  if (cookie && !("cookie" in headers)) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function waitRun(runId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 80));
    const run = ((await (await api(`/api/v1/runs/${runId}`)).json()) as { run: Record<string, unknown> }).run;
    if (!["queued", "running"].includes(String(run["state"]))) return run;
  }
  throw new Error(`run ${runId} did not finish`);
}

async function createChatAndConn(): Promise<{ chatId: string; connectionId: string }> {
  const connRes = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      name: `s1-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${providerPort}`,
      defaultModelId: "model-S1",
      modelIds: ["model-S1"],
    }),
  });
  const connectionId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
  const chatRes = await api("/api/v1/chats", {
    method: "POST",
    body: JSON.stringify({ title: "S1 test" }),
  });
  const chatId = ((await chatRes.json()) as { chat: { id: string } }).chat.id;
  return { chatId, connectionId };
}

describe("§1 reproduction & regression suite", () => {
  it("C: zero maxToolReads does not block an enabled, tool-free subagent", async () => {
    const { chatId, connectionId } = await createChatAndConn();
    bodies.length = 0;
    requestIndex = 0;
    script = (idx) => {
      if (idx === 0) {
        return { toolCalls: [{ id: "call_sub_1", name: "noesis_spawn_investigation", args: { task: "Check X" } }] };
      }
      if (idx === 1) return { text: "CHILD_FINDING_ZERO_READS" };
      return { text: "PARENT_FINAL_ZERO_READS" };
    };

    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Delegate with zero tool reads",
        workScope: "chat",
        connectionId,
        modelId: "model-S1",
        subagents: { enabled: true, maxChildren: 1 },
        budget: { maxModelCalls: 3, maxToolReads: 0, maxWallClockMs: 60_000 },
        idempotencyKey: `s1-c-zero-${Date.now()}`,
      }),
    });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };
    const run = await waitRun(runId);
    expect(run["state"]).toBe("completed");
    // Must have made 3 calls: parent -> child -> parent synthesis.
    expect(bodies.length).toBe(3);
  });

  it("D: cap=2 reserves final synthesis slot (no child dispatch) and cap=3 records child attempt & usage", async () => {
    // Part 1: maxModelCalls = 2 -> parent call 1 requests child, must refuse child and reserve call 2 for parent synthesis.
    const { chatId, connectionId } = await createChatAndConn();
    bodies.length = 0;
    requestIndex = 0;
    script = (idx) => {
      if (idx === 0) {
        return { toolCalls: [{ id: "call_sub_cap2", name: "noesis_spawn_investigation", args: { task: "Subtask" } }] };
      }
      return { text: "SYNTHESIS_AFTER_REFUSAL" };
    };
    const res2 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Cap 2 test",
        workScope: "chat",
        connectionId,
        modelId: "model-S1",
        subagents: { enabled: true, maxChildren: 1 },
        budget: { maxModelCalls: 2, maxToolReads: 5, maxWallClockMs: 60_000 },
        idempotencyKey: `s1-d-cap2-${Date.now()}`,
      }),
    });
    expect(res2.status).toBe(202);
    const { runId: runId2 } = (await res2.json()) as { runId: string };
    const run2 = await waitRun(runId2);
    expect(run2["state"]).toBe("completed");
    const children2 = handles.db.prepare("SELECT id FROM runs WHERE parent_run_id = ?").all(runId2);
    expect(children2.length).toBe(0);
    expect(bodies.length).toBe(2);

    // Part 2: maxModelCalls = 3 -> child executes and MUST have a durable attempt row with usage.
    const chat2 = await createChatAndConn();
    bodies.length = 0;
    requestIndex = 0;
    script = (idx) => {
      if (idx === 0) {
        return {
          toolCalls: [{ id: "call_sub_cap3", name: "noesis_spawn_investigation", args: { task: "Subtask 3" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        };
      }
      if (idx === 1) {
        return { text: "CHILD_RESULT_3", usage: { prompt_tokens: 20, completion_tokens: 15 } };
      }
      return { text: "PARENT_FINAL_3", usage: { prompt_tokens: 30, completion_tokens: 10 } };
    };
    const res3 = await api(`/api/v1/chats/${chat2.chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Cap 3 test",
        workScope: "chat",
        connectionId: chat2.connectionId,
        modelId: "model-S1",
        subagents: { enabled: true, maxChildren: 1 },
        budget: { maxModelCalls: 3, maxToolReads: 5, maxWallClockMs: 60_000 },
        idempotencyKey: `s1-d-cap3-${Date.now()}`,
      }),
    });
    expect(res3.status).toBe(202);
    const { runId: runId3 } = (await res3.json()) as { runId: string };
    await waitRun(runId3);
    const children3 = handles.db.prepare("SELECT id FROM runs WHERE parent_run_id = ?").all(runId3) as Array<{ id: string }>;
    expect(children3.length).toBe(1);
    const childAttempts = handles.db.prepare("SELECT state, usage_json FROM attempts WHERE run_id = ?").all(children3[0]!.id) as Array<{ state: string; usage_json: string | null }>;
    expect(childAttempts.length).toBe(1);
    expect(childAttempts[0]!.state).toBe("received");
    expect(childAttempts[0]!.usage_json).not.toBeNull();
  });

  it("E: all emitted subagent events are valid contract RunEventType names", async () => {
    const { chatId, connectionId } = await createChatAndConn();
    bodies.length = 0;
    requestIndex = 0;
    script = (idx) => {
      if (idx === 0) return { toolCalls: [{ id: "call_ev", name: "noesis_spawn_investigation", args: { task: "Ev task" } }] };
      if (idx === 1) return { text: "CHILD_EV" };
      return { text: "PARENT_EV" };
    };
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Events test",
        workScope: "chat",
        connectionId,
        modelId: "model-S1",
        subagents: { enabled: true, maxChildren: 1 },
        budget: { maxModelCalls: 3, maxToolReads: 5, maxWallClockMs: 60_000 },
        idempotencyKey: `s1-e-${Date.now()}`,
      }),
    });
    const { runId } = (await res.json()) as { runId: string };
    await waitRun(runId);
    const events = handles.db.prepare("SELECT type FROM events WHERE run_id = ?").all(runId) as Array<{ type: string }>;
    const validNames = new Set(RunEventType.options);
    for (const ev of events) {
      expect(validNames.has(ev.type as never), `Unknown event type emitted: ${ev.type}`).toBe(true);
    }
  });

  it("F: missing snapshot on source A never assigns source B's version to A", async () => {
    const { chatId, connectionId } = await createChatAndConn();
    const srcARes = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        kind: "text",
        title: "empty-a.txt",
        text: "MARKER_A_INITIAL",
      }),
    });
    expect(srcARes.status).toBe(201);
    const srcA = ((await srcARes.json()) as { source: { id: string } }).source.id;
    // Delete A's version row so A has no snapshot at acceptance time
    handles.db.prepare("DELETE FROM source_versions WHERE source_id = ?").run(srcA);

    const srcBRes = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({
        kind: "text",
        title: "real-b.txt",
        text: "MARKER_B_V1",
      }),
    });
    expect(srcBRes.status).toBe(201);
    const srcB = ((await srcBRes.json()) as { source: { id: string } }).source.id;

    // Submitting with [srcA, srcB] when srcA has no snapshot must reject with 422 before creating a run.
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Check alignment",
        workScope: "chat",
        connectionId,
        modelId: "model-S1",
        sourceScopeIds: [srcA, srcB],
        idempotencyKey: `s1-f-${Date.now()}`,
      }),
    });
    expect(res.status).toBe(422);
  });

  it("G: context preview on non-default branch includes assistant answer + unsent draft without mutating or calling inference", async () => {
    const { chatId, connectionId } = await createChatAndConn();
    bodies.length = 0;
    requestIndex = 0;
    script = () => ({ text: "ASSISTANT_ANSWER_BRANCH_A" });

    // Send turn 1 on main branch
    const t1 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "USER_TURN_1",
        workScope: "chat",
        connectionId,
        modelId: "model-S1",
        idempotencyKey: `s1-g-t1-${Date.now()}`,
      }),
    });
    const { runId, userMessageId } = (await t1.json()) as { runId: string; userMessageId: string };
    await waitRun(runId);

    // Create a second (non-default) branch from userMessageId
    const brRes = await api(`/api/v1/chats/${chatId}/branches`, {
      method: "POST",
      body: JSON.stringify({
        fromMessageId: userMessageId,
        mode: "branch",
        idempotencyKey: `s1-g-br-${Date.now()}`,
      }),
    });
    expect(brRes.status).toBe(201);
    const { branchId: branchB } = (await brRes.json()) as { branchId: string };

    const callsBefore = bodies.length;
    // Preview unsent draft on default branch (which HAS ASSISTANT_ANSWER_BRANCH_A)
    const chatDetail = (await (await api(`/api/v1/chats/${chatId}`)).json()) as { branches: Array<{ id: string }> };
    const branchA = chatDetail.branches[0]!.id;

    const prevA = await api(`/api/v1/chats/${chatId}/context/preview`, {
      method: "POST",
      body: JSON.stringify({
        branchId: branchA,
        text: "UNSENT_DRAFT_A",
      }),
    });
    expect(prevA.status).toBe(200);
    const bodyA = (await prevA.json()) as { preview: { messages: Array<{ role: string; preview: string }> } };
    expect(bodyA.preview.messages.some((m) => m.role === "assistant" && m.preview.includes("ASSISTANT_ANSWER_BRANCH_A"))).toBe(true);
    expect(bodyA.preview.messages.at(-1)?.role).toBe("user");
    expect(bodyA.preview.messages.at(-1)?.preview).toContain("UNSENT_DRAFT_A");

    // Preview unsent draft on branchB (which branched BEFORE ASSISTANT_ANSWER_BRANCH_A)
    const prevB = await api(`/api/v1/chats/${chatId}/context/preview`, {
      method: "POST",
      body: JSON.stringify({
        branchId: branchB,
        text: "UNSENT_DRAFT_B",
      }),
    });
    expect(prevB.status).toBe(200);
    const bodyB = (await prevB.json()) as { preview: { messages: Array<{ role: string; preview: string }> } };
    expect(bodyB.preview.messages.some((m) => m.preview.includes("ASSISTANT_ANSWER_BRANCH_A"))).toBe(false);
    expect(bodyB.preview.messages.at(-1)?.preview).toContain("UNSENT_DRAFT_B");

    // Zero inference calls during preview
    expect(bodies.length).toBe(callsBefore);
  });

  it("I: attachment from another chat is rejected at turn acceptance", async () => {
    const { chatId: chat1, connectionId } = await createChatAndConn();
    const chat2Res = await api("/api/v1/chats", {
      method: "POST",
      body: JSON.stringify({ title: "Other chat" }),
    });
    const chat2 = ((await chat2Res.json()) as { chat: { id: string } }).chat.id;

    // Upload an attachment scoped to chat2
    const form = new FormData();
    form.append("file", new Blob(["SECRET_CHAT2_CONTENT"], { type: "text/plain" }), "secret.txt");
    const upRes = await api(`/api/v1/sources/upload?chatId=${encodeURIComponent(chat2)}`, {
      method: "POST",
      body: form,
    });
    expect(upRes.status).toBe(201);
    const attRow = handles.db.prepare("SELECT id FROM attachments WHERE filename = 'secret.txt' ORDER BY created_at DESC LIMIT 1").get() as { id: string };

    // Attempting to submit chat1 with chat2's attachment must be rejected!
    const turnRes = await api(`/api/v1/chats/${chat1}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Steal attachment",
        workScope: "chat",
        connectionId,
        modelId: "model-S1",
        attachmentIds: [attRow.id],
        idempotencyKey: `s1-i-att-${Date.now()}`,
      }),
    });
    expect([403, 404]).toContain(turnRes.status);
  });

  it("J: run routes require auth and state-changing routes reject cross-origin CSRF", async () => {
    // 1. Unauthenticated access to /api/v1/runs/:id must return 401
    const unauth = await fetch(`${baseUrl}/api/v1/runs/run_nonexistent`);
    expect(unauth.status).toBe(401);

    // 2. Cross-origin POST with valid session cookie must be rejected with 403
    const csrf = await api("/api/v1/chats", {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: JSON.stringify({ title: "CSRF attempt" }),
    });
    expect(csrf.status).toBe(403);
  });

  it("H: lost lease owner cannot renew or finalize a run", async () => {
    const repo = new Repository(handles.db);
    const { chatId, connectionId } = await createChatAndConn();
    const chatDetail = (await (await api(`/api/v1/chats/${chatId}`)).json()) as { activeBranchId: string };
    const created = repo.runs.createRun({
      chatId,
      branchId: chatDetail.activeBranchId,
      parentMessageId: null,
      workScope: "chat",
      connectionId,
      modelId: "model-S1",
      budget: { maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60_000 },
      frozenInput: { text: "lease test" },
    });
    const runId = created.id;
    // Claim by worker A with fake clock t=1000
    const claimedA = repo.runs.claimRun(runId, "worker_A", 1000, 1000);
    expect(claimedA).toBe(true);
    const runA = repo.runs.getRun(runId)!;
    expect(runA.fencing_generation).toBe(1);

    // Advance fake clock past lease expiry (t=5000) and claim by worker B
    const claimedB = repo.runs.claimRun(runId, "worker_B", 30_000, 5000);
    expect(claimedB).toBe(true);
    const runB = repo.runs.getRun(runId)!;
    expect(runB.fencing_generation).toBe(2);

    // Worker A tries to renew with stale fencing_generation -> must fail
    const renewedA = repo.runs.renewLease(runId, "worker_A", 30_000, 1, 5100);
    expect(renewedA).toBe(false);

    // Worker A tries to finalize with stale fencing_generation -> must fail with lease_lost
    const finA = repo.runs.finalizeRunFenced({
      runId,
      state: "completed",
      leaseOwner: "worker_A",
      fencingGeneration: 1,
    });
    expect(finA).toEqual({ ok: false, reason: "lease_lost" });

    // Dispatch-level fence: worker A (stale generation) must be refused at
    // the reservation boundary too, not only at finalization.
    const { reserveModelAttempt } = await import("../../apps/server/src/runs/dispatch-attempt.js");
    const staleDispatch = reserveModelAttempt(handles.db, {
      executingRunId: runId,
      lease: { owner: "worker_A", fencingGeneration: 1 },
      resourceDeps: [],
      nowMs: 5100,
    });
    expect(staleDispatch.ok).toBe(false);
    if (!staleDispatch.ok) expect(staleDispatch.reason).toBe("lease_lost");
    // Worker B (current generation) may reserve.
    const freshDispatch = reserveModelAttempt(handles.db, {
      executingRunId: runId,
      lease: { owner: "worker_B", fencingGeneration: 2 },
      resourceDeps: [],
      nowMs: 5100,
    });
    expect(freshDispatch.ok, `current-lease dispatch must succeed: ${freshDispatch.ok ? "" : freshDispatch.message}`).toBe(true);

    // Worker B renews and finalizes -> succeeds once; second terminal is rejected
    const renewedB = repo.runs.renewLease(runId, "worker_B", 30_000, 2, 5100);
    expect(renewedB).toBe(true);
    const finB = repo.runs.finalizeRunFenced({
      runId,
      state: "completed",
      leaseOwner: "worker_B",
      fencingGeneration: 2,
    });
    expect(finB.ok).toBe(true);
    const finB2 = repo.runs.finalizeRunFenced({
      runId,
      state: "failed",
      leaseOwner: "worker_B",
      fencingGeneration: 2,
    });
    expect(finB2).toEqual({ ok: false, reason: "already_terminal" });
  });
});
