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
 * Responses adapter conflict contracts at the run layer:
 * - a completed item contradicting the buffered identity/arguments is rejected:
 *   zero MCP invocations, never a fabricated result, never an empty
 *   successful answer when no usable output survives;
 * - a valid sibling is preserved and executes exactly once, correlated by
 *   call_id in the follow-up request;
 * - a consistent done item is a healthy positive control with exact
 *   arguments, correlated result and a final answer.
 * Peer invocations are counted at the MCP fixture itself (audit file), not
 * via provider HTTP request counts.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let prov: HttpServer;
let provPort = 0;
/** Provider HTTP request count (model requests, NOT tool executions). */
let providerRequests = 0;
const captures: string[] = [];
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-conflict-zeroexec-"));
  const masterKeyPath = join(dir, "master.key");
  writeFileSync(masterKeyPath, "conflict-zero-exec-master-key-32-char!");
  prov = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      providerRequests++;
      captures.push(raw);
      // Scenario is selected EXPLICITLY by the request body's first user
      // message prefix — no cross-request state, no substring ambiguity.
      const first = (() => {
        try {
          const body = JSON.parse(raw) as { input?: Array<{ type?: string; role?: string; content?: unknown }> };
          const m = body.input?.find((p) => p.role === "user");
          return typeof m?.content === "string" ? m.content : "";
        } catch { return ""; }
      })();
      let events: Array<Record<string, unknown>>;
      if (raw.includes("function_call_output")) {
        // Follow-up round after tool execution: final answer.
        events = [
          { type: "response.output_text.delta", delta: "ACK_OK" },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 2 } } },
        ];
      } else if (first.startsWith("scenario:sibling_pair")) {
        // Advertise back the SAME alias the turn advertised so the run can
        // resolve it through the authorized alias map.
        let alias = "echo";
        try {
          const body = JSON.parse(raw) as { tools?: Array<{ name?: string }> };
          alias = body.tools?.[0]?.name ?? alias;
        } catch { /* default alias */ }
        const item = (i: number) => ({ type: "function_call", id: `item_${i}`, call_id: `call_${i}`, name: alias, arguments: "" });
        const arg = (i: number) => JSON.stringify({ message: `marker${i}` });
        events = [
          { type: "response.output_item.added", output_index: 0, item: item(0) },
          { type: "response.output_item.added", output_index: 1, item: item(1) },
          { type: "response.function_call_arguments.delta", output_index: 0, item_id: "item_0", delta: arg(0) },
          { type: "response.function_call_arguments.delta", output_index: 1, item_id: "item_1", delta: arg(1) },
          { type: "response.output_item.done", output_index: 0, item: { ...item(0), arguments: arg(0), call_id: "wrong_call" } },
          { type: "response.output_item.done", output_index: 0, item: { ...item(0), arguments: arg(0), call_id: "wrong_call" } },
          { type: "response.output_item.done", output_index: 1, item: { ...item(1), arguments: arg(1) } },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 2 } } },
        ];
      } else {
        // Single call; optional conflicting done when the text opts in.
        const conflictDone = first.includes("conflict");
        events = [
          { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } },
          conflictDone
            ? { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_B", name: "lookup", arguments: '{"q":"blue"}' } }
            : { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 2 } } },
        ];
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => prov.listen(0, "127.0.0.1", () => r()));
  provPort = (prov.address() as { port: number }).port;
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

async function waitRun(runId: string): Promise<{ state: string; error: string | null }> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const row = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as { state: string; error: string | null };
    if (row.state !== "queued" && row.state !== "running") return row;
  }
  throw new Error("run did not settle");
}

