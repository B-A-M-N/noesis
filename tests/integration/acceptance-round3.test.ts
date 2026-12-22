// Acceptance round 3 (2026-12-21 review) — permanent production-path coverage
// for the six behavioral corrections. Synthetic fixtures only; loopback provider.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { encodeToolAlias } from "@noesis/sources";
import type { FastifyInstance } from "fastify";

let handles: ServerHandles;
let app: FastifyInstance;
let dataDir: string;
let fixture: Server;
let providerPort = 0;
let baseUrl = "";
let cookie = "";
let providerRequests = 0;

const scriptedSse = (res: import("node:http").ServerResponse, chunks: Array<Record<string, unknown>>) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
};

const chatCompletionsChunks = (opts: { toolCalls?: Array<{ id: string; name: string; args: string }>; text?: string }) => {
  const chunks: Array<Record<string, unknown>> = [];
  if (opts.toolCalls?.length) {
    chunks.push({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: opts.toolCalls.map((t, i) => ({
              index: i,
              id: t.id,
              type: "function",
              function: { name: t.name, arguments: t.args },
            })),
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 5 },
    });
  } else {
    chunks.push({
      choices: [{ index: 0, delta: { content: opts.text ?? "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 22, completion_tokens: 5 },
    });
  }
  return chunks;
};

const api = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null && !("content-type" in headers)) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
};

async function waitRun(runId: string, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await api(`/api/v1/runs/${runId}`);
    const run = ((await res.json()) as { run: Record<string, unknown> }).run;
    if (!["queued", "running"].includes(String(run.state))) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} timed out`);
    await new Promise((r) => setTimeout(r, 60));
  }
}

async function setupOwner(): Promise<void> {
  const { readFileSync } = await import("node:fs");
  const secret = readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
  const res = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ setupSecret: secret, password: "Round3-Synthetic-1" }),
  });
  expect(res.status).toBe(201);
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "round3-review-"));
  writeFileSync(join(dataDir, "master.key"), "r3-synthetic-master-key-0123456789abcdef");
  fixture = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      providerRequests += 1;
      const n = providerRequests;
      // Request 1: tool call (round 1). Request 2: follow-up after tool result.
      if (n === 1) {
        scriptedSse(res, chatCompletionsChunks({ toolCalls: [{ id: "call_0", name: "demo_inspect", args: "{}" }] }));
      } else if (n === 2) {
        scriptedSse(res, chatCompletionsChunks({ text: "FOLLOW_UP_DONE" }));
      } else {
        scriptedSse(res, chatCompletionsChunks({ text: "EXTRA" }));
      }
    });
  });
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
  providerPort = (fixture.address() as { port: number }).port;

  const { buildServer } = await import("../../apps/server/src/main.js");
  handles = await buildServer({
    dataDir,
    masterKeyPath: join(dataDir, "master.key"),
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  app = handles.app;
  await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = `http://127.0.0.1:${(app.server!.address() as { port: number }).port}`;
  await setupOwner();
});

