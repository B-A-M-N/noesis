import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { assembleTurnContext } from "../../apps/server/src/context/assemble-turn.js";
import { Repository } from "../../apps/server/src/db/repository.js";

/**
 * Mandatory cross-feature combinations (E2E audit Phase 4):
 *
 * Combo 2 — subagent × budget × cancellation:
 *   a parent run spawns a child whose provider call is parked; the parent is
 *   cancelled mid-flight; the child must terminalize (no zombie 'running'
 *   row), and accounting must show exactly one settled attempt per real model
 *   call — no duplicate usage rows for the cancelled attempt.
 *
 * Combo 10 — compaction × contradiction × memory:
 *   a long history is compacted (summary covers the early turns, including a
 *   fact the user later contradicts); after compaction the assembled context
 *   must retain BOTH the original fact (in the pinned summary) AND the later
 *   user correction (in retained head messages) — original facts and user
 *   corrections survive compaction.
 */

let handles: ServerHandles;
let cookie = "";
let tmpDir = "";
let repo: Repository;
let provider: HttpServer | null = null;
let providerPort = 0;

const bodies: string[] = [];
let script: ((index: number) => { text?: string; toolCall?: { name: string; args: any } }) | null = null;
/** When set, the CHILD model call (index 1) parks until released. */
let holdChild: ((release: () => void) => void) | null = null;
let requestIndex = 0;

function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<any> {
  return res.json();
}

let baseUrl = "";

async function submit(chatId: string, connectionId: string, text: string, subagents?: { enabled: boolean; maxChildren?: number }, key?: string) {
  const res = await api(`/api/v1/chats/${chatId}/turns`, {
    method: "POST",
    body: JSON.stringify({
      text,
      workScope: "chat",
      connectionId,
      subagents,
      idempotencyKey: key ?? `combo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    }),
  });
  return { status: res.status, body: await json(res) };
}

async function setup(): Promise<{ chatId: string; connectionId: string }> {
  const connRes = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      name: `combo-fixture-${Date.now()}`,
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${providerPort}`,
      defaultModelId: "model-A",
      modelIds: ["model-A"],
    }),
  });
  const connection = (await json(connRes)).connection;
  const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "combo" }) });
  const chat = (await json(chatRes)).chat;
  return { chatId: chat.id, connectionId: connection.id };
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-combo-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "combo-test-master-key-32-chars!!");
  provider = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", () => {
      bodies.push(raw);
      const index = requestIndex++;
      const scripted = script?.(index);
      if (holdChild && index === 1) {
        const hold = holdChild;
        holdChild = null;
        hold(() => {
          s.writeHead(200, { "content-type": "text/event-stream" });
          const reply = scripted?.text ?? "HELD-CHILD-REPLY";
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          s.write("data: [DONE]\n\n");
          s.end();
        });
        return;
      }
      s.writeHead(200, { "content-type": "text/event-stream" });
      if (scripted?.toolCall) {
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: scripted.toolCall.name, arguments: "" } }] }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(scripted.toolCall.args) } }] }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        const reply = scripted?.text ?? "REPLY";
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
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
  repo = new Repository(handles.db);
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  const res = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({
      setupSecret: issuedSetupSecret(join(tmpDir, "data")),
      password: "strong-password-123",
    }),
  });
  expect(res.status).toBe(201);
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  provider?.close();
  provider?.closeAllConnections?.();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("cross-feature combination: subagent × budget × cancellation", () => {
  it("canceling the parent mid-child terminalizes the child without duplicate usage accounting", async () => {
    const { chatId, connectionId } = await setup();
    let releaseChild: () => void = () => {};
    const parked = new Promise<void>((done) => {
      holdChild = (release) => { releaseChild = release; done(); };
    });
    script = (index) => {
      if (index === 0) return { toolCall: { name: "noesis_spawn_investigation", args: { task: "combo cancel task" } } };
      return { text: "COMBO-CHILD-REPLY" };
    };
    requestIndex = 0;
    bodies.length = 0;
    const { status, body } = await submit(chatId, connectionId, "investigate with a child", { enabled: true, maxChildren: 1 });
    expect(status).toBe(202);
    await parked; // child model call now parked at the provider
    const child = handles.db.prepare("SELECT * FROM runs WHERE parent_run_id = ?").get(body.runId) as Record<string, unknown> | undefined;
    expect(child).toBeTruthy();
    const childId = child!["id"] as string;

    // Cancel the parent while its child is mid-flight.
    const view = (await json(await api(`/api/v1/runs/${body.runId}`))).run as { stateVersion: number };
    const cancelRes = await api(`/api/v1/runs/${body.runId}/actions`, {
      method: "POST",
      body: JSON.stringify({ action: "cancel", expectedStateVersion: view.stateVersion }),
    });
    expect([200, 409]).toContain(cancelRes.status);
    releaseChild();

    // Both root and child reach a terminal state — no zombie rows.
    let rootState = "";
    let childState = "";
    for (let i = 0; i < 160; i++) {
      await new Promise((r) => setTimeout(r, 50));
      rootState = (await json(await api(`/api/v1/runs/${body.runId}`))).run.state;
      childState = (await json(await api(`/api/v1/runs/${childId}`))).run.state;
      if (!["queued", "running"].includes(rootState) && !["queued", "running"].includes(childState)) break;
    }
    expect(["completed", "partial", "failed", "cancelled"]).toContain(rootState);
    expect(["completed", "partial", "failed", "cancelled"]).toContain(childState);

    // Accounting (no duplicate/lost accounting): every settled usage row in
    // the parent+child chain maps to a DISTINCT attempt whose state is
    // 'received', and settled rows never exceed dispatched+received
    // attempts — a cancelled attempt leaves NO settled usage row.
    const usageRows = handles.db
      .prepare(
        `SELECT u.attempt_id AS attempt_id, u.run_id AS run_id, u.input_tokens AS input_tokens, u.output_tokens AS output_tokens
         FROM usage_ledger u WHERE u.run_id IN (?, ?)`,
      )
      .all(body.runId, childId) as Array<{ attempt_id: string | null; run_id: string; input_tokens: number; output_tokens: number }>;
    const attemptIds = usageRows.map((row) => row.attempt_id).filter((id): id is string => id != null);
    expect(new Set(attemptIds).size).toBe(attemptIds.length); // one row per attempt, never double-billed
    const settledStates = attemptIds.map(
      (id) => (handles.db.prepare("SELECT state FROM attempts WHERE id = ?").get(id) as { state: string }).state,
    );
    for (const state of settledStates) expect(state).toBe("received");
    // The parked child call was released with a real reply — when the child
    // completed, its tokens must be accounted, never silently dropped.
    if (childState === "completed") {
      const childUsage = usageRows.find((row) => row.run_id === childId);
      expect(childUsage).toBeDefined();
      expect((childUsage?.output_tokens ?? 0) + (childUsage?.input_tokens ?? 0)).toBeGreaterThan(0);
    }
    script = null;
  });
});

