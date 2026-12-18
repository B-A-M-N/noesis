import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";

/**
 * §2.1 Model catalog ID preservation & atomic capability/reasoning_json persistence
 * §2.2 Parent + child independent capability/effort resolution, owner cap ceiling, explicit refusal (no parent fallback)
 * §2.3 Canonical idempotency replay (including resolution) before stale-head check
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let tmpDir = "";

// Provider A (Chat Completions) & Provider B (Responses)
let providerA: HttpServer | null = null;
let portA = 0;
const bodiesA: Array<Record<string, unknown>> = [];
let scriptA: ((idx: number, body: Record<string, unknown>) => { text?: string; toolCalls?: Array<{ id: string; name: string; args: unknown }> }) | null = null;
let idxA = 0;

let providerB: HttpServer | null = null;
let portB = 0;
const bodiesB: Array<Record<string, unknown>> = [];
let scriptB: ((idx: number, body: Record<string, unknown>) => { text?: string }) | null = null;
let idxB = 0;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-s2-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "section2-catalog-master-key-32bytes");

  providerA = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", () => {
      if (q.url?.endsWith("/models")) {
        s.writeHead(200, { "content-type": "application/json" });
        s.end(JSON.stringify({ data: [{ id: "parent:alpha" }, { id: "org/model:free" }] }));
        return;
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      bodiesA.push(parsed);
      const scripted = scriptA?.(idxA++, parsed);
      s.writeHead(200, { "content-type": "text/event-stream" });
      if (scripted?.toolCalls) {
        scripted.toolCalls.forEach((tc, i) => {
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] }, finish_reason: null }] })}\n\n`);
          s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: JSON.stringify(tc.args) } }] }, finish_reason: null }] })}\n\n`);
        });
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      } else {
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: scripted?.text ?? "A_OK" }, finish_reason: null }] })}\n\n`);
        s.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      }
      s.write("data: [DONE]\n\n");
      s.end();
    });
  });
  await new Promise<void>((r) => providerA!.listen(0, "127.0.0.1", () => r()));
  portA = (providerA.address() as { port: number }).port;

  providerB = createServer((q, s) => {
    let raw = "";
    q.on("data", (c: Buffer) => { raw += c.toString(); });
    q.on("end", () => {
      if (q.url?.endsWith("/models")) {
        s.writeHead(200, { "content-type": "application/json" });
        s.end(JSON.stringify({ data: [{ id: "child:beta" }] }));
        return;
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      bodiesB.push(parsed);
      const scripted = scriptB?.(idxB++, parsed);
      s.writeHead(200, { "content-type": "text/event-stream" });
      const text = scripted?.text ?? "B_CHILD_FINDING";
      s.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`);
      s.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 15, output_tokens: 8 } } })}\n\n`);
      s.end();
    });
  });
  await new Promise<void>((r) => providerB!.listen(0, "127.0.0.1", () => r()));
  portB = (providerB.address() as { port: number }).port;

  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const addr = handles.app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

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
  providerA?.close();
  providerA?.closeAllConnections?.();
  providerB?.close();
  providerB?.closeAllConnections?.();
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
    await new Promise((r) => setTimeout(r, 80));
    const run = ((await (await api(`/api/v1/runs/${runId}`)).json()) as { run: Record<string, unknown> }).run;
    if (!["queued", "running"].includes(String(run["state"]))) return run;
  }
  throw new Error(`run ${runId} timed out`);
}

describe("§2.1 catalog ID preservation, §2.2 parent/child settings, §2.3 canonical replay", () => {
  it("§2.1: catalog refresh preserves opaque models.id, writes reasoning_json atomically, rejects invalid writes without corrupting state", async () => {
    const connRes = await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "Provider A",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${portA}`,
        modelIds: ["parent:alpha", "org/model:free"],
        defaultModelId: "parent:alpha",
      }),
    });
    expect(connRes.status).toBe(201);
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;

    // Save capabilities including reasoning_json
    const save1 = await api(`/api/v1/connections/${connId}/models`, {
      method: "POST",
      body: JSON.stringify({
        modelIds: ["parent:alpha", "org/model:free"],
        defaultModelId: "parent:alpha",
        capabilities: [
          {
            modelId: "parent:alpha",
            contextTokens: 32_000,
            maxOutputTokens: 4096,
            reasoning: { kind: "enum", levels: ["low", "medium", "high"] },
            tools: true,
          },
          {
            modelId: "org/model:free",
            reasoning: { kind: "none" },
          },
        ],
      }),
    });
    expect(save1.status).toBe(200);
    const body1 = (await save1.json()) as { models: Array<{ id: string; model_id: string; reasoning_json: string | null }> };
    const alphaId1 = body1.models.find((m) => m.model_id === "parent:alpha")!.id;
    const freeId1 = body1.models.find((m) => m.model_id === "org/model:free")!.id;
    expect(body1.models.find((m) => m.model_id === "parent:alpha")!.reasoning_json).toContain('"enum"');

    // Reorder & add a new model (omit defaultModelId -> preserves existing valid default)
    const save2 = await api(`/api/v1/connections/${connId}/models`, {
      method: "POST",
      body: JSON.stringify({
        modelIds: ["org/model:free", "parent:alpha", "new:model"],
      }),
    });
    expect(save2.status).toBe(200);
    const body2 = (await save2.json()) as { defaultModelId: string; models: Array<{ id: string; model_id: string; reasoning_json: string | null }> };
    expect(body2.defaultModelId).toBe("parent:alpha");
    expect(body2.models.find((m) => m.model_id === "parent:alpha")!.id).toBe(alphaId1);
    expect(body2.models.find((m) => m.model_id === "org/model:free")!.id).toBe(freeId1);
    // Surviving capabilities preserved
    expect(body2.models.find((m) => m.model_id === "parent:alpha")!.reasoning_json).toContain('"enum"');

    // Failed write (capability outside submitted catalog) leaves previous catalog intact
    const badSave = await api(`/api/v1/connections/${connId}/models`, {
      method: "POST",
      body: JSON.stringify({
        modelIds: ["parent:alpha"],
        capabilities: [{ modelId: "nonexistent", contextTokens: 1000 }],
      }),
    });
    expect(badSave.status).toBe(400);
    const afterBad = (await (await api("/api/v1/models")).json()) as { models: Array<{ id: string; model_id: string; connection_id: string }> };
    expect(afterBad.models.filter((m) => m.connection_id === connId).length).toBe(3);

    // Unsupported explicit effort on declared `{ kind: "none" }` model is rejected 422 before mutation
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Effort check" }) });
    const chatId = ((await chatRes.json()) as { chat: { id: string } }).chat.id;
    const rej = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Think hard",
        modelRefId: freeId1,
        effort: "high",
        idempotencyKey: `s2-incompat-${Date.now()}`,
      }),
    });
    expect(rej.status).toBe(422);
  });

  it("§2.2: parent High (Chat Completions) + child Low (Responses) with owner cap=1, refresh resilience, and explicit refusal on revocation/removal", async () => {
    const connA = ((await (await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "Parent A",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${portA}`,
        modelIds: ["parent:alpha"],
        defaultModelId: "parent:alpha",
      }),
    })).json()) as { connection: { id: string } }).connection.id;

    const connB = ((await (await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "Child B",
        kind: "responses",
        baseUrl: `http://127.0.0.1:${portB}`,
        modelIds: ["child:beta"],
        defaultModelId: "child:beta",
      }),
    })).json()) as { connection: { id: string } }).connection.id;

    const savedA = (await (await api(`/api/v1/connections/${connA}/models`, {
      method: "POST",
      body: JSON.stringify({
        modelIds: ["parent:alpha"],
        defaultModelId: "parent:alpha",
        capabilities: [{ modelId: "parent:alpha", reasoning: { kind: "enum", levels: ["low", "medium", "high"] } }],
      }),
    })).json()) as { models: Array<{ id: string }> };
    const parentModelRefId = savedA.models[0]!.id;

    const savedB = (await (await api(`/api/v1/connections/${connB}/models`, {
      method: "POST",
      body: JSON.stringify({
        modelIds: ["child:beta"],
        defaultModelId: "child:beta",
        capabilities: [{ modelId: "child:beta", reasoning: { kind: "enum", levels: ["low", "medium", "high"] } }],
      }),
    })).json()) as { models: Array<{ id: string }> };
    const childModelRefId = savedB.models[0]!.id;

    // Save owner Subagents policy: child = B, effort = low, maxChildren = 1, crossProviderConsent = true
    const setRes = await api("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        subagents: {
          enabledByDefault: false,
          modelRefId: childModelRefId,
          effort: "low",
          maxChildren: 1,
          allowedReadTools: [],
          crossProviderConsent: true,
        },
      }),
    });
    expect(setRes.status).toBe(200);

    // Refresh B's catalog — opaque ID must stay identical!
    const refreshB = (await (await api(`/api/v1/connections/${connB}/models`, {
      method: "POST",
      body: JSON.stringify({ modelIds: ["child:beta"] }),
    })).json()) as { models: Array<{ id: string }> };
    expect(refreshB.models[0]!.id).toBe(childModelRefId);

    // Parent A requests TWO children even though owner cap is 1 (and turn tries maxChildren: 2 -> clamped to 1!)
    bodiesA.length = 0; idxA = 0;
    bodiesB.length = 0; idxB = 0;
    scriptA = (i) => {
      if (i === 0) {
        return {
          toolCalls: [
            { id: "c1", name: "noesis_spawn_investigation", args: { task: "First task" } },
            { id: "c2", name: "noesis_spawn_investigation", args: { task: "Second task" } },
          ],
        };
      }
      return { text: "FINAL_SYNTHESIS_FROM_A" };
    };
    scriptB = () => ({ text: "CHILD_B_LOW_FINDING" });

    const chatId = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "A+B" }) })).json()) as { chat: { id: string } }).chat.id;
    const tRes = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Investigate with child B",
        modelRefId: parentModelRefId,
        effort: "high",
        subagents: { enabled: true, maxChildren: 2 },
        budget: { maxModelCalls: 4, maxToolReads: 0, maxWallClockMs: 60_000 },
        idempotencyKey: `s2-ab-${Date.now()}`,
      }),
    });
    expect(tRes.status).toBe(202);
    const { runId } = (await tRes.json()) as { runId: string };
    const run = await waitRun(runId);
    expect(run["state"]).toBe("completed");

    // Verify exact protocol wires:
    // Parent A (Chat Completions): reasoning_effort === "high"
    expect(bodiesA.length).toBe(2);
    expect(bodiesA[0]!["reasoning_effort"]).toBe("high");
    // Child B (Responses): exactly ONE invocation, nested reasoning.effort === "low"
    expect(bodiesB.length).toBe(1);
    expect((bodiesB[0]!["reasoning"] as { effort?: string } | undefined)?.effort).toBe("low");

    // Now revoke crossProviderConsent -> child spawn must REFUSE with ZERO call to B AND ZERO substitute call to A!
    await api("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        subagents: {
          enabledByDefault: false,
          modelRefId: childModelRefId,
          effort: "low",
          maxChildren: 1,
          allowedReadTools: [],
          crossProviderConsent: false,
        },
      }),
    });
    bodiesA.length = 0; idxA = 0;
    bodiesB.length = 0; idxB = 0;
    scriptA = (i) =>
      i === 0
        ? { toolCalls: [{ id: "c_rev", name: "noesis_spawn_investigation", args: { task: "Should refuse" } }] }
        : { text: "A_HANDLED_REFUSAL" };

    const t2 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: "Try after consent revoked",
        modelRefId: parentModelRefId,
        subagents: { enabled: true, crossProviderConsent: true }, // body flag CANNOT expand durable owner consent!
        budget: { maxModelCalls: 3, maxToolReads: 0, maxWallClockMs: 60_000 },
        idempotencyKey: `s2-revoked-${Date.now()}`,
      }),
    });
    const { runId: runId2 } = (await t2.json()) as { runId: string };
    await waitRun(runId2);
    expect(bodiesB.length).toBe(0);
    // Parent A got the initial round + synthesis round only (no child dispatched to A!).
    expect(bodiesA.length).toBe(2);
    expect(JSON.stringify(bodiesA[1])).toContain("consent");
  });

  it("§2.3: canonical replay returns identical IDs and resolution even after head advanced, and rejects changed payload", async () => {
    const connA = ((await (await api("/api/v1/connections", {
      method: "POST",
      body: JSON.stringify({
        name: "Replay Conn",
        kind: "chat_completions",
        baseUrl: `http://127.0.0.1:${portA}`,
        modelIds: ["parent:alpha"],
        defaultModelId: "parent:alpha",
      }),
    })).json()) as { connection: { id: string } }).connection.id;
    const chatId = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "Replay" }) })).json()) as { chat: { id: string } }).chat.id;

    bodiesA.length = 0; idxA = 0;
    scriptA = () => ({ text: "REPLAY_ONCE_REPLY" });

    const key = `s2-replay-${Date.now()}`;
    const payload = {
      text: "Idempotent turn",
      expectedHeadMessageId: null,
      connectionId: connA,
      modelId: "parent:alpha",
      idempotencyKey: key,
    };

    const r1 = await api(`/api/v1/chats/${chatId}/turns`, { method: "POST", body: JSON.stringify(payload) });
    expect(r1.status).toBe(202);
    const b1 = (await r1.json()) as Record<string, unknown>;
    expect(b1["resolution"]).toBeTruthy();

    // Retry with identical payload & OLD expectedHeadMessageId: null (head already advanced!)
    const r2 = await api(`/api/v1/chats/${chatId}/turns`, { method: "POST", body: JSON.stringify(payload) });
    expect(r2.status).toBe(202);
    const b2 = (await r2.json()) as Record<string, unknown>;
    expect(b2["runId"]).toBe(b1["runId"]);
    expect(b2["userMessageId"]).toBe(b1["userMessageId"]);
    expect(b2["messageId"]).toBe(b1["messageId"]);
    expect(b2["resolution"]).toEqual(b1["resolution"]);

    await waitRun(String(b1["runId"]));
    expect(bodiesA.length).toBe(1);

    // Same key with changed text -> 409 conflict
    const r3 = await api(`/api/v1/chats/${chatId}/turns`, {
      method: "POST",
      body: JSON.stringify({ ...payload, text: "Different text" }),
    });
    expect(r3.status).toBe(409);
  });
});