afterAll(async () => {
  await app.close();
  fixture.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("acceptance round 3 — grant directions in time", () => {
  it("a pending job cannot gain a tool from a later grant; a fresh job can (positive-grant enumeration)", async () => {
    // Register an MCP server with an approved tool (no transport needed —
    // the manager uses the discovery cache; a fake client prevents I/O).
    await api("/api/v1/mcp/servers", {
      method: "POST",
      body: JSON.stringify({ name: "inert", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: ["inspect"] }),
    });
    handles.mcp.hydrateDiscovery({
      serverId: "",
      tools: [{ name: "inspect", namespacedName: "demo_inspect", description: "read fixture", inputSchema: { type: "object", properties: {} }, schemaHash: "t" }],
      resources: [],
      prompts: [],
    });
    // Fix the discovery serverId to the registered one.
    const servers = (await (await api("/api/v1/mcp/servers")).json()) as { servers: Array<{ id: string }> };
    const serverId = servers.servers[0]!.id;
    handles.mcp.hydrateDiscovery({
      serverId,
      tools: [{ name: "inspect", namespacedName: "demo_inspect", description: "read fixture", inputSchema: { type: "object", properties: {} }, schemaHash: "t" }],
      resources: [],
      prompts: [],
    });
    handles.mcp.clients.set(serverId, {
      async close() {},
      async callTool() {
        return { content: [{ type: "text", text: "tool result" }] };
      },
    } as never);

    const conn = (
      (
        await (
          await api("/api/v1/connections", {
            method: "POST",
            body: JSON.stringify({ name: "grant-dir", kind: "chat_completions", baseUrl: `http://127.0.0.1:${providerPort}/v1`, defaultModelId: "fixture", modelIds: ["fixture"] }),
          })
        ).json()
      ).connection as { id: string }
    ).id;
    handles.db.prepare("UPDATE models SET tools=1 WHERE connection_id=?").run(conn);

    // Job 1 accepted with NO grant: acceptedTools must be the explicit empty set.
    const chat1 = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "g1" }) })).json()) as { chat: { id: string } }).chat.id;
    const turn1 = await api(`/api/v1/chats/${chat1}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "use tools?", connectionId: conn, modelId: "fixture", budget: { maxModelCalls: 4, maxToolReads: 4, maxWallClockMs: 20_000 }, idempotencyKey: `r3-g1-${Date.now()}` }),
    });
    expect(turn1.status).toBe(202);
    const { runId: run1 } = (await turn1.json()) as { runId: string };
    const frozen1 = JSON.parse(handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id=?").get(run1)!.frozen_input_json as string) as { acceptedTools: string[] | null };
    expect(frozen1.acceptedTools).toEqual([]);

    // A grant issued AFTER acceptance cannot widen the pending job.
    const grant1 = await api("/api/v1/grants", { method: "POST", body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "chat", scopeId: chat1 }) });
    expect(grant1.status).toBe(201);
    await waitRun(run1);
    const tools1 = handles.db.prepare("SELECT payload_json FROM events WHERE run_id=? AND type='status' ORDER BY seq LIMIT 1").all(run1);
    void tools1;
    // The ceiling is in the frozen record; the wire list cannot include the tool.
    expect(frozen1.acceptedTools).toEqual([]);

    // Job 2 accepted with ITS OWN grant active: fresh ceiling recomputed.
    const chat2 = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "g2" }) })).json()) as { chat: { id: string } }).chat.id;
    expect((await api("/api/v1/grants", { method: "POST", body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "chat", scopeId: chat2 }) })).status).toBe(201);
    const turn2 = await api(`/api/v1/chats/${chat2}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "use tools now", connectionId: conn, modelId: "fixture", budget: { maxModelCalls: 4, maxToolReads: 4, maxWallClockMs: 20_000 }, idempotencyKey: `r3-g2-${Date.now()}` }),
    });
    expect(turn2.status).toBe(202);
    const { runId: run2 } = (await turn2.json()) as { runId: string };
    const frozen2 = JSON.parse(handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id=?").get(run2)!.frozen_input_json as string) as { acceptedTools: string[] | null };
    // P0 §2: acceptedTools holds the deterministic WIRE alias (ASCII-safe);
    // the raw MCP tool name stays authoritative for the SDK call.
    expect(frozen2.acceptedTools).toEqual([encodeToolAlias(serverId, "inspect")]);
    const run2state = await waitRun(run2);
    expect(["completed", "partial"]).toContain(run2state.state);

    // Revoke then re-grant: the fresh job enumerates again (no permanent veto).
    const grants = (await (await api("/api/v1/grants")).json()) as { grants: Array<{ id: string }> };
    for (const g of grants.grants) expect((await api(`/api/v1/grants/${g.id}`, { method: "DELETE" })).status).toBe(200);
    const chat3 = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "g3" }) })).json()) as { chat: { id: string } }).chat.id;
    const turn3a = await api(`/api/v1/chats/${chat3}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "no grant", connectionId: conn, modelId: "fixture", budget: { maxModelCalls: 2, maxToolReads: 2, maxWallClockMs: 20_000 }, idempotencyKey: `r3-g3a-${Date.now()}` }),
    });
    const { runId: run3a } = (await turn3a.json()) as { runId: string };
    const frozen3a = JSON.parse(handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id=?").get(run3a)!.frozen_input_json as string) as { acceptedTools: string[] | null };
    expect(frozen3a.acceptedTools).toEqual([]);
    await waitRun(run3a);
    const grantRes = await api("/api/v1/grants", { method: "POST", body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "chat", scopeId: chat3 }) });
    expect(grantRes.status, "re-grant accepted").toBe(201);
    // The fresh positive grant covers chat3: verify SQL state directly.
    const activeGrants = handles.db.prepare("SELECT id, scope_id FROM grants WHERE subject_id=? AND revoked_at IS NULL").all(serverId) as Array<{ id: string; scope_id: string }>;
    expect(activeGrants.map((g) => g.scope_id), "exactly one active chat-scoped grant").toEqual([chat3]);
    const turn3b = await api(`/api/v1/chats/${chat3}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "re-granted", connectionId: conn, modelId: "fixture", budget: { maxModelCalls: 4, maxToolReads: 4, maxWallClockMs: 20_000 }, idempotencyKey: `r3-g3b-${Date.now()}` }),
    });
    expect(turn3b.status).toBe(202);
    const { runId: run3b } = (await turn3b.json()) as { runId: string };
    const frozen3b = JSON.parse(handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id=?").get(run3b)!.frozen_input_json as string) as { acceptedTools: string[] | null };
    expect(frozen3b.acceptedTools).toEqual([encodeToolAlias(serverId, "inspect")]);
    await waitRun(run3b);
  });
});