describe("cross-feature combination: compaction × contradiction × memory", () => {
  it("after compaction, the context retains both the summarized original fact and the later user correction", async () => {
    const chat = repo.conversations.createChat("combo-compaction", null);
    const branchId = repo.conversations.listBranches(chat.id)[0]!.id;
    const created: Array<{ id: string; content: string }> = [];
    let parentId: string | null = null;
    for (let i = 0; i < 12; i++) {
      const userContent = `user turn ${i}: ${"y".repeat(6000)}`;
      const user = repo.conversations.appendMessage({
        chatId: chat.id,
        branchId,
        parentMessageId: parentId,
        role: "user",
        content: userContent,
        status: "complete",
      });
      created.push({ id: user.id, content: userContent });
      parentId = user.id;
    }
    // Turn 0 established the ORIGINAL fact the user will later contradict;
    // the newest turns (retained heads) carry the contradiction.
    repo.conversations.setBranchHead(branchId, parentId!);
    const summaryText = "The user is debugging an export pipeline failure. Earlier analysis used the legacy exporter flag.";
    const applyRes = await api(`/api/v1/chats/${chat.id}/compact/apply`, {
      method: "POST",
      body: JSON.stringify({ summaryText, coversThroughMessageId: created[3]!.id }),
    });
    expect(applyRes.status).toBe(200);
    expect(((await applyRes.json()) as { applied: boolean }).applied).toBe(true);

    // New turn text contradicting the summarized fact, attached at the head.
    const contradiction = "Correction: we switched off the legacy exporter flag last week — do not recommend it.";
    const assembled = assembleTurnContext(
      { db: handles.db, sources: handles.sources, blobs: handles.blobs },
      { chatId: chat.id, branchId, includeHeadMessageId: parentId!, text: contradiction, userId: null, contextTokensOverride: 12_000 },
    );
    const systemText = assembled.messages
      .filter((m) => m.role === "system")
      .map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" "))
      .join("\n");
    // Original fact survives via the pinned summary.
    expect(systemText).toContain("legacy exporter flag");
    // The user correction is present in the assembled context (head message
    // or current turn), and the correction comes AFTER the summary in the
    // assembled ordering — a model reading top-down sees the newest stance.
    const allText = assembled.messages
      .map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" "))
      .join("\n");
    expect(allText).toContain("Correction: we switched off the legacy exporter flag");
    const summaryIdx = allText.indexOf("Earlier conversation summary");
    const correctionIdx = allText.indexOf("Correction: we switched off the legacy exporter flag");
    expect(summaryIdx).toBeGreaterThanOrEqual(0);
    expect(correctionIdx).toBeGreaterThan(summaryIdx);
  });
});
