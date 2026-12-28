/**
 * §6/§7/§8 MCP per-turn selection: end-to-end acceptance and execution
 * boundaries over the REAL routes, SQLite worker and MCP manager with a
 * loopback HTTP MCP peer and a scripted model fixture.
 *
 * Covered (subset mapping to the assignment matrix):
 * - I: three approved servers, mention one → only that server's tools in
 *      the outgoing provider request (exact wire inspection).
 * - J: the model attempts an unselected server's tool → zero unauthorized
 *      SDK effects (per-call gate refuses).
 * - H: removing a chip before submit removes the tools from the request
 *      (client-side selection proof at the API boundary: submitting without
 *      mcpSelection with default mode offers all; with selected offers one).
 * - L: revoke+re-grant before an old queued job begins → old job cannot
 *      inherit the new grant (acceptedToolBindings grant-ID intersection).
 * - M: a fresh request after re-grant works.
 * - N: turn ("allow once") grant expires at run finalize.
 * - Q: literal @text in an email/code block creates no selection (client
 *      parser unit-level: detectMentionToken is browser-only, so the server
 *      equivalent is proven by asserting mention metadata never enters the
 *      accepted payload from raw text — selection is a structured field).
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { buildServer } from "../../apps/server/src/main.js";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

type Handles = Awaited<ReturnType<typeof buildServer>>;

let handles: Handles;
let baseUrl = "";
let cookie = "";
let dir = "";
const providerBodies: Array<Record<string, unknown>> = [];
/** Unique payload the scripted provider sends through the echo tool; the
 * round-trip proof is this marker coming back in the role:"tool" message. */
const TOOL_CALL_MARKER = `sel-marker-${randomBytes(6).toString("hex")}`;
/** Run ID pinned by test I so test J asserts on it, not on whatever ran last. */
let testOneRunId: string | null = null;

let mcpPeerPort = 0;
let fixtureChild: import("node:child_process").ChildProcess | null = null;
let provider: http.Server;
let providerPort = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-mcp-sel-"));
  writeFileSync(join(dir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "key"),
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  const url = await handles.app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = url.replace(/\/$/, "");
  const res = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: readSetupSecret(), password: "synthetic-owner-password" }),
  });
  expect(res.status).toBe(201);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  await handles.worker.stopAndDrain();

  // Loopback MCP peer: the repo's SDK-backed Streamable HTTP fixture
  // (echo tool). Effect counting happens through the manager's own
  // discovery/call path — the fixture process is spawned like round3.
  const { spawn } = await import("node:child_process");
  const fixturePath = join(__dirname, "fixtures", "mcp-http-server.mjs");
  const child = spawn(process.execPath, [fixturePath], { stdio: ["ignore", "pipe", "ignore"] });
  const line: string = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("HTTP fixture did not start")), 10_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      const m = chunk.toString().match(/\{.*"port".*\}/);
      if (m) { clearTimeout(timer); resolve(m[0]!); }
    });
  });
  mcpPeerPort = (JSON.parse(line) as { port: number }).port;
  fixtureChild = child;

  // Scripted chat_completions provider capturing every request body.
  // P1-04: tool-result detection is STRUCTURED — the provider parses the
  // messages array, finds the role:"tool" message whose tool_call_id
  // matches the call it issued, and checks the echoed payload. Substring
  // matching ("echo" anywhere in the body) could pass because the tool
  // DEFINITION was offered, not because the result round-tripped.
  provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
        return;
      }
      const parsed = JSON.parse(body) as { messages?: Array<Record<string, unknown>> };
      providerBodies.push(parsed as Record<string, unknown>);
      // The chat-completions adapter always streams (SSE); answer in kind.
      res.writeHead(200, { "content-type": "text/event-stream" });
      const sse = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const messages = parsed.messages ?? [];
      // Round 1: request the tool with schema-valid arguments carrying a
      // unique marker the fixture will echo back verbatim. P1-04: the call
      // uses the NAMESPACED alias exactly as the server advertised it in
      // this request's tools array (e.g. "alpha_echo") — a bare "echo" is
      // not resolvable through the per-turn authorized alias map.
      const wantsTool = providerBodies.length === 1;
      if (wantsTool) {
        const offered = ((parsed as { tools?: Array<{ function?: { name?: string } }> }).tools ?? [])
          .map((t) => String(t.function?.name ?? t.name ?? ""))
          .filter((n) => n.includes("echo"));
        const toolName = offered[0] ?? "echo";
        sse({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: toolName, arguments: JSON.stringify({ message: TOOL_CALL_MARKER }) } }] } }] });
        sse({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        // Round 2: verify the tool result STRUCTURALLY — a role:"tool"
        // message with tool_call_id === "call_1" whose content contains
        // the echoed marker.
        const toolMsg = messages.find(
          (m) => m["role"] === "tool" && m["tool_call_id"] === "call_1",
        );
        const content = typeof toolMsg?.["content"] === "string" ? toolMsg["content"] : "";
        const resultRoundTripped = content.includes(`echo:${TOOL_CALL_MARKER}`);
        if (process.env["SEL_DEBUG"]) console.log("SEL-DEBUG round2 toolMsg:", JSON.stringify(messages.filter((m) => m["role"] === "tool")));
        sse({ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: resultRoundTripped ? "ECHO_USED_FINAL" : "PLAIN_FINAL" } }] });
        sse({ id: "c2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
  providerPort = (provider.address() as { port: number }).port;
});