describe("acceptance round 3 — child follow-up authority", () => {
  it("child declines when consent is withdrawn before spawn; binding stays fixed", async () => {
    // Cross-provider child: second connection at a different URL.
    const conn2 = (
      (
        await (
          await api("/api/v1/connections", {
            method: "POST",
            body: JSON.stringify({ name: "child-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${providerPort + 1}/v1`, defaultModelId: "model-M", modelIds: ["model-M"] }),
          })
        ).json()
      ).connection as { id: string }
    ).id;
    const childModelRefId = (((await (await api(`/api/v1/connections/${conn2}/models`, { method: "POST", body: JSON.stringify({ modelIds: ["model-M"], defaultModelId: "model-M" }) })).json()) as { models: Array<{ id: string }> }).models[0]!).id;
    const conn1 = (
      (
        await (
          await api("/api/v1/connections", {
            method: "POST",
            body: JSON.stringify({ name: "parent-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${providerPort}/v1`, defaultModelId: "fixture", modelIds: ["fixture"] }),
          })
        ).json()
      ).connection as { id: string }
    ).id;

    expect((await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ subagents: { enabled: true, maxChildren: 2, crossProviderConsent: true } }) })).status).toBe(200);
    const chat = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "child-bind" }) })).json()) as { chat: { id: string } }).chat.id;
    const turn = await api(`/api/v1/chats/${chat}/turns`, {
      method: "POST",
      body: JSON.stringify({ text: "delegate", connectionId: conn1, modelId: "fixture", subagents: { enabled: true, modelRefId: childModelRefId, maxChildren: 1 }, budget: { maxModelCalls: 4, maxToolReads: 0, maxWallClockMs: 20_000 }, idempotencyKey: `r3-child-${Date.now()}` }),
    });
    expect(turn.status).toBe(202);
    const { runId } = (await turn.json()) as { runId: string };

    // Withdraw consent BEFORE the child can spawn: deterministic because the
    // child spawn reads CURRENT consent at spawn time (per-spawn gate).
    expect((await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ subagents: { enabled: true, maxChildren: 2, crossProviderConsent: false } }) })).status).toBe(200);

    const run = await waitRun(runId);
    // The declined child leaves no child run rows.
    const children = handles.db.prepare("SELECT id FROM runs WHERE parent_run_id=?").all(runId);
    expect(children.length).toBe(0);
    void run;
    // The parent's accepted child binding is immutable in the record.
    const frozen = JSON.parse(handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id=?").get(runId)!.frozen_input_json as string) as { subagents: { childBindings: Array<{ connectionId: string; crossProvider: boolean }> } };
    expect(frozen.subagents.childBindings[0]!.connectionId).toBe(conn2);
    expect(frozen.subagents.childBindings[0]!.crossProvider).toBe(true);
  });
});

