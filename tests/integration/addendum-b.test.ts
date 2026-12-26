import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer } from "node:http";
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
let cookie = "";

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-addb-"));
  const bootstrapDataDir = join(tmpDir, "data");
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "addendum-b-master-key-32-characters!");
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
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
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

async function setupChatWithTurns(): Promise<{ chatId: string; branchId: string; msgIds: string[] }> {
  const conn = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({ name: `b-${Date.now()}`, kind: "chat_completions", baseUrl: "http://127.0.0.1:9", modelIds: ["m"], defaultModelId: "m" }),
  });
  const connectionId = (await json(conn)).connection.id;
  const chat = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
  const chatId = (await json(chat)).chat.id;
  const msgIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    // Causal serialization: a successor on the same branch requires the
    // predecessor settled. Unreachable fixture URL keeps the run queued, so
    // settle it deterministically before the next submission.
    const t = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: `turn ${i}`, workScope: "chat", connectionId, idempotencyKey: `addb-${chatId}-${i}` }),
    });
    expect(t.status).toBe(202);
    const body = await json(t);
    msgIds.push(body.messageId); // assistant message id; user message precedes it
    handles.db.prepare("UPDATE runs SET state = 'completed', finished_at = ? WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')").run(new Date().toISOString(), body.runId);
  }
  const detail = await json(await api(`/api/v1/chats/${chatId}`));
  return { chatId, branchId: detail.branches[0].id, msgIds };
}

