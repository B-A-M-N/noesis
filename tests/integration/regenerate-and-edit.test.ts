import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

function sseReply(text: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n` +
    "data: [DONE]\n\n"
  );
}

describe("Regenerate, Continue, and Root Message Edit", () => {
  let dir: string;
  let fakePort: number;
  let fakeServer: ReturnType<typeof createServer>;
  let capturedBodies: Array<Record<string, unknown>> = [];
  let handles: ServerHandles;
  let baseUrl: string;
  let cookie: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "noesis-regen-edit-"));
    const masterKeyPath = join(dir, "master.key");
    writeFileSync(masterKeyPath, "regen-edit-test-master-key-32byte!");
    capturedBodies = [];
    fakeServer = createServer((req, res) => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "model-A" }, { id: "local:8b" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        capturedBodies.push(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseReply(`REPLY_${capturedBodies.length}`));
      });
    });
    await new Promise<void>((r) => fakeServer.listen(0, "127.0.0.1", r));
    fakePort = (fakeServer.address() as { port: number }).port;

    handles = await buildServer({
      dataDir: join(dir, "data"),
      masterKeyPath,
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
    });
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const addr = handles.app.server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const boot = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setupSecret: readFileSync(join(dir, "data", "setup-secret"), "utf8").trim(),
        password: "correct horse battery staple",
      }),
    });
    expect(boot.status).toBe(201);
    cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0]!;
  });

  afterEach(async () => {
    await handles?.app.close();
    handles?.db.close();
    fakeServer.close();
    fakeServer.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
  });

  async function api(path: string, method = "GET", body?: unknown) {
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: {
        cookie,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function waitRun(runId: string): Promise<Record<string, unknown>> {
    for (let i = 0; i < 80; i++) {
      const r = await api(`/runs/${runId}`);
      const run = r.json["run"] as Record<string, unknown>;
      if (["completed", "failed", "cancelled", "budget_exhausted"].includes(String(run["state"]))) return run;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error(`run ${runId} timed out`);
  }

  it("regenerate preserves original non-default model, attaches reply under user, and replays idempotently", async () => {
    const conn = await api("/connections", "POST", {
      name: "Fake",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${fakePort}/v1`,
      apiKey: "k",
      modelIds: ["model-A", "local:8b"],
      defaultModelId: "model-A",
    });
    const connId = (conn.json["connection"] as { id: string }).id;
    const chat = await api("/chats", "POST", { title: "Regen test" });
    const chatId = (chat.json["chat"] as { id: string }).id;

    // Submit initial turn with non-default model local:8b.
    const t1 = await api(`/chats/${chatId}/turns`, "POST", {
      text: "Hello original",
      connectionId: connId,
      modelId: "local:8b",
      idempotencyKey: "k_turn_1",
    });
    expect(t1.status).toBe(202);
    const run1 = await waitRun(String(t1.json["runId"]));
    expect(run1["state"]).toBe("completed");
    expect(capturedBodies[0]?.["model"]).toBe("local:8b");

    // Regenerate without model override: must preserve local:8b and attach to user message.
    const regen = await api(`/chats/${chatId}/regenerate`, "POST", {
      userMessageId: t1.json["userMessageId"],
      idempotencyKey: "k_regen_1",
    });
    expect(regen.status).toBe(202);
    const run2 = await waitRun(String(regen.json["runId"]));
    expect(run2["state"]).toBe("completed");
    expect(capturedBodies[1]?.["model"]).toBe("local:8b");

    // Visible ancestry on the regenerated branch includes user + new assistant reply.
    const detail = await api(`/chats/${chatId}?branchId=${String(regen.json["branchId"])}`);
    const msgs = detail.json["messages"] as Array<{ id: string; role: string; content: string }>;
    expect(msgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "Hello original"],
      ["assistant", "REPLY_2"],
    ]);
    expect(msgs[1]?.id).toBe(regen.json["messageId"]);

    // Replay returns identical IDs without dispatching a 3rd provider call.
    const replay = await api(`/chats/${chatId}/regenerate`, "POST", {
      userMessageId: t1.json["userMessageId"],
      idempotencyKey: "k_regen_1",
    });
    expect(replay.status).toBe(202);
    expect(replay.json["runId"]).toBe(regen.json["runId"]);
    expect(capturedBodies).toHaveLength(2);
  });

  it("root message edit creates a sibling branch from null parent without 409 conflict", async () => {
    const conn = await api("/connections", "POST", {
      name: "Fake",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${fakePort}/v1`,
      apiKey: "k",
      modelIds: ["model-A"],
      defaultModelId: "model-A",
    });
    const connId = (conn.json["connection"] as { id: string }).id;
    const chat = await api("/chats", "POST", { title: "Root edit test" });
    const chatId = (chat.json["chat"] as { id: string }).id;

    const t1 = await api(`/chats/${chatId}/turns`, "POST", {
      text: "ORIGINAL_ROOT",
      connectionId: connId,
      modelId: "model-A",
      idempotencyKey: "k_root_1",
    });
    expect(t1.status).toBe(202);
    await waitRun(String(t1.json["runId"]));

    // Edit the root user message via editMessageId.
    const edit = await api(`/chats/${chatId}/turns`, "POST", {
      text: "EDITED_ROOT",
      branchId: t1.json["branchId"],
      editMessageId: t1.json["userMessageId"],
      connectionId: connId,
      modelId: "model-A",
      idempotencyKey: "k_root_edit_1",
    });
    expect(edit.status).toBe(202);
    expect(edit.json["branchId"]).not.toBe(t1.json["branchId"]);
    const editRun = await waitRun(String(edit.json["runId"]));
    expect(editRun["state"]).toBe("completed");

    // Edited branch starts cleanly at EDITED_ROOT with no contamination from ORIGINAL_ROOT.
    const editedDetail = await api(`/chats/${chatId}?branchId=${String(edit.json["branchId"])}`);
    const editedMsgs = editedDetail.json["messages"] as Array<{ role: string; content: string }>;
    expect(editedMsgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "EDITED_ROOT"],
      ["assistant", "REPLY_2"],
    ]);

    // Original branch remains intact.
    const origDetail = await api(`/chats/${chatId}?branchId=${String(t1.json["branchId"])}`);
    const origMsgs = origDetail.json["messages"] as Array<{ role: string; content: string }>;
    expect(origMsgs.map((m) => [m.role, m.content])).toEqual([
      ["user", "ORIGINAL_ROOT"],
      ["assistant", "REPLY_1"],
    ]);
  });

  it("regenerate inherits explicit output cap, inherited user edit succeeds, and stale Continue is rejected", async () => {
    const conn = await api("/connections", "POST", {
      name: "Fake",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${fakePort}/v1`,
      apiKey: "k",
      modelIds: ["model-A", "local:8b"],
      defaultModelId: "model-A",
    });
    const connId = (conn.json["connection"] as { id: string }).id;
    const chat = await api("/chats", "POST", { title: "Cap & Continue test" });
    const chatId = (chat.json["chat"] as { id: string }).id;

    // Initial turn with explicit maxOutputTokens: 9
    const t1 = await api(`/chats/${chatId}/turns`, "POST", {
      text: "ALPHA",
      connectionId: connId,
      modelId: "local:8b",
      budget: { maxOutputTokens: 9, maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60000 },
      idempotencyKey: "k_cap_turn_1",
    });
    expect(t1.status).toBe(202);
    await waitRun(String(t1.json["runId"]));
    expect(capturedBodies[0]?.["max_tokens"]).toBe(9);

    // Regenerate inherits local:8b AND max_tokens <= 9
    const regen = await api(`/chats/${chatId}/regenerate`, "POST", {
      userMessageId: t1.json["userMessageId"],
      idempotencyKey: "k_cap_regen_1",
    });
    expect(regen.status).toBe(202);
    await waitRun(String(regen.json["runId"]));
    expect(capturedBodies[1]?.["model"]).toBe("local:8b");
    expect(Number(capturedBodies[1]?.["max_tokens"])).toBeLessThanOrEqual(9);

    // Edit the inherited user message visible on the regenerated sibling branch -> 202
    const ed = await api(`/chats/${chatId}/turns`, "POST", {
      text: "REVISED_ALPHA",
      branchId: regen.json["branchId"],
      expectedHeadMessageId: regen.json["messageId"],
      editMessageId: t1.json["userMessageId"],
      connectionId: connId,
      modelId: "local:8b",
      idempotencyKey: "k_inherited_edit_1",
    });
    expect(ed.status).toBe(202);
    await waitRun(String(ed.json["runId"]));

    // Follow-up on original branch, then attempt stale Continue on the older completed assistant
    const t2 = await api(`/chats/${chatId}/turns`, "POST", {
      text: "BETA",
      branchId: t1.json["branchId"],
      expectedHeadMessageId: t1.json["messageId"],
      connectionId: connId,
      modelId: "local:8b",
      idempotencyKey: "k_followup_beta",
    });
    expect(t2.status).toBe(202);
    await waitRun(String(t2.json["runId"]));
    const wireCountBefore = capturedBodies.length;

    const staleContinue = await api(`/chats/${chatId}/continue`, "POST", {
      assistantMessageId: t1.json["messageId"],
      idempotencyKey: "k_stale_continue_1",
    });
    expect([409, 422]).toContain(staleContinue.status);
    expect(capturedBodies).toHaveLength(wireCountBefore);

    const afterDetail = await api(`/chats/${chatId}?branchId=${String(t1.json["branchId"])}`);
    const afterMsgs = afterDetail.json["messages"] as Array<{ content: string }>;
    expect(afterMsgs.some((m) => m.content === "BETA")).toBe(true);
  });
});