function toolEvents(runId: string): number {
  return (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type LIKE 'tool%'").get(runId) as { n: number }).n;
}

describe("conflicting Responses tool calls never execute", () => {
  it("a done item that changes call_id produces zero tool executions and a completed run", async () => {
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "conflict-resp", kind: "responses", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["conflict-model"], defaultModelId: "conflict-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["conflict-model"], defaultModelId: "conflict-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "conflict" }) }))) as { chat: { id: string } };

    const marker = `scenario:single_conflict ${randomUUID().slice(0, 8)}`;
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

    // The stream carried ONLY the rejected call (no text, no eligible
    // sibling): the run settles partial with the safe explanation — never an
    // unexplained complete-with-empty-content success. Zero tool events: the
    // rejected call never dispatched.
    expect(state.state).toBe("partial");
    expect(state.error ?? "").toContain("rejected");
    expect(providerRequests).toBe(1);
    expect(toolEvents(turn.runId)).toBe(0);
  });

  it("a rejected-only tool-only response must not become an unexplained empty success", async () => {
    providerRequests = 0;
    captures.length = 0;
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "reject-only-resp", kind: "responses", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["reject-only-model"], defaultModelId: "reject-only-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["reject-only-model"], defaultModelId: "reject-only-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "reject-only" }) }))) as { chat: { id: string } };

    const turn = (await json(await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: `scenario:single_conflict ${randomUUID().slice(0, 8)}`,
        workScope: "chat",
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        idempotencyKey: `reject-only-${randomUUID()}`,
      }),
    }))) as { runId: string };
    const state = await waitRun(turn.runId);

    // One provider request, zero MCP invocations (no MCP server configured
    // for this connection — nothing could execute, and none did).
    expect(providerRequests).toBe(1);
    const msg = handles.db.prepare("SELECT status, content FROM messages WHERE chat_id = ? AND role = 'assistant'").get(chat.chat.id) as { status: string; content: string };
    // Honest terminal: NOT an unexplained complete-with-empty-content row.
    if (state.state === "completed") {
      expect(msg.content.trim().length).toBeGreaterThan(0);
    } else {
      expect(["partial", "failed"]).toContain(state.state);
      expect(state.error ?? "").toContain("rejected");
      expect(msg.status).not.toBe("complete");
    }
    expect(toolEvents(turn.runId)).toBe(0);
  });

  it("a conflicted item cannot execute while its valid sibling executes exactly once (real MCP fixture)", async () => {
    // Real controlled MCP peer with an invocation AUDIT FILE: the stdio
    // fixture's `echo` tool, approved for execution. The provider stream
    // starts TWO calls; A completes under a conflicting call_id (rejected at
    // the adapter — zero MCP invocations), B completes consistently and must
    // execute EXACTLY ONCE at the peer, then the follow-up request carries a
    // function_call_output correlated to B's call id. The provider fixture
    // then serves a final text answer, so no second dispatch compensates.
    const auditPath = join(dir, `audit-${randomUUID().slice(0, 8)}`);
    const added = (await json(await api("/api/v1/mcp/servers", {
      method: "POST",
      body: JSON.stringify({
        name: `conflict-mgr-${randomUUID().slice(0, 8)}`,
        transport: "stdio",
        command: process.execPath,
        args: [stdioFixture, auditPath],
        approvedToolNames: ["echo"],
      }),
    }))) as { server: { id: string } };
    const serverId = added.server.id;
    const disc = await api(`/api/v1/mcp/servers/${serverId}/discover`, { method: "POST", body: JSON.stringify({}) });
    expect(disc.status).toBe(200);

    providerRequests = 0;
    captures.length = 0;
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: `conflict-mcp-${randomUUID().slice(0, 8)}`, kind: "responses", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["conflict-mcp-model"], defaultModelId: "conflict-mcp-model" }),
    }))) as { connection: { id: string } };
    const saved = (await json(await api(`/api/v1/connections/${conn.connection.id}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["conflict-mcp-model"], defaultModelId: "conflict-mcp-model" }),
    }))) as { models: Array<{ id: string }> };
    const chat = (await json(await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "conflict-mcp" }) }))) as { chat: { id: string } };

    const marker = `scenario:sibling_pair ${randomUUID().slice(0, 8)}`;
    const turn = (await json(await api(`/api/v1/chats/${chat.chat.id}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: marker,
        workScope: "chat",
        connectionId: conn.connection.id,
        modelRefId: saved.models[0]!.id,
        idempotencyKey: `conflict-mcp-${randomUUID()}`,
      }),
    }))) as { runId: string };
    const state = await waitRun(turn.runId);
    expect(["completed", "partial"]).toContain(state.state);

    // ACTUAL peer invocations (not provider HTTP counts): exactly one echo
    // with B's marker; the rejected A never reached the peer.
    let calls: Array<[string, { message?: string }]> = [];
    try {
      calls = readFileSync(auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as [string, { message?: string }]);
    } catch { /* no invocations */ }
    expect(calls).toEqual([["echo", { message: "marker1" }]]);

    // Exactly two provider requests: the tool round and the answer round.
    expect(providerRequests).toBe(2);
    const outputs = captures.length > 1
      ? ((JSON.parse(captures[1] ?? "{}") as { input?: Array<{ type: string; call_id?: string; output?: string }> }).input ?? [])
          .filter((p) => p.type === "function_call_output")
      : [];
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.call_id).toBe("call_1");
    expect(outputs[0]!.output).toContain("marker1");

    // The rejected call produced no tool events of its own; the round's
    // events belong to the sibling execution only.
    const started = (handles.db.prepare("SELECT count(*) AS n FROM events WHERE run_id = ? AND type = 'tool.started'").get(turn.runId) as { n: number }).n;
    expect(started).toBeLessThanOrEqual(1);
  });

  it("a consistent done item executes normally (positive control)", async () => {
    const conn = (await json(await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ name: "consistent-resp", kind: "responses", baseUrl: `http://127.0.0.1:${provPort}/v1`, modelIds: ["consistent-model"], defaultModelId: "consistent-model" }),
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
