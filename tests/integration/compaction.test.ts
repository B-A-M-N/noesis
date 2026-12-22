import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleTurnContext } from "../../apps/server/src/context/assemble-turn.js";
import { applyCompactionSummary } from "../../apps/server/src/context/compaction.js";
import { Repository } from "../../apps/server/src/db/repository.js";

/**
 * Conversation compaction integration test:
 * - a long history whose context budget omits the oldest messages;
 * - POST /compact reports the omitted candidates;
 * - applying a summary injects the "Earlier conversation summary" system
 *   part into the next assembly (and reports summaryCoveredCount);
 * - without a summary the old behavior holds (no summary system part).
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie: string;
let tmp: string;
let repo: Repository;

function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function buildHistory(chatId: string, branchId: string, turns: number): Promise<Array<{ id: string; content: string }>> {
  const created: Array<{ id: string; content: string }> = [];
  let parentId: string | null = null;
  for (let i = 0; i < turns; i++) {
    const userContent = `user turn ${i}: ${"x".repeat(6000)}`;
    const user = repo.conversations.appendMessage({
      chatId,
      branchId,
      parentMessageId: parentId,
      role: "user",
      content: userContent,
      status: "complete",
    });
    created.push({ id: user.id, content: userContent });
    parentId = user.id;
  }
  repo.conversations.setBranchHead(branchId, parentId!);
  return created;
}

describe("conversation compaction", () => {
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "noesis-compaction-"));
    const dataDir = join(tmp, "data");
    const masterKeyPath = join(tmp, "master.key");
    writeFileSync(masterKeyPath, "compaction-test-master-key-32-char");
    handles = await buildServer({
      dataDir,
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
        setupSecret: issuedSetupSecret(dataDir),
        password: "strong-password-123",
      }),
    });
    expect(res.status).toBe(201);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });

  afterAll(async () => {
    await handles?.app.close();
    handles?.db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reports omitted candidates via POST /compact and no summary is injected before one is applied", async () => {
    const chat = repo.conversations.createChat("compaction", null);
    const branchId = repo.conversations.listBranches(chat.id)[0]!.id;
    const messages = await buildHistory(chat.id, branchId, 14);

    const res = await api(`/api/v1/chats/${chat.id}/compact`, { method: "POST", body: JSON.stringify({ contextTokens: 6144 }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      compactionNeeded: boolean;
      candidateMessageIds: string[];
      estimatedTokens: number;
    };
    expect(body.compactionNeeded).toBe(true);
    expect(body.candidateMessageIds.length).toBeGreaterThan(0);
    // Oldest omitted first.
    expect(body.candidateMessageIds[0]).toBe(messages[0]!.id);
    expect(body.estimatedTokens).toBeGreaterThan(0);

    // No summary yet: the assembled context has no summary system part.
    const assembled = assembleTurnContext(
      { db: handles.db, sources: handles.sources, blobs: handles.blobs },
      { chatId: chat.id, branchId, includeHeadMessageId: messages[messages.length - 1]!.id, text: "next question", userId: null, contextTokensOverride: 12_000 },
    );
    const summaryParts = assembled.messages.filter(
      (m) => m.role === "system" && m.parts.some((p) => p.kind === "text" && p.text.startsWith("Earlier conversation summary")),
    );
    expect(summaryParts).toHaveLength(0);
    expect(assembled.compactionSummary).toBeUndefined();
  });

  it("injects the applied summary as a pinned system part and reports summaryCoveredCount", async () => {
    const chat = repo.conversations.createChat("compaction-apply", null);
    const branchId = repo.conversations.listBranches(chat.id)[0]!.id;
    const messages = await buildHistory(chat.id, branchId, 14);
    const coversThrough = messages[2]!.id;

    const applyRes = await api(`/api/v1/chats/${chat.id}/compact/apply`, {
      method: "POST",
      body: JSON.stringify({ summaryText: "The user is debugging an export pipeline failure.", coversThroughMessageId: coversThrough }),
    });
    expect(applyRes.status).toBe(200);
    const applyBody = (await applyRes.json()) as { applied: boolean; id: string };
    expect(applyBody.applied).toBe(true);
    expect(applyBody.id).toMatch(/^csum_/);

    const assembled = assembleTurnContext(
      { db: handles.db, sources: handles.sources, blobs: handles.blobs },
      { chatId: chat.id, branchId, includeHeadMessageId: messages[messages.length - 1]!.id, text: "next question", userId: null, contextTokensOverride: 12_000 },
    );
    // The summary must be injected only when messages through its coverage
    // were actually omitted by the context budget.
    const summaryText = assembled.messages
      .filter((m) => m.role === "system")
      .map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" "))
      .find((t) => t.startsWith("Earlier conversation summary (through message " + coversThrough + "):"));
    expect(summaryText).toBeDefined();
    expect(summaryText).toContain("The user is debugging an export pipeline failure.");
    expect(assembled.compactionSummary?.throughMessageId).toBe(coversThrough);
    expect(assembled.compactionSummary?.summaryCoveredCount).toBeGreaterThanOrEqual(1);
  });

  it("rejects apply for a message outside the branch and oversize summaries", async () => {
    const chat = repo.conversations.createChat("compaction-guard", null);
    const badRes = await api(`/api/v1/chats/${chat.id}/compact/apply`, {
      method: "POST",
      body: JSON.stringify({ summaryText: "s", coversThroughMessageId: "msg_nonexistent" }),
    });
    expect(badRes.status).toBe(404);

    const oversize = await api(`/api/v1/chats/${chat.id}/compact/apply`, {
      method: "POST",
      body: JSON.stringify({ summaryText: "a".repeat(20_001), coversThroughMessageId: "msg_nonexistent" }),
    });
    expect(oversize.status).toBe(400);

    const missing = await api("/api/v1/chats/chat_missing/compact", { method: "POST", body: JSON.stringify({}) });
    expect(missing.status).toBe(404);
  });
});