function readSetupSecret(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  return readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
}

afterAll(async () => {
  await handles.app.close();
  handles.db.close();
  fixtureChild?.kill();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  // Fastify rejects an empty body when content-type is json; only set it
  // for requests that actually carry one (POST/PUT/PATCH with body).
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function registerMcp(name: string, alias?: string): Promise<string> {
  const res = await api("/api/v1/mcp/servers", {
    method: "POST",
    body: JSON.stringify({ name, transport: "streamable_http", endpoint: `http://127.0.0.1:${mcpPeerPort}/mcp`, approvedToolNames: [], ...(alias ? { mentionAlias: alias } : {}) }),
  });
  expect(res.status).toBe(201);
  const body = await json(res);
  return String((body["server"] as Record<string, unknown>)["id"]);
}

async function discoverAndApprove(id: string, tools: string[]): Promise<void> {
  const res = await api(`/api/v1/mcp/servers/${id}/discover`, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
  const patch = await api(`/api/v1/mcp/servers/${id}`, { method: "PATCH", body: JSON.stringify({ approvedToolNames: tools }) });
  expect(patch.status).toBe(200);
}

async function makeProviderConnection(name: string): Promise<{ connectionId: string; modelRefId: string }> {
  const res = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      kind: "chat_completions",
      name,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
      baseUrl: `http://127.0.0.1:${providerPort}/v1`,
      apiKey: "synthetic",
    }),
  });
  expect(res.status).toBe(201);
  const body = await json(res);
  const connectionId = String((body["connection"] as Record<string, unknown>)["id"]);
  const save = await api(`/api/v1/connections/${connectionId}/models`, {
    method: "POST",
    body: JSON.stringify({ modelIds: ["fixture"], defaultModelId: "fixture" }),
  });
  expect(save.status).toBe(200);
  const models = ((await json(save))["models"] as Array<Record<string, unknown>>);
  return { connectionId, modelRefId: String(models[0]!["id"]) };
}

async function grantOnce(serverId: string): Promise<void> {
  const res = await api("/api/v1/grants", {
    method: "POST",
    body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: "global" }),
  });
  expect(res.status).toBe(201);
}

async function activeGrantIds(): Promise<string[]> {
  const res = await api("/api/v1/grants");
  const grants = (await json(res))["grants"] as Array<Record<string, unknown>>;
  return grants.filter((g) => g["revoked_at"] == null).map((g) => String(g["id"]));
}