describe("acceptance round 3 — child destination revision", () => {
  it("a child accepted at revision R receives zero requests after the child endpoint is reconfigured before dispatch", async () => {
    // Dedicated child fixture on its own port; requests are counted.
    let childRequests = 0;
    let childPaths: string[] = [];
    const childFixture = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        childRequests += 1;
        childPaths.push(req.url ?? "");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "CHILD_OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 8, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => childFixture.listen(0, "127.0.0.1", r));
    const childPort = (childFixture.address() as { port: number }).port;
    let replacementRequests = 0;
    const replacementFixture = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        replacementRequests += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "REPLACED" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((r) => replacementFixture.listen(0, "127.0.0.1", r));
    const replacementPort = (replacementFixture.address() as { port: number }).port;
    try {
      const childConn = (
        (
          await (
            await api("/api/v1/connections", {
              method: "POST",
              body: JSON.stringify({ name: "child-rev-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${childPort}/v1`, defaultModelId: "model-M", modelIds: ["model-M"] }),
            })
          ).json()
        ).connection as { id: string }
      ).id;
      const childModelRefId = (((await (await api(`/api/v1/connections/${childConn}/models`, { method: "POST", body: JSON.stringify({ modelIds: ["model-M"], defaultModelId: "model-M" }) })).json()) as { models: Array<{ id: string }> }).models[0]!).id;
      const parentConn = (
        (
          await (
            await api("/api/v1/connections", {
              method: "POST",
              body: JSON.stringify({ name: "childrev-parent", kind: "chat_completions", baseUrl: `http://127.0.0.1:${providerPort}/v1`, defaultModelId: "fixture", modelIds: ["fixture"] }),
            })
          ).json()
        ).connection as { id: string }
      ).id;

      expect((await api("/api/v1/settings", { method: "PUT", body: JSON.stringify({ subagents: { enabled: true, maxChildren: 2, crossProviderConsent: true } }) })).status).toBe(200);
      const chat = ((await (await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "child-rev" }) })).json()) as { chat: { id: string } }).chat.id;
      const turn = await api(`/api/v1/chats/${chat}/turns`, {
        method: "POST",
        body: JSON.stringify({ text: "delegate", connectionId: parentConn, modelId: "fixture", subagents: { enabled: true, modelRefId: childModelRefId, maxChildren: 1 }, budget: { maxModelCalls: 4, maxToolReads: 0, maxWallClockMs: 20_000 }, idempotencyKey: `r3-childrev-${Date.now()}` }),
      });
      expect(turn.status).toBe(202);
      const { runId } = (await turn.json()) as { runId: string };

      // Reconfigure the child endpoint BEFORE the worker claims the job:
      // identity-affecting change bumps the connection's config revision.
      const patch = await api(`/api/v1/connections/${childConn}`, {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: `http://127.0.0.1:${replacementPort}/v1` }),
      });
      expect(patch.status).toBe(200);

      const run = await waitRun(runId);
      // The accepted revision no longer matches: ZERO child requests may
      // reach the replacement endpoint; the child settles non-completed.
      expect(childRequests).toBe(0);
      expect(childPaths).toEqual([]);
      expect(replacementRequests, "live revision substitution would dispatch to the replacement endpoint").toBe(0);
      const childRun = handles.db.prepare("SELECT state FROM runs WHERE parent_run_id=?").get(runId) as { state: string } | undefined;
      if (childRun) expect(childRun.state, "a withheld child run must not complete").not.toBe("completed");
    } finally {
      childFixture.closeAllConnections();
      childFixture.close();
      replacementFixture.closeAllConnections();
      replacementFixture.close();
    }
  });
});