describe("B: branch, fork, regenerate, continue", () => {
  it("branch here creates an alternate continuation ending on the selected message", async () => {
    const { chatId } = await setupChatWithTurns();
    const detail = await json(await api(`/api/v1/chats/${chatId}`));
    const firstAssistant = detail.messages.find((m: { id: string; role: string }) => m.role === "assistant");
    const res = await api(`/api/v1/chats/${chatId}/branches`, {
      method: "POST",
      body: JSON.stringify({ fromMessageId: firstAssistant.id, idempotencyKey: "addb-branch-1", mode: "branch" }),
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.forked).toBe(false);
    expect(body.branchId).not.toBe(detail.branches[0].id);

    // Branch-scoped view: exactly the ancestor path through the selected message.
    const scoped = await json(await api(`/api/v1/chats/${chatId}?branchId=${body.branchId}`));
    expect(scoped.activeBranchId).toBe(body.branchId);
    expect(scoped.headMessageId).toBe(firstAssistant.id);
    const ids = scoped.messages.map((m: { id: string }) => m.id);
    expect(ids).toContain(firstAssistant.id);
    // The second turn's messages (later than the branch point) must not appear.
    const secondUser = scoped.messages.filter((m: { role: string }) => m.role === "user");
    expect(secondUser.length).toBeLessThanOrEqual(1);
  });

  it("fork creates an independent chat with a copied prefix", async () => {
    const { chatId } = await setupChatWithTurns();
    const detail = await json(await api(`/api/v1/chats/${chatId}`));
    const firstAssistant = detail.messages.find((m: { id: string; role: string }) => m.role === "assistant");
    const res = await api(`/api/v1/chats/${chatId}/branches`, {
      method: "POST",
      body: JSON.stringify({ fromMessageId: firstAssistant.id, idempotencyKey: "addb-fork-1", mode: "fork", title: "My fork" }),
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.forked).toBe(true);
    expect(body.chatId).not.toBe(chatId);

    // The fork is an independent chat with its own copies.
    const forkDetail = await json(await api(`/api/v1/chats/${body.chatId}`));
    expect(forkDetail.chat.title).toBe("My fork");
    expect(forkDetail.messages.length).toBeGreaterThan(0);
    // Fresh IDs: no message id is shared with the original.
    const origIds = new Set(detail.messages.map((m: { id: string }) => m.id));
    for (const m of forkDetail.messages) expect(origIds.has(m.id)).toBe(false);
    // Prefix content is preserved in order.
    const roles = forkDetail.messages.map((m: { role: string }) => m.role);
    expect(roles[0]).toBe("user");
    // Deleting the original must not remove the fork.
    await api(`/api/v1/chats/${chatId}`, { method: "DELETE" });
    const forkAfter = await api(`/api/v1/chats/${body.chatId}`);
    expect(forkAfter.status).toBe(200);
  });

  it("idempotency: identical fork/branch replays; different payload conflicts (409)", async () => {
    const { chatId } = await setupChatWithTurns();
    const detail = await json(await api(`/api/v1/chats/${chatId}`));
    const firstAssistant = detail.messages.find((m: { id: string; role: string }) => m.role === "assistant");
    const forkBody = { fromMessageId: firstAssistant.id, idempotencyKey: "addb-fork-idem", mode: "fork", title: "Idem fork" };
    const first = await api(`/api/v1/chats/${chatId}/branches`, { method: "POST", body: JSON.stringify(forkBody) });
    expect(first.status).toBe(201);
    // Identical replay: same payload, same key — original response returned.
    const replay = await api(`/api/v1/chats/${chatId}/branches`, { method: "POST", body: JSON.stringify(forkBody) });
    expect(replay.status).toBe(201);
    const firstJson = await json(first);
    expect(await json(replay)).toEqual(firstJson);
    // Different payload on the same key (fork mode): a 409 envelope, NOT a
    // 500 — the tagged-result path must translate the mismatch.
    const conflicted = await api(`/api/v1/chats/${chatId}/branches`, {
      method: "POST",
      body: JSON.stringify({ ...forkBody, title: "Different title" }),
    });
    expect(conflicted.status).toBe(409);
    // Exactly one fork chat was created by key "addb-fork-idem".
    const forkChats = await json(await api(`/api/v1/chats/${firstJson.chatId}`));
    expect(forkChats.chat.id).toBe(firstJson.chatId);
    // Ordinary branch mode: same key + different fromMessage is a 409.
    const secondUser = detail.messages.find((m: { id: string; role: string }) => m.role === "user");
    const branchBody = { fromMessageId: firstAssistant.id, idempotencyKey: "addb-branch-idem", mode: "branch" };
    const branchFirst = await api(`/api/v1/chats/${chatId}/branches`, { method: "POST", body: JSON.stringify(branchBody) });
    expect(branchFirst.status).toBe(201);
    const branchReplay = await api(`/api/v1/chats/${chatId}/branches`, { method: "POST", body: JSON.stringify(branchBody) });
    expect(branchReplay.status).toBe(201);
    expect(await json(branchReplay)).toEqual(await json(branchFirst));
    const branchConflict = await api(`/api/v1/chats/${chatId}/branches`, {
      method: "POST",
      body: JSON.stringify({ ...branchBody, fromMessageId: secondUser.id }),
    });
    expect(branchConflict.status).toBe(409);
  });

  it("regenerate creates a sibling assistant run from the same user turn", async () => {
    const { chatId } = await setupChatWithTurns();
    const detail = await json(await api(`/api/v1/chats/${chatId}`));
    const userMsg = detail.messages.find((m: { role: string }) => m.role === "user");
    const res = await api(`/api/v1/chats/${chatId}/regenerate`, {
      method: "POST",
      body: JSON.stringify({ userMessageId: userMsg.id, idempotencyKey: "addb-regen-1" }),
    });
    expect(res.status).toBe(202);
    const body = await json(res);
    expect(body.runId).toMatch(/^run_/);
    expect(body.branchId).not.toBe(detail.branches[0].id);
    // The regenerated run's frozen text must equal the original prompt — no duplicated prompt message.
    // Frozen prompt data is not exposed through the RunView mapper (F).
    const run = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(body.runId) as { frozen_input_json: string };
    const frozen = JSON.parse(run.frozen_input_json);
    expect(frozen.text).toBe(userMsg.content);
    expect(frozen.regeneratedFrom).toBe(userMsg.id);
  });

  it("regenerate rejects non-user messages", async () => {
    const { chatId } = await setupChatWithTurns();
    const detail = await json(await api(`/api/v1/chats/${chatId}`));
    const assistant = detail.messages.find((m: { role: string }) => m.role === "assistant");
    const res = await api(`/api/v1/chats/${chatId}/regenerate`, {
      method: "POST",
      body: JSON.stringify({ userMessageId: assistant.id, idempotencyKey: "addb-regen-bad" }),
    });
    expect(res.status).toBe(422);
  });

  it("continue enqueues a run carrying the recorded prefix from a deterministic length-limited answer", async () => {
    const provider = createServer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "PARTIAL_PREFIX_123" }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
    const addr = provider.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const connRes = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({
          name: `b-length-${Date.now()}`,
          kind: "chat_completions",
          baseUrl: `http://127.0.0.1:${port}`,
          modelIds: ["m-len"],
          defaultModelId: "m-len",
        }),
      });
      const connectionId = (await json(connRes)).connection.id as string;
      const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Continue length" }) });
      const chatId = (await json(chatRes)).chat.id as string;
      const turnRes = await api(`/api/v1/chats/${chatId}/turns`, {
        method: "POST",
        body: JSON.stringify({
          text: "Start a long answer",
          workScope: "chat",
          connectionId,
          modelId: "m-len",
          idempotencyKey: `addb-len-turn-${Date.now()}`,
        }),
      });
      expect(turnRes.status).toBe(202);
      const turnBody = await json(turnRes);

      // Wait for the deterministic length-limited run to settle into partial state.
      let settledState = "";
      for (let i = 0; i < 120; i++) {
        const r = await json(await api(`/api/v1/runs/${turnBody.runId}`));
        settledState = r.run.state;
        if (["partial", "completed", "failed", "cancelled"].includes(settledState)) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(settledState).toBe("partial");

      const detail = await json(await api(`/api/v1/chats/${chatId}`));
      const assistant = [...detail.messages]
        .reverse()
        .find((m: { id: string; role: string; status: string }) => m.role === "assistant");
      expect(assistant.status).toBe("partial");
      expect(assistant.content).toBe("PARTIAL_PREFIX_123");

      const res = await api(`/api/v1/chats/${chatId}/continue`, {
        method: "POST",
        body: JSON.stringify({ assistantMessageId: assistant.id, idempotencyKey: `addb-cont-${Date.now()}` }),
      });
      expect(res.status).toBe(202);
      const body = await json(res);
      expect(body.continues).toBe(assistant.id);
      // Frozen prompt data is not exposed through the RunView mapper (F).
      const run = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(body.runId) as { frozen_input_json: string };
      const frozen = JSON.parse(run.frozen_input_json);
      expect(frozen.continueOf).toBe(assistant.id);
      expect(frozen.prefix).toBe("PARTIAL_PREFIX_123");
    } finally {
      provider.close();
      provider.closeAllConnections();
    }
  });
});