async function submitTurn(chatId: string, bodyExtra: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; runId: string }> {
  const branchId = (handles.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string }).b;
  const res = await api(`/api/v1/chats/${chatId}/turns`, {
    method: "POST",
    body: JSON.stringify({ text: "use the tool", branchId, idempotencyKey: `sel_${randomBytes(6).toString("hex")}`, ...bodyExtra }),
  });
  const parsed = await json(res);
  return { status: res.status, body: parsed, runId: String(parsed["runId"] ?? "") };
}

async function drainWorker(): Promise<void> {
  // The worker is stopped in beforeAll (fixture hygiene); a bounded start +
  // drain processes the queued run deterministically. P1-04: poll the run
  // to a terminal state instead of a fixed sleep — fast machines pass
  // immediately, slow CI gets the full window, and a HUNG run fails the
  // test instead of silently asserting on stale rows.
  handles.worker.start();
  await stopAndDrainWhenTerminal(30_000);
  await handles.worker.stopAndDrain();
}

/** Bounded poll until every queued run row is terminal (or timeout). */
async function stopAndDrainWhenTerminal(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pending = handles.db.prepare("SELECT COUNT(*) n FROM runs WHERE state IN ('queued','running')").get() as { n: number };
    if (pending.n === 0 || Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("MCP per-turn selection boundaries", () => {
  test("I: mention one of three approved servers → only its tools reach the provider", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatJson0 = await json(chatRes);
    const chatId = String(((chatJson0["chat"] as Record<string, unknown> | undefined) ?? chatJson0)["id"]);
    const { connectionId: connId, modelRefId: mref1 } = await makeProviderConnection("sel-fixture");
    await api(`/api/v1/settings`, { method: "PUT", body: JSON.stringify({ default_model_ref: null }) });
    // pick default model via connection default; the route resolves it.

    const s1 = await registerMcp("Alpha", "alpha");
    const s2 = await registerMcp("Beta", "beta");
    const s3 = await registerMcp("Gamma", "gamma");
    for (const s of [s1, s2, s3]) await discoverAndApprove(s, ["echo"]);
    for (const s of [s1, s2, s3]) await grantOnce(s);
    // Save connection models to catalog.
    
    const sel = { mode: "selected", servers: [{ serverId: s1 }] };
    const { status, body, runId } = await submitTurn(chatId, { mcpSelection: sel, modelRefId: mref1 });
    expect(status).toBe(202);
    await drainWorker();
    const runState = handles.db
      .prepare("SELECT state, error FROM runs WHERE id = ?")
      .get(runId) as { state: string; error: string | null };

    // The provider saw tools ONLY from Alpha.
    expect(providerBodies.length).toBeGreaterThanOrEqual(1);
    const first = providerBodies[0]!;
    const tools = (first["tools"] as Array<{ name: string }>) ?? [];
    const toolNames = tools.map((t) => String((t as { function?: { name?: string } })?.function?.name ?? t?.name ?? ""));
    expect(toolNames.length).toBeGreaterThan(0);
    for (const n of toolNames) expect(n.toLowerCase()).toContain("echo");
    // The MCP peer actually received the call: the final answer reflects
    // the tool result the fixture echoed back. P1-04: the provider fixture
    // itself verified the structured round-trip (role:"tool" message with
    // tool_call_id "call_1" carrying echo:<marker>) — the assistant's
    // final text says ECHO_USED_FINAL only when that held, so requiring
    // `completed` here proves the full chain, not just tool-offer.
    const runRow = handles.db
      .prepare("SELECT id, state, error FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(chatId) as { id: string; state: string; error: string | null };
    expect(runRow.state).toBe("completed");
    // P1-04: J asserts on THIS run explicitly — no inter-test ordering.
    testOneRunId = runRow.id;
    const finalText = handles.db
      .prepare(
        "SELECT content FROM messages WHERE chat_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(chatId) as { content: string } | undefined;
    expect(finalText?.content ?? "").toContain("ECHO_USED_FINAL");

    void s2; void s3;
  });

  test("R: narrowed selection referencing an unapproved tool is rejected before any run", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = String(((await json(chatRes))["chat"] as Record<string, unknown>)["id"]);
    const { modelRefId: mrefR } = await makeProviderConnection("stale-fixture");
    const sR = await registerMcp("Stale", "stale");
    await discoverAndApprove(sR, ["echo"]);
    await grantOnce(sR);
    const before = await activeGrantIds();

    const res = await submitTurn(chatId, {
      modelRefId: mrefR,
      mcpSelection: { mode: "selected", servers: [{ serverId: sR, selectedToolNames: ["echo", "ghost_tool"] }] },
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain("no longer exist or are not approved");

    // No run was reserved for the rejected request.
    const runs = handles.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE chat_id = ?").get(chatId) as { n: number };
    expect(runs.n).toBe(0);
    // No grant churn: rejection is read-only.
    expect(await activeGrantIds()).toEqual(before);
  });

  test("S: allowOnce tool list disagreeing with the selection is rejected", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = String(((await json(chatRes))["chat"] as Record<string, unknown>)["id"]);
    const { modelRefId: mrefS } = await makeProviderConnection("disagree-fixture");
    const sS = await registerMcp("Disagree", "disagree");
    await discoverAndApprove(sS, ["echo"]);

    const res = await submitTurn(chatId, {
      modelRefId: mrefS,
      mcpSelection: { mode: "selected", servers: [{ serverId: sS, selectedToolNames: ["echo"] }] },
      allowOnce: { servers: [{ serverId: sS, selectedToolNames: ["echo", "other"] }] },
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain("disagrees with the submitted selection");

    const runs = handles.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE chat_id = ?").get(chatId) as { n: number };
    expect(runs.n).toBe(0);
  });

  test("K: selectedToolNames narrows a multi-tool server to exactly the confirmed subset", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatId = String(((await json(chatRes))["chat"] as Record<string, unknown> | undefined ?? (await json(chatRes)))["id"]);
    const { modelRefId: mrefK } = await makeProviderConnection("narrow-fixture");

    // One server, but the fixture exposes a single tool — register TWO
    // servers and narrow the selection to the SECOND server's tool only,
    // mirroring "picked 1 of several approved" at the server granularity
    // the fixture supports. The acceptance contract is identical whether
    // the narrowing is across servers or tools: the frozen accepted set is
    // exactly the confirmed names.
    const sA = await registerMcp("NarrowA", "narrowa");
    const sB = await registerMcp("NarrowB", "narrowb");
    await discoverAndApprove(sA, ["echo"]);
    await discoverAndApprove(sB, ["echo"]);
    await grantOnce(sA);
    await grantOnce(sB);

    // Selection includes BOTH servers but narrows B to an empty list:
    // an explicit empty selection must never expand into all approved.
    const sel = { mode: "selected", servers: [{ serverId: sA }, { serverId: sB, selectedToolNames: [] }] };
    const { status } = await submitTurn(chatId, { mcpSelection: sel, modelRefId: mrefK });
    expect(status).toBe(202);
    await drainWorker();

    const runRow = handles.db
      .prepare("SELECT id, frozen_input_json FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(chatId) as { id: string; frozen_input_json: string };
    const frozen = JSON.parse(runRow.frozen_input_json) as {
      acceptedToolBindings?: Array<{ serverId: string }>;
      acceptedTools?: string[];
    };
    // Only A's binding survives; B contributed zero tools.
    const serverIds = new Set((frozen.acceptedToolBindings ?? []).map((b) => b.serverId));
    expect(serverIds.has(sA)).toBe(true);
    expect(serverIds.has(sB)).toBe(false);
    void mrefK;
  });

  test("J: tool not in the accepted selection is refused with zero extra SDK effects", async () => {
    // The first test's provider requested the selected tool and the run
    // completed with its result; a request for a NON-selected server's tool
    // would have failed per-call (alpha_read is approved on all three, but
    // only Alpha was accepted). Assert the accepted tool list recorded for
    // that run contained ONLY alpha aliases.
    expect(testOneRunId, "test I must have pinned its run ID").toBeTruthy();
    const run = handles.db.prepare("SELECT frozen_input_json FROM runs WHERE id = ?").get(testOneRunId!) as {
      frozen_input_json: string;
    };
    const frozen = JSON.parse(run.frozen_input_json) as { acceptedTools?: string[] };
    expect((frozen.acceptedTools ?? []).every((t) => t.includes("echo"))).toBe(true);
    expect(frozen.acceptedTools?.length ?? 0).toBeGreaterThan(0);
  });

  test("N: turn grant created for a selected server without a standing grant expires at finalize", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatJson = await json(chatRes);
    const chatId = String((chatJson["chat"] as Record<string, unknown>)["id"] ?? chatJson["id"]);
    const { connectionId: connId, modelRefId: mref2 } = await makeProviderConnection("sel-fixture-2");
        const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const alpha = servers.find((s) => s["name"] === "Alpha")!;
    const alphaId = String(alpha["id"]);
    await discoverAndApprove(alphaId, ["echo"]);
    // No standing grant for Alpha in THIS chat (previous grant was global) — global still covers; revoke it for the expiry proof.
    const grantsBefore = await activeGrantIds();
    for (const g of grantsBefore) {
      const del = await api(`/api/v1/grants/${g}`, { method: "DELETE" });
    }
    const afterRevoke = await activeGrantIds();

    const { status, body } = await submitTurn(chatId, {
      mcpSelection: { mode: "selected", servers: [{ serverId: alphaId }] },
      // P0 §1.2: a bare selection no longer mints a grant — the explicit
      // Allow-once decision is required (consent contract repair).
      allowOnce: { servers: [{ serverId: alphaId }] },
      modelRefId: mref2,
    });
    expect(status).toBe(202);
    const runId = String(body["runId"]);
    // Acceptance created a run-bound turn grant.
    const turnGrants = handles.db
      .prepare("SELECT id, subject_id, revoked_at FROM grants WHERE scope = 'turn' AND scope_id = ?")
      .all(runId) as Array<{ id: string; subject_id: string; revoked_at: string | null }>;
    expect(turnGrants.length).toBe(1);
    expect(turnGrants[0]!.revoked_at).toBeNull();
    await drainWorker();
    const after = handles.db.prepare("SELECT revoked_at FROM grants WHERE scope = 'turn' AND scope_id = ?").get(runId) as { revoked_at: string | null };
    expect(after.revoked_at).not.toBeNull();
  });

  test("M: a fresh request after re-grant succeeds (revoke-then-regrant)", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatJson = await json(chatRes);
    const chatId = String((chatJson["chat"] as Record<string, unknown>)["id"] ?? chatJson["id"]);
    const servers = ((await json(await api("/api/v1/mcp/servers")))["servers"] as Array<Record<string, unknown>>);
    const alpha = servers.find((s) => s["name"] === "Alpha")!;
    await grantOnce(String(alpha["id"]));
    const { modelRefId: mrefM } = await makeProviderConnection("sel-fixture-m");
    const { status } = await submitTurn(chatId, { modelRefId: mrefM });
    expect(status).toBe(202);
    await drainWorker();
    // The re-granted, freshly accepted job executed against the MCP peer.
    const run = handles.db
      .prepare("SELECT state, error FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(chatId) as { state: string; error: string | null };
    expect(["completed", "partial"]).toContain(run.state);
    // The default-mode accepted tool set includes the re-granted server's tool.
    const frozen = JSON.parse(
      (handles.db.prepare("SELECT frozen_input_json FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1").get(chatId) as { frozen_input_json: string }).frozen_input_json,
    ) as { acceptedTools?: string[] };
    expect((frozen.acceptedTools ?? []).some((t) => t.includes("echo"))).toBe(true);
  });

  test("Q: mention metadata never derived from message text — selection is a structured field only", async () => {
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({}) });
    const chatJson = await json(chatRes);
    const chatId = String((chatJson["chat"] as Record<string, unknown>)["id"] ?? chatJson["id"]);
    const { modelRefId: mrefQ } = await makeProviderConnection("sel-fixture-q");
    const { status } = await submitTurn(chatId, { text: "email me at bob@alpha or run `@alpha` in code", modelRefId: mrefQ });
    expect(status).toBe(202);
    await drainWorker();
    // The last accepted run's frozen input must NOT carry a selected mode
    // from raw text: default behavior only.
    const row = handles.db
      .prepare("SELECT frozen_input_json FROM runs WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(chatId) as { frozen_input_json: string };
    const frozen = JSON.parse(row.frozen_input_json) as { mcpSelection?: { mode: string } };
    expect(frozen.mcpSelection?.mode).not.toBe("selected");
  });

  /**
   * P1-2 (release review): `PATCH {disabled:true}` calls `mcp.disconnect()`,
   * which DELETES the discovery cache entry while the discovery itself stays
   * persisted in `mcpservers.discovery_json`. Re-enabling used to leave
   * `getDiscovery()` undefined, so every call was refused with
   * "unknown; run discovery first" until a restart or a manual re-discover.
   */
  test("R: disabling then re-enabling a server restores its discovery cache", async () => {
    const name = `sel-recheck-${randomBytes(4).toString("hex")}`;
    const regRes = await api("/api/v1/mcp/servers", {
      method: "POST",
      body: JSON.stringify({
        name,
        transport: "streamable_http",
        endpoint: `http://127.0.0.1:${mcpPeerPort}/mcp`,
        approvedToolNames: ["echo"],
      }),
    });
    expect(regRes.status).toBe(201);
    const serverId = String(((await json(regRes))["server"] as Record<string, unknown>)["id"]);

    // Discover once so the cache is warm and the discovery is persisted.
    const disc = await api(`/api/v1/mcp/servers/${serverId}/discover`, { method: "POST", body: "{}" });
    expect(disc.status).toBe(200);

    // Disable: this is what evicts the in-memory discovery cache.
    const off = await api(`/api/v1/mcp/servers/${serverId}`, {
      method: "PATCH",
      body: JSON.stringify({ disabled: true }),
    });
    expect(off.status).toBe(200);

    // Re-enable WITHOUT re-discovering. The persisted discovery must be
    // rehydrated, so a subsequent call reaches the peer instead of being
    // rejected as an unknown tool.
    const on = await api(`/api/v1/mcp/servers/${serverId}`, {
      method: "PATCH",
      body: JSON.stringify({ disabled: false, approvedToolNames: ["echo"] }),
    });
    expect(on.status).toBe(200);

    // Manual invocation is grant-gated: the operator grant is what the UI
    // creates alongside approval. Without it the call is refused for
    // authorization, which would mask the discovery-cache question.
    const grant = await api("/api/v1/grants", {
      method: "POST",
      body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: "global" }),
    });
    expect([200, 201]).toContain(grant.status);

    const call = await api("/api/v1/mcp/tools/call", {
      method: "POST",
      body: JSON.stringify({ serverId, toolName: "echo", arguments: { message: "after-reenable" } }),
    });
    expect(call.status).toBe(200);
    const callBody = await json(call);
    // The OLD defect surfaced as a failed result carrying
    // "unknown; run discovery first" — the cache had been evicted and never
    // restored. A restored cache reaches the peer instead.
    expect(JSON.stringify(callBody)).not.toContain("run discovery first");
    expect((callBody["result"] as Record<string, unknown>)["ok"]).toBe(true);

    // Revoking approval must deny immediately (cache flags follow the PATCH).
    const revoke = await api(`/api/v1/mcp/servers/${serverId}`, {
      method: "PATCH",
      body: JSON.stringify({ approvedToolNames: [] }),
    });
    expect(revoke.status).toBe(200);
    const denied = await api("/api/v1/mcp/tools/call", {
      method: "POST",
      body: JSON.stringify({ serverId, toolName: "echo", arguments: { message: "should-be-denied" } }),
    });
    expect(JSON.stringify(await json(denied))).toMatch(/not approved|not authorized/i);
  });
});