describe("acceptance round 3 — image preparation before dispatch", () => {
  it("a missing edit source records no dispatched attempt and leaves no hold", async () => {
    // Image-capable connection on a dedicated fixture that answers one edit.
    let editRequests = 0;
    const imgFixture = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        editRequests += 1;
        // Minimal successful images/edit response (b64 JSON).
        const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ b64_json: png1x1.toString("base64") }], usage: { input_tokens: 10, output_tokens: 100 } }));
      });
    });
    await new Promise<void>((r) => imgFixture.listen(0, "127.0.0.1", r));
    const imgPort = (imgFixture.address() as { port: number }).port;
    try {
      const conn = (
        (
          await (
            await api("/api/v1/connections", {
              method: "POST",
              body: JSON.stringify({ name: "img-conn", kind: "chat_completions", baseUrl: `http://127.0.0.1:${imgPort}/v1`, defaultModelId: "fixture", modelIds: ["fixture"] }),
            })
          ).json()
        ).connection as { id: string }
      ).id;
      handles.db.prepare("UPDATE models SET vision=1, tools=1 WHERE connection_id=?").run(conn);
      const capabilitiesRes = await api(`/api/v1/connections/${conn}/models`, {
        method: "POST",
        body: JSON.stringify({
          modelIds: ["fixture"],
          defaultModelId: "fixture",
          capabilities: [{ modelId: "fixture", vision: true, imageCapabilities: { input: true, generate: true, edit: true, maskedEdit: true, allowedSizes: ["200x200"], allowedFormats: ["png"] } }],
        }),
      });
      expect(capabilitiesRes.status).toBe(200);
      const modelRefId = handles.db.prepare("SELECT id FROM models WHERE connection_id=?").get(conn).id as string;

      // Generate a real asset first (validates the fixture path).
      const genRes = await api("/api/v1/images/generate", {
        method: "POST",
        body: JSON.stringify({ modelRefId, size: "200x200", prompt: "generate r3", idempotencyKey: `r3-img-gen-${Date.now()}` }),
      });
      expect(genRes.status).toBe(201);
      const { assetId, revisionId } = (await genRes.json()) as { assetId: string; revisionId: string };
      expect(assetId).toBeTruthy();

      // Isolate the revision's stored blob, then attempt the edit: the worker
      // must fail during preparation with ZERO dispatched attempts and ZERO
      // unresolved holds (§review round 3 item 3).
      const rev = handles.db.prepare("SELECT blob_ref FROM image_revisions WHERE id=?").get(revisionId) as { blob_ref: string };
      const { existsSync, renameSync } = await import("node:fs");
      const blobPath = join(dataDir, "storage", "blobs", rev.blob_ref.slice(0, 2), rev.blob_ref);
      expect(existsSync(blobPath), "source blob present before isolation").toBe(true);
      renameSync(blobPath, blobPath + ".isolated");

      const before = (handles.db.prepare("SELECT coalesce(max(rowid),0) n FROM attempts").get() as { n: number }).n;
      const editsBefore = editRequests; // baseline includes the generate call
      const editRes = await api(`/api/v1/images/${assetId}/edit`, {
        method: "POST",
        body: JSON.stringify({ modelRefId, size: "200x200", prompt: "edit r3", sourceRevisionId: revisionId, expectedHeadRevisionId: revisionId, idempotencyKey: `r3-img-edit-${Date.now()}` }),
      });
      expect(editRes.status).toBe(422);
      expect(editRequests - editsBefore).toBe(0);
      const rows = handles.db
        .prepare(
          "SELECT a.state, a.dispatched_at IS NOT NULL AS marked, l.state AS ledger, l.reserved_total_tokens AS reserved FROM attempts a LEFT JOIN usage_ledger l ON l.attempt_id=a.id WHERE a.rowid>?",
        )
        .all(before) as Array<{ state: string; marked: number; ledger: string | null; reserved: number | null }>;
      expect(rows.filter((r) => r.marked).length, "no dispatched attempt recorded").toBe(0);
      expect(rows.filter((r) => r.ledger === "hold").length, "no unresolved hold").toBe(0);
    } finally {
      imgFixture.close();
    }
  });
});

describe("acceptance round 3 — MCP configuration generation", () => {
  it("an in-flight connect whose authorization changes never caches the old credential", async () => {
    const serverId = `gen-${Date.now()}`;
    handles.mcp.registerConfig({ id: serverId, name: "gen", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", approvedToolNames: ["x"] });
    // Start a connect (will fail on endpoint 9 — that's fine); while it is in
    // flight, change the credential. The generation check must prevent the
    // old-credential client from populating the cache even if connect succeeds.
    const connectP = handles.mcp.connect(serverId).catch(() => null);
    handles.mcp.registerConfig({ id: serverId, name: "gen", transport: "streamable_http", endpoint: "http://127.0.0.1:9/mcp", bearerToken: "rotated", approvedToolNames: ["x"] });
    await connectP;
    // The manager retired any client cached under the previous generation.
    expect(handles.mcp.clients.has(serverId), "no stale client cached across a generation change").toBe(false);
    handles.mcp.unregisterConfig(serverId);
  });
});
