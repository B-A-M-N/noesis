import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

describe("b3b30f8 general WebUI & API hardening: exclusions, forks, export/import, branch compare, scopes, activeRun", () => {
  let tmp: string;
  let mock: Server;
  let mockPort: number;
  let handles: ServerHandles;
  let cookie = "";
  let connAId = "";
  let connBId = "";
  let modelARefId = "";
  let modelLocalRefId = "";
  let capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  let holdChatReply: (() => void) | null = null;
  let holdPromise: Promise<void> | null = null;

  async function req(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: unknown) {
    const res = await handles.app.inject({
      method,
      url: `/api/v1/${path}`,
      payload: payload as Record<string, unknown> | undefined,
      headers: cookie ? { cookie } : {},
    });
    if (res.cookies.length > 0) {
      cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
    return { status: res.statusCode, json: res.body ? (res.json() as Record<string, unknown>) : {} };
  }

  async function waitRunTerminal(runId: string) {
    for (let i = 0; i < 60; i++) {
      const r = await req("GET", `runs/${runId}`);
      const run = r.json["run"] as { state: string } | undefined;
      if (run && ["completed", "partial", "failed", "cancelled"].includes(run.state)) return run;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  }

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "noesis-b3b30f8-"));
    const keyPath = join(tmp, "master.key");
    writeFileSync(keyPath, randomUUID() + randomUUID(), { mode: 0o600 });
    capturedBodies = [];
    holdChatReply = null;
    holdPromise = null;

    mock = createServer(async (q, s) => {
      const chunks: Buffer[] = [];
      for await (const chunk of q) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      if (q.url?.endsWith("/models")) {
        s.writeHead(200, { "content-type": "application/json" });
        s.end(JSON.stringify({ data: [{ id: "model-A" }, { id: "local:8b" }] }));
        return;
      }
      if (q.url?.endsWith("/chat/completions")) {
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        capturedBodies.push({ url: q.url, body });
        if (holdPromise) await holdPromise;
        s.writeHead(200, { "content-type": "text/event-stream" });
        s.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `reply:${String(body["model"] ?? "")}` } }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
        s.write("data: [DONE]\n\n");
        s.end();
        return;
      }
      s.writeHead(404);
      s.end();
    });
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", () => resolve()));
    mockPort = (mock.address() as { port: number }).port;

    handles = await buildServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: join(tmp, "data"),
      masterKeyPath: keyPath,
    });

    const setupSecret = readFileSync(join(tmp, "data", "setup-secret"), "utf8").trim();
    const boot = await req("POST", "bootstrap", { setupSecret, password: "TestPassword123!" });
    expect(boot.status).toBe(201);

    const cA = await req("POST", "connections", {
      name: "Conn A",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: "sk-test-a",
      defaultModelId: "model-A",
      modelIds: ["model-A", "local:8b"],
    });
    expect(cA.status).toBe(201);
    connAId = (cA.json["connection"] as { id: string }).id;

    const cB = await req("POST", "connections", {
      name: "Conn B",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: "sk-test-b",
      modelIds: ["model-A", "local:8b"],
    });
    expect(cB.status).toBe(201);
    connBId = (cB.json["connection"] as { id: string }).id;

    const modelsRes = await req("GET", "models");
    const rows = modelsRes.json["models"] as Array<{ id: string; connection_id: string; model_id: string }>;
    modelARefId = rows.find((m) => m.connection_id === connAId && m.model_id === "model-A")!.id;
    modelLocalRefId = rows.find((m) => m.connection_id === connAId && m.model_id === "local:8b")!.id;
  });

  afterEach(async () => {
    if (holdChatReply) holdChatReply();
    await handles.worker.stopAndDrain();
    await handles.app.close();
    handles.db.close();
    mock.close();
    mock.closeAllConnections();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("validates context-exclusion booleans, exposes contextExcluded on DTOs, and preserves exclusions + pins across fork and export/import", async () => {
    const created = await req("POST", "chats", { title: "Excl Chat" });
    const chatId = (created.json["chat"] as { id: string }).id;
    await req("PATCH", `chats/${chatId}`, { pinned: true });

    const t1 = await req("POST", `chats/${chatId}/turns`, {
      text: "FIRST_SECRET_MARKER",
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(t1.status).toBe(202);
    await waitRunTerminal(t1.json["runId"] as string);
    const assistantId = t1.json["messageId"] as string;

    // Invalid payloads rejected without mutating DB
    const badMissing = await req("PATCH", `messages/${assistantId}/context-exclusion`, {});
    expect(badMissing.status).toBe(400);
    const badString = await req("PATCH", `messages/${assistantId}/context-exclusion`, { excluded: "true" });
    expect(badString.status).toBe(400);

    // Valid exclusion persists and appears on reloaded DTO
    const okExcl = await req("PATCH", `messages/${assistantId}/context-exclusion`, { excluded: true });
    expect(okExcl.status).toBe(200);
    const detail = await req("GET", `chats/${chatId}`);
    const msgs = detail.json["messages"] as Array<{ id: string; contextExcluded?: boolean }>;
    expect(msgs.find((m) => m.id === assistantId)?.contextExcluded).toBe(true);

    // Fork creates exactly ONE branch and preserves contextExcluded on next turn
    const forked = await req("POST", `chats/${chatId}/branches`, {
      fromMessageId: assistantId,
      mode: "fork",
      idempotencyKey: `fork_${randomUUID()}`,
    });
    expect(forked.status).toBe(201);
    const forkChatId = forked.json["chatId"] as string;
    const forkDetail = await req("GET", `chats/${forkChatId}`);
    expect((forkDetail.json["branches"] as unknown[]).length).toBe(1);

    capturedBodies = [];
    const tFork = await req("POST", `chats/${forkChatId}/turns`, {
      text: "FOLLOWUP_ON_FORK",
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(tFork.status).toBe(202);
    await waitRunTerminal(tFork.json["runId"] as string);
    const forkSentRoles = (capturedBodies[0]!.body["messages"] as Array<{ role: string }>)
      .filter((m) => m.role !== "system")
      .map((m) => m.role);
    expect(forkSentRoles).toEqual(["user", "user"]);

    // Export -> delete original -> reimport preserves pinned flag and contextExcluded
    const exported = await req("GET", `chats/${chatId}/export`);
    expect(exported.status).toBe(200);
    await req("DELETE", `chats/${chatId}`);
    const reimported = await req("POST", "chats/import", exported.json);
    expect(reimported.status).toBe(201);
    const impChat = reimported.json["chat"] as { id: string; pinned?: number | boolean };
    expect(Boolean(impChat.pinned)).toBe(true);

    capturedBodies = [];
    const tImp = await req("POST", `chats/${impChat.id}/turns`, {
      text: "FOLLOWUP_ON_IMPORT",
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(tImp.status).toBe(202);
    await waitRunTerminal(tImp.json["runId"] as string);
    const impSentRoles = (capturedBodies[0]!.body["messages"] as Array<{ role: string }>)
      .filter((m) => m.role !== "system")
      .map((m) => m.role);
    expect(impSentRoles).toEqual(["user", "user"]);
  });

  it("enforces branch-path membership and source validation on /compare, path-scoped implicit models, and project default models", async () => {
    const proj = await req("POST", "projects", {
      name: "Model Default Project",
      instructions: "PROJ_INSTR_901",
      defaultModelRefId: modelLocalRefId,
    });
    expect(proj.status).toBe(201);
    const projId = (proj.json["project"] as { id: string }).id;

    // Invalid project default model rejected at write time
    const badProj = await req("POST", "projects", { name: "Bad", defaultModelRefId: "mdl_nonexistent" });
    expect(badProj.status).toBe(422);

    // New project chat without explicit model honors project defaultModelRefId (local:8b)
    const pChat = await req("POST", "chats", { title: "Proj Chat", projectId: projId });
    const chatId = (pChat.json["chat"] as { id: string }).id;
    const d0 = await req("GET", `chats/${chatId}`);
    const rootBranchId = d0.json["activeBranchId"] as string;

    capturedBodies = [];
    const t1 = await req("POST", `chats/${chatId}/turns`, {
      text: "ROOT_TURN",
      branchId: rootBranchId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(t1.status).toBe(202);
    await waitRunTerminal(t1.json["runId"] as string);
    expect(capturedBodies[0]!.body["model"]).toBe("local:8b");
    const rootAssistantId = t1.json["messageId"] as string;

    // Branch from root assistant and send with model-A on sibling
    const sib = await req("POST", `chats/${chatId}/branches`, {
      fromMessageId: rootAssistantId,
      mode: "branch",
      idempotencyKey: `br_${randomUUID()}`,
    });
    const sibBranchId = sib.json["branchId"] as string;
    const tSib = await req("POST", `chats/${chatId}/turns`, {
      text: "SIBLING_ONLY_MARKER",
      branchId: sibBranchId,
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(tSib.status).toBe(202);
    await waitRunTerminal(tSib.json["runId"] as string);
    const sibAssistantId = tSib.json["messageId"] as string;

    // Implicit continuation on root branch resolves root path's model (local:8b), NOT sibling's model-A
    capturedBodies = [];
    const tRoot2 = await req("POST", `chats/${chatId}/turns`, {
      text: "ROOT_CONTINUATION",
      branchId: rootBranchId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(tRoot2.status).toBe(202);
    await waitRunTerminal(tRoot2.json["runId"] as string);
    expect(capturedBodies[0]!.body["model"]).toBe("local:8b");

    // /compare with sibling-only parent on rootBranchId MUST fail 422 with 0 dispatches
    capturedBodies = [];
    const badParentCmp = await req("POST", "compare", {
      branchId: rootBranchId,
      parentMessageId: sibAssistantId,
      text: "Compare bad parent",
      connectionAId: connAId,
      modelAId: "model-A",
      connectionBId: connBId,
      modelBId: "local:8b",
      idempotencyKey: `cmp_${randomUUID()}`,
    });
    expect(badParentCmp.status).toBe(422);
    expect(capturedBodies.length).toBe(0);

    // /compare with missing source MUST fail 404 with 0 dispatches
    const badSrcCmp = await req("POST", "compare", {
      branchId: rootBranchId,
      parentMessageId: null,
      text: "Compare missing source",
      sourceScopeIds: ["src_does_not_exist"],
      connectionAId: connAId,
      modelAId: "model-A",
      connectionBId: connBId,
      modelBId: "local:8b",
      idempotencyKey: `cmp_${randomUUID()}`,
    });
    expect(badSrcCmp.status).toBe(404);
    expect(capturedBodies.length).toBe(0);
  });

  it("validates and honors all memory (global/project/chat) and pin (project/chat/branch) scopes", async () => {
    const proj = await req("POST", "projects", { name: "Scoped Proj" });
    const projId = (proj.json["project"] as { id: string }).id;
    const chat = await req("POST", "chats", { title: "Scoped Chat", projectId: projId });
    const chatId = (chat.json["chat"] as { id: string }).id;
    const branchId = (await req("GET", `chats/${chatId}`)).json["activeBranchId"] as string;

    // Missing/nonexistent target IDs rejected at write time
    expect((await req("POST", "memories", { content: "x", scope: "chat" })).status).toBe(422);
    expect((await req("POST", "memories", { content: "x", scope: "project", scopeId: "proj_missing" })).status).toBe(404);
    expect((await req("POST", "pins", { text: "x", scope: "chat", scopeId: "chat_missing" })).status).toBe(404);

    // Seed all 6 scopes
    expect((await req("POST", "memories", { content: "MEM_GLOBAL_X", scope: "global" })).status).toBe(201);
    expect((await req("POST", "memories", { content: "MEM_PROJ_X", scope: "project", scopeId: projId })).status).toBe(201);
    expect((await req("POST", "memories", { content: "MEM_CHAT_X", scope: "chat", scopeId: chatId })).status).toBe(201);
    expect((await req("POST", "pins", { text: "PIN_PROJ_X", scope: "project", scopeId: projId })).status).toBe(201);
    expect((await req("POST", "pins", { text: "PIN_CHAT_X", scope: "chat", scopeId: chatId })).status).toBe(201);
    expect((await req("POST", "pins", { text: "PIN_BRANCH_X", scope: "branch", scopeId: branchId })).status).toBe(201);

    capturedBodies = [];
    const t = await req("POST", `chats/${chatId}/turns`, {
      text: "Check scopes",
      branchId,
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(t.status).toBe(202);
    await waitRunTerminal(t.json["runId"] as string);
    const wireText = JSON.stringify(capturedBodies[0]!.body["messages"]);
    for (const marker of ["MEM_GLOBAL_X", "MEM_PROJ_X", "MEM_CHAT_X", "PIN_PROJ_X", "PIN_CHAT_X", "PIN_BRANCH_X"]) {
      expect(wireText).toContain(marker);
    }

    // Unrelated temporary chat receives NO saved memories or foreign pins
    const temp = await req("POST", "chats", { title: "Temp", temporary: true });
    const tempId = (temp.json["chat"] as { id: string }).id;
    capturedBodies = [];
    const tTemp = await req("POST", `chats/${tempId}/turns`, {
      text: "Temp turn",
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(tTemp.status).toBe(202);
    await waitRunTerminal(tTemp.json["runId"] as string);
    const tempWire = JSON.stringify(capturedBodies[0]!.body["messages"]);
    for (const marker of ["MEM_GLOBAL_X", "MEM_PROJ_X", "MEM_CHAT_X", "PIN_PROJ_X", "PIN_CHAT_X", "PIN_BRANCH_X"]) {
      expect(tempWire).not.toContain(marker);
    }
  });

  it("exposes live foreground root run descriptor in GET /chats/:id while running and clears it once terminal", async () => {
    const chat = await req("POST", "chats", { title: "Live Reload Chat" });
    const chatId = (chat.json["chat"] as { id: string }).id;
    holdPromise = new Promise<void>((resolve) => {
      holdChatReply = resolve;
    });

    const t = await req("POST", `chats/${chatId}/turns`, {
      text: "Hold while reloading",
      modelRefId: modelARefId,
      idempotencyKey: `k_${randomUUID()}`,
    });
    expect(t.status).toBe(202);
    const runId = t.json["runId"] as string;
    const msgId = t.json["messageId"] as string;

    const during = await req("GET", `chats/${chatId}`);
    const activeRun = during.json["activeRun"] as { runId: string; messageId: string; stateVersion: number } | null;
    expect(activeRun).not.toBeNull();
    expect(activeRun!.runId).toBe(runId);
    expect(activeRun!.messageId).toBe(msgId);
    expect(typeof activeRun!.stateVersion).toBe("number");

    holdChatReply!();
    holdChatReply = null;
    await waitRunTerminal(runId);

    const after = await req("GET", `chats/${chatId}`);
    expect(after.json["activeRun"]).toBeNull();
  });
});
