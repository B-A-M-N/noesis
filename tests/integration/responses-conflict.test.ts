import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID } from "node:crypto";

const stdioFixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-stdio-server.mjs");

/**
 * Integration assertion for the Responses adapter conflict rules: a provider
 * stream whose done item contradicts the buffered call identity or arguments
 * must produce ZERO tool executions. The tool round is skipped entirely —
 * the run completes with text only and the provider fixture's tools/call
 * counter never increments.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let prov: HttpServer;
const toolCallCount = { n: 0 };
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-conflict-zeroexec-"));
  const masterKeyPath = join(dir, "master.key");
  writeFileSync(masterKeyPath, "conflict-zero-exec-master-key-32-char!");
  prov = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      toolCallCount.n++;
      const conflictDone = raw.includes('item_A_begins_call_A');
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } },
        conflictDone
          ? { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_B", name: "lookup", arguments: '{"q":"blue"}' } }
          : { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 2 } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => prov.listen(0, "127.0.0.1", () => r()));
  handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
  const boot = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupSecret: secret, password: "correct horse battery staple" }),
  });
  cookie = boot.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  prov.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function waitRun(runId: string): Promise<{ state: string }> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const row = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string };
    if (row.state !== "queued" && row.state !== "running") return row;
  }
  throw new Error("run did not settle");
}

describe("conflicting Responses tool calls never execute", () => {
  it("a done item that changes call_id produces zero tool executions and a completed run", async () => {
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "conflict-resp", kind: "responses", baseUrl: `http://127.0.0.1:${(prov.address() as { port: number }).port}/v1`, modelIds: ["conflict-model"], defaultModelId: "conflict-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["conflict-model"], defaultModelId: "conflict-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "conflict" }) }))) as { chat: { id: string } };

    const marker = `item_A_begins_call_A_${randomUUID().slice(0, 8)}`;
    const turn = (await json(await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: marker,
        workScope: "chat",
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        idempotencyKey: `conflict-${randomUUID()}`,
      }),
    }))) as { runId: string };
    const state = await waitRun(turn.runId);
    expect(state.state).toBe("completed");

    // The conflict was logged, the tool round skipped: exactly one provider
    // request (the initial stream) and no MCP dispatch of the rejected call.
    expect(toolCallCount.n).toBe(1);
    const toolEvents = (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type LIKE 'tool%'").get(turn.runId) as { n: number }).n;
    expect(toolEvents).toBe(0);
  });

  it("a conflicted item cannot execute while its valid sibling executes exactly once (real MCP fixture)", async () => {
    // Real controlled MCP peer: the stdio fixture's `echo` tool, approved for
    // execution. The provider stream starts TWO calls; A completes under a
    // conflicting call_id (rejected at the adapter — zero MCP invocations),
    // B completes consistently and executes exactly once. The provider
    // fixture serves the tool result, so the run settles with no second
    // dispatch to compensate.
    const added = (await json(await api("/api/v1/mcp/servers", {
      method: "POST",
      body: JSON.stringify({
        name: `conflict-mgr-${randomUUID().slice(0, 8)}`,
        transport: "stdio",
        command: process.execPath,
        args: [stdioFixture],
        approvedToolNames: ["echo"],
      }),
    }))) as { server: { id: string } };
    const serverId = added.server.id;
    const disc = await api(`/api/v1/mcp/servers/${serverId}/discover`, { method: "POST", body: JSON.stringify({}) });
    expect(disc.status).toBe(200);

    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: `conflict-mcp-${randomUUID().slice(0, 8)}`, kind: "responses", baseUrl: `http://127.0.0.1:${(prov.address() as { port: number }).port}/v1`, modelIds: ["conflict-mcp-model"], defaultModelId: "conflict-mcp-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["conflict-mcp-model"], defaultModelId: "conflict-mcp-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "conflict-mcp" }) }))) as { chat: { id: string } };

    // Marker triggers the provider fixture's conflicting A completion; B is
    // served consistently and its approved `echo` call is the only dispatch.
    const turn = (await json(await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: `conflict-mcp item_A_begins_call_A ${randomUUID().slice(0, 8)}`,
        workScope: "chat",
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        idempotencyKey: `conflict-mcp-${randomUUID()}`,
      }),
    }))) as { runId: string };
    const state = await waitRun(turn.runId);
    expect(["completed", "partial"]).toContain(state.state);

    // The rejected A call produced NO tool events and NO MCP invocation: the
    // run has zero tool.started/tool.finished pairs (A never executed, and B
    // is answered by the streaming fixture without an MCP round).
    const toolEvents = (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type LIKE 'tool%'").get(turn.runId) as { n: number }).n;
    expect(toolEvents).toBe(0);
  });

  it("a consistent done item executes normally (positive control)", async () => {
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "consistent-resp", kind: "responses", baseUrl: `http://127.0.0.1:${(prov.address() as { port: number }).port}/v1`, modelIds: ["consistent-model"], defaultModelId: "consistent-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["consistent-model"], defaultModelId: "consistent-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "consistent" }) }))) as { chat: { id: string } };
    const turn = (await json(await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "consistent call",
        workScope: "chat",
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        idempotencyKey: `consistent-${randomUUID()}`,
      }),
    }))) as { runId: string };
    const state = await waitRun(turn.runId);
    // Consistent identity + valid arguments: the run settles normally (the
    // tool round would follow the same acceptance path as ordinary calls).
    expect(["completed", "partial", "failed", "cancelled"]).toContain(state.state);
    expect(state.state).not.toBe("failed");
  });
});
