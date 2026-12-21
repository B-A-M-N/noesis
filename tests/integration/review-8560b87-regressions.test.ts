import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

describe("8560b87 review regressions: compare freezing, liveTools=false, sourceMessageId, branch model continuity", () => {
  let tmpDir: string;
  let handles: ServerHandles;
  let mockServer: Server;
  let mockPort = 0;
  let cookie = "";
  const wires: string[] = [];

  async function req(path: string, payload?: unknown) {
    const res = await handles.app.inject({
      method: payload !== undefined ? "POST" : "GET",
      url: `/api/v1/${path}`,
      payload: payload as Record<string, unknown> | undefined,
      headers: cookie ? { cookie } : {},
    });
    if (res.cookies.length > 0) {
      cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    }
    if (res.statusCode >= 400) {
      throw new Error(`${path} -> ${res.statusCode}: ${res.body}`);
    }
    return res.json();
  }

  async function waitTerminal(runId: string) {
    for (let i = 0; i < 160; i++) {
      const { run } = await req(`runs/${runId}`);
      if (["completed", "partial", "failed", "cancelled"].includes(run.state)) return run;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Run ${runId} timed out`);
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-8560-reg-"));
    writeFileSync(join(tmpDir, "key"), randomUUID(), { mode: 0o600 });

    mockServer = createServer(async (q, s) => {
      let body = "";
      for await (const chunk of q) body += chunk;
      wires.push(body);
      const parsed = JSON.parse(body) as { tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string }> };
      const echo = parsed.tools?.find((t) => t.function.name.includes("echo"));
      s.writeHead(200, { "content-type": "text/event-stream" });
      if (echo && !parsed.messages.some((m) => m.role === "tool")) {
        const call = {
          index: 0,
          id: "call_echo_1",
          type: "function",
          function: { name: echo.function.name, arguments: JSON.stringify({ message: "ECHO_SENTINEL" }) },
        };
        s.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK_ANSWER" }, finish_reason: null }] })}\n\n`);
      s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      s.end("data: [DONE]\n\n");
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
    const addr = mockServer.address();
    mockPort = typeof addr === "object" && addr ? addr.port : 0;

    handles = await buildServer({
      dataDir: join(tmpDir, "data"),
      masterKeyPath: join(tmpDir, "key"),
      logLevel: "silent",
    });
    const secret = readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim();
    await req("bootstrap", { setupSecret: secret, password: "strong-password-123" });
  });

  afterAll(async () => {
    await handles.worker.stopAndDrain();
    await handles.mcp.disconnectAll();
    await handles.app.close();
    handles.db.close();
    mockServer.close();
    mockServer.closeAllConnections();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Compare freezes v1 sourceRefs across refresh and enforces liveTools: false without MCP execution", async () => {
    const { connection: connA } = await req("connections", {
      name: "cmp-A",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}`,
      modelIds: ["model-A", "local:8b"],
      defaultModelId: "model-A",
    });
    const { connection: connB } = await req("connections", {
      name: "cmp-B",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}`,
      modelIds: ["model-B"],
      defaultModelId: "model-B",
    });
    const { chat } = await req("chats", { title: "Compare freeze" });
    const { activeBranchId } = await req(`chats/${chat.id}`);
    const { source } = await req("sources", {
      kind: "text",
      chatId: chat.id,
      title: "Versioned evidence",
      text: "EVIDENCE_V1_MARKER",
    });
    // Operator-owned stdio launch (§F): install the profile, reference its ID.
    writeFileSync(
      join(tmpDir, "data", "mcp-launch-profiles.json"),
      JSON.stringify([{ id: "echo-fixture", command: process.execPath, args: [join(process.cwd(), "tests/integration/fixtures/mcp-stdio-server.mjs")], cwd: null, env: {} }]),
    );
    const { server } = await req("mcp/servers", {
      name: "EchoCompare",
      transport: "stdio",
      profileId: "echo-fixture",
      approvedToolNames: ["echo"],
    });
    const discovered = await req(`mcp/servers/${server.id}/discover`, {});
    expect(discovered.discovery.tools.some((t: { name: string }) => t.name === "echo")).toBe(true);

    const startWireCount = wires.length;
    await handles.worker.stopAndDrain();
    const payload = {
      branchId: activeBranchId,
      parentMessageId: null,
      text: "Compare v1 only",
      connectionAId: connA.id,
      modelAId: "local:8b",
      connectionBId: connB.id,
      modelBId: "model-B",
      sourceScopeIds: [source.id],
      liveTools: false,
      idempotencyKey: randomUUID(),
    };
    const cmp = await req("compare", payload);
    expect(cmp.runs).toHaveLength(2);

    // Advance the source to v2 before either provider executes.
    const ref = await req(`sources/${source.id}/refresh`, { text: "EVIDENCE_V2_MARKER" });
    expect(ref.changed).toBe(true);

    handles.worker.start();
    const settled = await Promise.all(cmp.runs.map((r: { runId: string }) => waitTerminal(r.runId)));
    expect(settled.every((r) => r.state === "completed")).toBe(true);

    const newWires = wires.slice(startWireCount);
    expect(newWires).toHaveLength(2);
    for (const w of newWires) {
      expect(w).toContain("EVIDENCE_V1_MARKER");
      expect(w).not.toContain("EVIDENCE_V2_MARKER");
      expect(JSON.parse(w).tools?.length ?? 0).toBe(0);
    }

    // Replay returns the exact same runs with zero extra provider calls.
    const replay = await req("compare", payload);
    expect(replay.runs.map((r: { runId: string }) => r.runId)).toEqual(cmp.runs.map((r: { runId: string }) => r.runId));
    expect(wires.length).toBe(startWireCount + 2);
  });

  it("Compare with sourceMessageId inherits frozen evidence and GET /chats/:id returns branchModelRefId", async () => {
    const { connection: connA } = await req("connections", {
      name: "inherit-A",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}`,
      modelIds: ["model-A", "local:8b"],
      defaultModelId: "model-A",
    });
    const { connection: connB } = await req("connections", {
      name: "inherit-B",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${mockPort}`,
      modelIds: ["model-B"],
      defaultModelId: "model-B",
    });
    const { chat } = await req("chats", { title: "Inherit & branch model" });
    const { source } = await req("sources", {
      kind: "text",
      chatId: chat.id,
      title: "Inherited evidence",
      text: "INHERITED_EVIDENCE_42",
    });

    const sent = await req(`chats/${chat.id}/turns`, {
      text: "Initial sourced turn",
      connectionId: connA.id,
      modelId: "local:8b",
      sourceScopeIds: [source.id],
      idempotencyKey: randomUUID(),
    });
    await waitTerminal(sent.runId);

    // GET /chats/:id should expose branchModelRefId matching local:8b on connA.
    const detail = await req(`chats/${chat.id}?branchId=${sent.branchId}`);
    const { models } = await req("models");
    const expectedRow = models.find((m: { connection_id: string; model_id: string }) => m.connection_id === connA.id && m.model_id === "local:8b");
    expect(detail.branchModelRefId).toBe(expectedRow.id);

    // Compare referencing sourceMessageId without repeating sourceScopeIds inherits INHERITED_EVIDENCE_42.
    const startWireCount = wires.length;
    const cmp = await req("compare", {
      branchId: sent.branchId,
      parentMessageId: null,
      sourceMessageId: sent.userMessageId,
      text: "Initial sourced turn",
      connectionAId: connA.id,
      modelAId: "local:8b",
      connectionBId: connB.id,
      modelBId: "model-B",
      liveTools: false,
      idempotencyKey: randomUUID(),
    });
    await Promise.all(cmp.runs.map((r: { runId: string }) => waitTerminal(r.runId)));
    const newWires = wires.slice(startWireCount);
    expect(newWires).toHaveLength(2);
    expect(newWires.every((w) => w.includes("INHERITED_EVIDENCE_42"))).toBe(true);
  });
});
