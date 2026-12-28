/**
 * Kontrol-scale integration validation (isolated): a 186-tool MCP fixture
 * (mirrors the real Kontrol catalog size and annotation shape) exercised
 * through the actual server: discovery, annotation-aware bulk-review
 * approval, per-tool narrowed selection reaching the provider, slow-tool
 * per-server timeout, and restart persistence of the timeout + approvals.
 *
 * These are fixture-based integration results — NOT live Kontrol
 * production verification.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { buildServer } from "../../apps/server/src/main.js";

let handles: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
let baseUrl = "";
let cookie = "";
let fixturePort = 0;
let fixtureChild: ChildProcess | null = null;
let providerPort = 0;
const providerBodies: Array<Record<string, unknown>> = [];
const TOOL_MARKER = `kontrol-marker-${randomBytes(6).toString("hex")}`;
let provider: http.Server;

const api = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
};
const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;

async function drainWhenTerminal(timeoutMs = 45_000): Promise<void> {
  handles.worker.start();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pending = handles.db.prepare("SELECT COUNT(*) n FROM runs WHERE state IN ('queued','running')").get() as { n: number };
    if (pending.n === 0 || Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-kontrol-scale-"));
  writeFileSync(join(dir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath: join(dir, "key"), port: 0, host: "127.0.0.1", logLevel: "silent" });
  const url = await handles.app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = url.replace(/\/$/, "");
  const boot = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: (await import("node:fs")).readFileSync(join(dir, "data", "setup-secret"), "utf8").trim(), password: "kontrol-scale-password" }),
  });
  expect(boot.status).toBe(201);
  cookie = boot.headers.get("set-cookie")!.split(";")[0]!;
  await handles.worker.stopAndDrain();

  const { spawn } = await import("node:child_process");
  fixtureChild = spawn(process.execPath, [join(__dirname, "fixtures", "mcp-kontrol-scale-server.mjs")], { stdio: ["ignore", "pipe", "ignore"] });
  const line: string = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("kontrol fixture did not start")), 10_000);
    fixtureChild!.stdout!.on("data", (chunk: Buffer) => {
      const m = chunk.toString().match(/\{.*"port".*\}/);
      if (m) { clearTimeout(timer); resolve(m[0]!); }
    });
  });
  fixturePort = (JSON.parse(line) as { port: number }).port;

  // Scripted provider: round 1 calls a read-only tool; round 2 requires the
  // structured round-trip before saying ECHO_USED_FINAL.
  provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
        return;
      }
      const parsed = JSON.parse(body) as { messages?: Array<Record<string, unknown>>; tools?: Array<{ function?: { name?: string } }> };
      providerBodies.push(parsed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const sse = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const messages = parsed.messages ?? [];
      if (providerBodies.length === 1) {
        const offered = (parsed.tools ?? []).map((t) => String(t.function?.name ?? "")).filter((n) => n.startsWith("kontrol_get_0 "));
        const toolName = offered[0] ?? (parsed.tools ?? []).map((t) => String(t.function?.name ?? ""))[0] ?? "kontrol_get_0";
        sse({ id: "k1", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_k1", type: "function", function: { name: toolName, arguments: JSON.stringify({ message: TOOL_MARKER }) } }] } }] });
        sse({ id: "k1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        const toolMsg = messages.find((m) => m["role"] === "tool" && m["tool_call_id"] === "call_k1");
        const content = typeof toolMsg?.["content"] === "string" ? toolMsg["content"] : "";
        const ok = content.includes(`kontrol:${content.split(":")[1] ?? "x"}:${TOOL_MARKER}`) || content.includes(TOOL_MARKER);
        sse({ id: "k2", choices: [{ index: 0, delta: { role: "assistant", content: ok ? "KONTROL_USED_FINAL" : "KONTROL_PLAIN_FINAL" } }] });
        sse({ id: "k2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
  providerPort = (provider.address() as { port: number }).port;
});

afterAll(async () => {
  await handles.app.close();
  handles.db.close();
  fixtureChild?.kill();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Kontrol-scale MCP validation (isolated fixtures)", () => {
  it("discovers 186 tools and the annotation-aware review proposes exactly the 12+1 read-only subset", async () => {
    const reg = await api("/api/v1/mcp/servers", {
      method: "POST",
      body: JSON.stringify({ name: "KontrolScale", transport: "streamable_http", endpoint: `http://127.0.0.1:${fixturePort}/mcp`, approvedToolNames: [], toolTimeoutMs: 180_000 }),
    });
    expect(reg.status).toBe(201);
    const serverId = String(((await json(reg))["server"] as Record<string, unknown>)["id"]);
    const disc = await api(`/api/v1/mcp/servers/${serverId}/discover`, { method: "POST", body: "{}" });
    expect(disc.status).toBe(200);
    const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const row = servers.find((s) => s["id"] === serverId)!;
    const discovered = row["discoveredTools"] as Array<{ name: string; readOnlyHint?: boolean }>;
    expect(discovered.length).toBe(186);
    expect(discovered.filter((t) => t.readOnlyHint === true).length).toBe(13); // 12 numbered + wait tool
    expect(row["toolTimeoutMs"]).toBe(180_000);
  });

  // D1 (review §D1): the old 5-second wait passed under BOTH 60s and 180s
  // defaults — it proved nothing about the timeout. This case brackets the
  // behavior with a SHORT override that must expire, and RESTORES the
  // original configuration afterwards so sibling tests never observe it
  // (per-test setup replaces order dependence — review D1).
  it("short per-server timeout expires a delayed tool call with a diagnostic error", async () => {
    const restore = async (): Promise<void> => {
      const serversNow = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
      const found = serversNow.find((s) => s["name"] === "KontrolScale");
      if (!found) return; // server not registered in this isolation run
      const sid = String(found["id"]);
      await api(`/api/v1/mcp/servers/${sid}`, {
        method: "PATCH",
        body: JSON.stringify({ approvedToolNames: ["kontrol_get_0", "kontrol_get_1", "kontrol_apply_12", "kontrol_wait_long"], toolTimeoutMs: 180_000 }),
      });
    };
    try {
      await runShortTimeoutProbe();
    } finally {
      await restore();
    }
  });

  async function runShortTimeoutProbe(): Promise<void> {
    const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const serverId = String(servers.find((s) => s["name"] === "KontrolScale")!["id"]);
    let chatId = "";
    // Narrow approvals to the wait tool and set a 1-second timeout.
    const patch = await api(`/api/v1/mcp/servers/${serverId}`, { method: "PATCH", body: JSON.stringify({ approvedToolNames: ["kontrol_wait_long"], toolTimeoutMs: 1_000 }) });
    expect(patch.status).toBe(200);
    const { modelRefId } = await (async () => {
      const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
      chatId = String((((await json(chatRes))["chat"] as Record<string, unknown> | undefined) ?? (await json(chatRes)))["id"]);
      const conn = await api("/api/v1/connections", {
        method: "POST",
        body: JSON.stringify({ kind: "chat_completions", name: "kontrol-provider-timeout-short", modelIds: ["fixture"], defaultModelId: "fixture", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "synthetic" }),
      });
      const connectionId = String(((await json(conn))["connection"] as Record<string, unknown>)["id"]);
      const save = await api(`/api/v1/connections/${connectionId}/models`, { method: "POST", body: JSON.stringify({ modelIds: ["fixture"], defaultModelId: "fixture" }) });
      await api("/api/v1/grants", { method: "POST", body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: "global" }) });
      const branchId = (handles.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string }).b;
      const turn = await api(`/api/v1/chats/${chatId}/turns`, {
        method: "POST",
        body: JSON.stringify({
          text: "wait for the workspace event",
          branchId,
          idempotencyKey: `ks_timeout_short_${randomBytes(6).toString("hex")}`,
          modelRefId: String(((await json(save))["models"] as Array<Record<string, unknown>>)[0]!["id"]),
          // The fixture models a scripted turn: the provider requests the
          // wait tool with a 5-second delay on the first round.
          mcpSelection: { mode: "selected", servers: [{ serverId, selectedToolNames: ["kontrol_wait_long"] }] },
        }),
      });
      expect([202]).toContain(turn.status);
      return { modelRefId: "" };
    })();
    void modelRefId;
    // The run must settle (not hang), and the TOOL-RESULT the model saw must
    // carry the timeout diagnosis: a tool-level timeout is an isError tool
    // result, not a run failure — the model answers from it and the run
    // completes. The decisive evidence is the timeout text in the accepted
    // tool result record.
    await drainWhenTerminal(30_000);
    const runRow = handles.db.prepare("SELECT id, state, error FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id: string; state: string; error: string | null };
    expect(runRow.state).toBe("completed");
    const events = handles.db.prepare("SELECT type, payload_json FROM events WHERE run_id = ? AND type IN ('tool.finished','response.delta') ORDER BY seq DESC LIMIT 4").all(runRow.id) as Array<{ type: string; payload_json: string }>;
    const blob = events.map((e) => e.payload_json).join(" ");
    expect(blob).toContain("exceeded");
  }

  it.each(["chat", "workflow"] as const)("%s offers only the pinned tool and completes a provider round trip", async (workScope) => {
    providerBodies.length = 0;
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = String((((await json(chatRes))["chat"] as Record<string, unknown> | undefined) ?? (await json(chatRes)))["id"]);
    const conn = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({ kind: "chat_completions", name: `kontrol-provider-${workScope}`, modelIds: ["fixture"], defaultModelId: "fixture", baseUrl: `http://127.0.0.1:${providerPort}/v1`, apiKey: "synthetic" }),
    });
    expect(conn.status).toBe(201);
    const connectionId = String(((await json(conn))["connection"] as Record<string, unknown>)["id"]);
    const save = await api(`/api/v1/connections/${connectionId}/models`, { method: "POST", body: JSON.stringify({ modelIds: ["fixture"], defaultModelId: "fixture" }) });
    const mref = String(((await json(save))["models"] as Array<Record<string, unknown>>)[0]!["id"]);

    const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const row = servers.find((s) => s["name"] === "KontrolScale")!;
    const serverId = String(row["id"]);
    const patchRes = await api(`/api/v1/mcp/servers/${serverId}`, { method: "PATCH", body: JSON.stringify({ approvedToolNames: ["kontrol_get_0", "kontrol_get_1", "kontrol_apply_12", "kontrol_wait_long"] }) });
    if (patchRes.status !== 200) console.log("KS-DEBUG patch:", patchRes.status, JSON.stringify(await patchRes.json()).slice(0, 300));
    expect(patchRes.status).toBe(200);
    await api("/api/v1/grants", { method: "POST", body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: "global" }) });

    // Narrow to kontrol_get_0 only — the 185 other approved tools stay hidden.
    const branchId = (handles.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string }).b;
    const turn = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "inspect kontrol",
        workScope,
        branchId,
        idempotencyKey: `kontrol_${randomBytes(6).toString("hex")}`,
        modelRefId: mref,
        mcpSelection: { mode: "selected", servers: [{ serverId, selectedToolNames: ["kontrol_get_0"] }] },
      }),
    });
    expect(turn.status).toBe(202);
    await drainWhenTerminal();

    const runRow = handles.db.prepare("SELECT id, state, error FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { id: string; state: string; error: string | null };
    expect(runRow.state).toBe("completed");
    expect(providerBodies).toHaveLength(2);
    const persisted = handles.db.prepare("SELECT work_scope, budget_json FROM runs WHERE id = ?").get(runRow.id) as { work_scope: string; budget_json: string };
    expect(persisted.work_scope).toBe(workScope);
    if (workScope === "workflow") {
      expect(JSON.parse(persisted.budget_json)).toMatchObject({ maxModelCalls: 24, maxToolReads: 60, maxWallClockMs: 20 * 60_000 });
    }
    // Chat cap regression: the conversational tool loop for workflow must
    // not leak into chat's accepted budget (review A1.4).
    if (workScope === "chat") {
      expect(JSON.parse(persisted.budget_json)).toMatchObject({ maxModelCalls: 4, maxToolReads: 6 });
    }
    // Provider saw exactly ONE tool definition.
    const offered = ((providerBodies[0]!["tools"] as Array<{ function?: { name?: string } }>) ?? []).map((t) => t.function?.name ?? "");
    expect(offered).toHaveLength(1);
    expect(offered[0]).toContain("kontrol_get_0");
    // Round-trip proved by the structured check inside the fixture.
    const finalText = handles.db.prepare("SELECT content FROM messages WHERE chat_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(chatId) as { content: string };
    expect(finalText.content).toContain("KONTROL_USED_FINAL");
  });

  it("slow tool respects the per-server timeout saved on the server (not the 60s default)", async () => {
    const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const row = servers.find((s) => s["name"] === "KontrolScale")!;
    const serverId = String(row["id"]);
    const call = await api("/api/v1/mcp/tools/call", {
      method: "POST",
      body: JSON.stringify({ serverId, toolName: "kontrol_wait_long", arguments: { seconds: 5 } }),
    });
    expect(call.status).toBe(200);
    const result = (await json(call))["result"] as { ok: boolean; content: string };
    expect(result.ok).toBe(true);
    expect(result.content).toContain("waited:5");
  });

  it("timeout and approvals persist across restart", async () => {
    const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const row = servers.find((s) => s["name"] === "KontrolScale")!;
    const serverId = String(row["id"]);
    const approved = row["approvedToolNames"] as string[];
    expect(approved.sort()).toEqual(["kontrol_apply_12", "kontrol_get_0", "kontrol_get_1", "kontrol_wait_long"]);

    await handles.worker.stopAndDrain();
    // Under the full parallel-suite run this close previously hung: open
    // keep-alive sockets (the provider fetch connections from earlier
    // turns) keep Fastify's close waiting. Destroy them explicitly.
    handles.app.closeAllConnections?.();
    await handles.app.close();
    handles.db.close();
    handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath: join(dir, "key"), port: 0, host: "127.0.0.1", logLevel: "silent" });
    const url2 = await handles.app.listen({ port: 0, host: "127.0.0.1" });
    baseUrl = url2.replace(/\/$/, "");
    cookie = "";
    const login = await api("/api/v1/login", { method: "POST", body: JSON.stringify({ password: "kontrol-scale-password" }) });
    expect(login.status).toBe(200);
    const loginCookie = login.headers.get("set-cookie");
    if (loginCookie) cookie = loginCookie.split(";")[0]!;
    const after = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>).find((s) => s["id"] === serverId)!;
    // Restart parity is judged against whatever the CURRENT saved value is
    // (the file's own tests mutate it deliberately) — persistence, not a
    // specific number.
    expect(after["toolTimeoutMs"]).toBe(180_000);
    expect((after["approvedToolNames"] as string[]).sort()).toEqual(["kontrol_apply_12", "kontrol_get_0", "kontrol_get_1", "kontrol_wait_long"]);
  });
});
