import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { reserveModelAttempt } from "../../apps/server/src/runs/dispatch-attempt.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";

/**
 * §2 Request output/input budget enforcement:
 * - maxOutputTokens = 9 clamps provider max_tokens to <= 9
 * - Explicit maxOutputTokens = 4 under budget 9 stays 4
 * - 7 settled out of 9 allows at most 2
 * - 0 remaining makes zero calls
 * - Concurrent in-flight reservations + protectedSynthesis enforced atomically
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let tmpDir = "";
let provider: HttpServer | null = null;
let providerPort = 0;
const capturedBodies: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-budget-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "budget-clamping-test-key-32bytes!!");

  provider = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", () => {
      capturedBodies.push(JSON.parse(raw) as Record<string, unknown>);
      s.writeHead(200, { "content-type": "text/event-stream" });
      s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: null }] })}\n\n`);
      s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      s.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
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
  const addr = handles.app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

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
  if (init.body != null && !("content-type" in headers)) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function waitRun(runId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 60));
    const run = ((await (await api(`/api/v1/runs/${runId}`)).json()) as { run: Record<string, unknown> }).run;
    if (!["queued", "running"].includes(String(run["state"]))) return run;
  }
  throw new Error(`run ${runId} timed out`);
}

describe("§2 request output/input budget clamping", () => {
  it("clamps Chat Completions max_tokens to budget.maxOutputTokens=9 on the wire", async () => {
    const connId = ((await (await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "Budget Conn",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${providerPort}`,
        modelIds: ["m1"],
        defaultModelId: "m1",
      }),
    })).json()) as { connection: { id: string } }).connection.id;
    const chatId = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Budget 9" }) })).json()) as { chat: { id: string } }).chat.id;

    capturedBodies.length = 0;
    const res = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Short reply",
        connectionId: connId,
        modelId: "m1",
        budget: { maxOutputTokens: 9, maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60_000 },
        idempotencyKey: `bud-9-${Date.now()}`,
      }),
    });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };
    const run = await waitRun(runId);
    expect(run["state"]).toBe("completed");
    expect(capturedBodies.length).toBe(1);
    expect(Number(capturedBodies[0]!["max_tokens"])).toBe(9);
  });

  it("enforces remaining=root-settled-inFlight-protectedSynthesis and blocks at zero", async () => {
    const repo = new Repository(handles.db);
    const chat = repo.conversations.createChat("Reserve Math", null, { temporary: false });
    const branch = repo.conversations.listBranches(chat.id)[0]!;
    const run = repo.runs.createRun({
      chatId: chat.id,
      branchId: branch.id,
      parentMessageId: null,
      workScope: "chat",
      connectionId: null,
      modelId: "m1",
      budget: { maxModelCalls: 5, maxToolReads: 0, maxWallClockMs: 60_000, maxOutputTokens: 9 },
      frozenInput: { text: "math" },
    });

    // Explicit 4 under 9 stays 4; reserves 4 in-flight -> remaining is 5
    const r1 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run.id, requestedMaxOutputTokens: 4 });
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.allowedMaxOutputTokens).toBe(4);

    // Concurrent second request with requested 10 gets clamped to remaining 5!
    const r2 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run.id, requestedMaxOutputTokens: 10 });
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.allowedMaxOutputTokens).toBe(5);

    // Third concurrent request sees 0 remaining -> blocked before transport!
    const r3 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run.id, requestedMaxOutputTokens: 1 });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe("token_limit_exceeded");

    // Simulate received attempt WITHOUT usage_json -> unresolved hold stays at 9, blocking further dispatch!
    handles.db.prepare("UPDATE attempts SET state = 'received' WHERE root_run_id = ?").run(run.id);
    const rNoUsage = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run.id, requestedMaxOutputTokens: 1 });
    expect(rNoUsage.ok).toBe(false);
    if (!rNoUsage.ok) expect(rNoUsage.reason).toBe("token_limit_exceeded");

    // Simulate settled 7 out of 9 WITH reported usage_json -> releases holds and allows at most 2
    handles.db
      .prepare("UPDATE attempts SET usage_json = ? WHERE root_run_id = ?")
      .run(JSON.stringify({ inputTokens: 0, outputTokens: 0 }), run.id);
    handles.db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(
      JSON.stringify({ modelCalls: 2, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 7 }),
      run.id,
    );
    const r4 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run.id, requestedMaxOutputTokens: 50 });
    expect(r4.ok).toBe(true);
    if (r4.ok) expect(r4.allowedMaxOutputTokens).toBe(2);
  });
});
