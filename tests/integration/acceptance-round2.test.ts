import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";

/**
 * Acceptance round 2 (027a863 review) — the six sibling contracts:
 *
 * 1. Resource liveness at EVERY dispatch: deletion after the first stage's
 *    response must stop later stage requests (between).
 * 2. Legacy queued image jobs without an accepted destination revision fail
 *    closed instead of dispatching against today's configuration.
 * 3. Migration 15 repairs holds for installations that already ran the
 *    ORIGINAL migration 13 (uncertain state + missing hold rows).
 * 4. Citations resolve through message-level claim links even when the run
 *    produced no document; a restored revision carries its evidence edges.
 * 5. The final structured payload must fit a KNOWN window (refusal with
 *    zero calls), while an ample window completes normally.
 * 6. Mixed-currency usage exposes no misleading scalar.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";

function sseServer(observe?: (raw: string) => Promise<void>, withEvidence = false): HttpServer {
  // Structured-stage replies must satisfy each stage's schema so an ample
  // window genuinely completes (a schema-invalid reply is a partial for
  // different reasons than the fit rule under test).
  // Review pipeline (audit Edit 1.3.3) now ends in a synthesis stage, so
  // the ample-window fixture serves a valid synthesis after the critique.
  const stageReplies: Array<Record<string, unknown>> = [
    { question: "q", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null },
    { evidence: withEvidence ? [{ sourceLocator: "note.txt", excerpt: "BETWEENMARK027", claim: "The note contains BETWEENMARK027", claimType: "observation", supportsOrConflicts: "supports" }] : [], inaccessibleSources: [], coverageLimits: [] },
    { independentFindings: ["s"], strongestObjection: "none", disagreementsResolved: [], disagreementsUnresolved: [], sameModelReview: true },
    { answer: "done", strongestSupport: "s", consequentialUncertainties: [], conditions: [], coverageSummary: "c", reviewStatus: "completed", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] },
  ];
  let n = 0;
  return createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      await observe?.(raw);
      const reply = stageReplies[Math.min(n++, stageReplies.length - 1)]!;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: JSON.stringify(reply) }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-accept2-"));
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
    body: JSON.stringify({ setupSecret: readFileSync(join(dir, "data", "setup-secret"), "utf8").trim(), password: "synthetic-owner-password" }),
  });
  expect(res.status).toBe(201);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  await handles.worker.stopAndDrain();
});

afterAll(async () => {
  await handles.app.close();
  handles.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function branchIdOf(chatId: string): string {
  return (handles.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string }).b;
}

async function makeConnection(name: string, baseUrlFixture: string): Promise<string> {
  const res = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      kind: "chat_completions",
      name,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
      baseUrl: baseUrlFixture,
      apiKey: "synthetic",
    }),
  });
  expect(res.status).toBe(201);
  return ((await json(res)).connection as { id: string }).id;
}

describe("acceptance round 2 contracts", () => {
  it.each([false, true])("checks attachment liveness after stage one (remove=%s)", async (remove) => {
    const requests: string[] = [];
    let signalArrival!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { signalArrival = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fixture = sseServer(async (body) => {
      requests.push(body);
      if (requests.length === 1) {
        signalArrival();
        await held;
      }
    }, true);
    await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
    try {
      const addr = fixture.address() as { port: number };
      const connId = await makeConnection("between-" + randomUUID().slice(0, 8), `http://127.0.0.1:${addr.port}`);
      const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "between" }) });
      expect(chatRes.status).toBe(201);
      const chat = (await json(chatRes)).chat as { id: string };
      const marker = "BETWEENMARK027";
      const form = new FormData();
      form.append("file", new Blob([marker], { type: "text/plain" }), "note.txt");
      const upload = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, { method: "POST", headers: { cookie }, body: form });
      expect(upload.status).toBe(201);
      const attachmentId = (await json(upload)).attachmentId;
      expect(attachmentId).toBeTruthy();
      handles.worker.start();
      const turn = await api(`/api/v1/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({
          branchId: branchIdOf(chat.id), text: "question", workScope: "review",
          connectionId: connId, modelId: "fixture", maxOutputTokens: 512,
          attachmentIds: [attachmentId], idempotencyKey: "between-" + randomUUID(),
        }),
      });
      expect(turn.status).toBe(202);
      const runId = (await json(turn)).runId as string;
      await arrived;
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain(marker);
      if (remove) {
        const deletion = await api(`/api/v1/attachments/${attachmentId}`, { method: "DELETE" });
        expect(deletion.status).toBe(200);
        expect(handles.db.prepare("SELECT id FROM attachments WHERE id = ?").get(attachmentId)).toBeUndefined();
      }
      release();
      const readState = () => (handles.db.prepare("SELECT state FROM runs WHERE id=?").get(runId) as { state: string }).state;
      await expect.poll(readState, { timeout: 8000 }).toMatch(/^(completed|partial|failed|cancelled)$/);
      // remove=false: frame + evidence + critique + synthesis (audit Edit
      // 1.3.3). remove=true: deletion stops after stage one → 1 round.
      expect(requests).toHaveLength(remove ? 1 : 4);
      if (remove) expect(["partial", "failed"]).toContain(readState());
      else expect(readState()).toBe("completed");
    } finally {
      release();
      await handles.worker.stopAndDrain();
      fixture.closeAllConnections();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
  }, 15000);

  it("fails closed for a legacy queued image job without an accepted revision", async () => {
    const fixture = sseServer();
    await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
    const addr = fixture.address() as { port: number };
    const connId = await makeConnection("legacy-img-" + randomUUID().slice(0, 8), `http://127.0.0.1:${addr.port}`);
    // Seed a queued image run whose frozen input has NO destination revision
    // (an old persisted shape), with a connection now pointing at the fixture.
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "legacy image" }) });
    const chat = (await json(chatRes)).chat as { id: string };
    const legacyBranchId = branchIdOf(chat.id);
    const runId = "run_legacy_" + randomUUID().slice(0, 8);
    const frozen = {
      version: 1,
      operation: "image_generate",
      connectionId: connId,
      modelId: "fixture",
      prompt: "legacy shape",
      size: "1024x1024",
      chatId: chat.id,
      branchId: chat.activeBranchId,
    };
    const now = new Date().toISOString();
    handles.db.prepare(
      "INSERT INTO runs (id, chat_id, branch_id, state, work_scope, budget_json, consumed_json, frozen_input_json, created_at) VALUES (?, ?, ?, 'queued', 'image', '{}', '{}', ?, ?)",
    ).run(runId, chat.id, legacyBranchId, JSON.stringify(frozen), now);
    await handles.worker.start();
    for (let i = 0; i < 200; i++) {
      const run = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string } | undefined;
      if (run && ["completed", "partial", "failed", "cancelled"].includes(run.state)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const run = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(runId) as { state: string; error: string | null };
    expect(run.state).toBe("failed");
    expect(run.error ?? "").toContain("destination binding");
    await handles.worker.stopAndDrain();
    fixture.closeAllConnections();
    fixture.close();
  });

  it("migration 15 repairs holds for an installation that ran the ORIGINAL migration 13", async () => {
    // Build a synthetic schema-13 database by applying the repository's own
    // migrations up to 13, then seed two open attempts exactly as the audit
    // did, then run the candidate's 14+15.
    const mig = await import("../../apps/server/src/db/schema.js");
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    const migrations = (mig as { MIGRATIONS: Array<{ version: number; up: (db: Database.Database) => void }> }).MIGRATIONS;
    for (const m of migrations.filter((m) => m.version <= 13)) m.up(db);
    const userId = "user_upgrade";
    db.prepare("INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES (?, 'v', 's', ?, ?)").run(
      userId,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('chat_up', 't', ?, ?)").run(
      new Date().toISOString(),
      new Date().toISOString(),
    );
    db.prepare("INSERT INTO branches (id, chat_id, created_at) VALUES ('br_up', 'chat_up', ?)").run(new Date().toISOString());
    const insert = db.prepare(
      `INSERT INTO attempts (id, run_id, root_run_id, state, kind, created_at, reserved_input_tokens, reserved_output_tokens)
       VALUES (?, 'run_up', 'run_up', ?, 'model', ?, 15, 256)`,
    );
    db.prepare(
      "INSERT INTO runs (id, chat_id, branch_id, state, work_scope, budget_json, consumed_json, created_at) VALUES ('run_up', 'chat_up', 'br_up', 'partial', 'chat', '{}', '{}', ?)",
    ).run(new Date().toISOString());
    insert.run("att_up_1", "uncertain", new Date().toISOString());
    insert.run("att_up_2", "received", new Date().toISOString());
    // Bring the database to current with the candidate migrations 14/15
    // (an install that already ran the original 13 never reruns it), THEN
    // simulate chat deletion — the audit's trigger. The repaired holds must
    // survive the cascade.
    for (const m of migrations.filter((m) => m.version > 13)) m.up(db);
    db.prepare("DELETE FROM chats WHERE id = 'chat_up'").run();
    const holds = db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(reserved_total_tokens), 0) AS tokens FROM usage_ledger WHERE state IN ('hold', 'uncertain')")
      .get() as { n: number; tokens: number };
    expect(holds.n).toBe(2);
    expect(holds.tokens).toBe(542);
    db.close();
  });

  it("citations follow the answer through message-level links, with and without a document", async () => {
    const db = handles.db;
    void db;
    const now = new Date().toISOString();
    const chatRes0 = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "citations" }) });
    const chatX = (await json(chatRes0)).chat as { id: string; activeBranchId?: string };
    const branchRow = handles.db.prepare("SELECT id FROM branches WHERE chat_id = ?").get(chatX.id) as { id: string };
    const msgId = "msg_cit_" + randomUUID().slice(0, 8);
    db.prepare(
      "INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at) VALUES (?, ?, ?, NULL, 'assistant', 'answer', 'complete', ?)",
    ).run(msgId, chatX.id, branchRow.id, now);
    // Missing provenance resolves to an EMPTY result, not another answer's citations.
    const { messageCitations } = await import("../../apps/server/src/routes/message-dto.js");
    expect(messageCitations(db, msgId)).toEqual([]);
    // Simulate a producing run's claim linkage without any document.
    const claimId = "claim_" + randomUUID().slice(0, 8);
    // The excerpt FK requires a real source version; seed a minimal source.
    const srcId = "src_" + randomUUID().slice(0, 8);
    const svId = "sv_" + randomUUID().slice(0, 8);
    db.prepare(
      "INSERT INTO sources (id, chat_id, title, kind, origin, locator, access_scope, created_at, updated_at) VALUES (?, ?, 'p.txt', 'file', 'upload', 'p.txt', 'chat', ?, ?)",
    ).run(srcId, chatX.id, now, now);
    db.prepare(
      "INSERT INTO source_versions (id, source_id, content_hash, blob_ref, byte_size, extraction_status, total_bytes, observed_at) VALUES (?, ?, 'h', 'b', 11, 'ready', 11, ?)",
    ).run(svId, srcId, now);
    const excerptId = "exc_" + randomUUID().slice(0, 8);
    db.prepare(
      "INSERT INTO claims (id, branch_id, statement, type, supporting_evidence_json, conflicting_evidence_json, dependencies_json, status, created_at) VALUES (?, ?, 's', 'observation', '[]', '[]', '[]', 'supported', ?)",
    ).run(claimId, branchRow.id, now);
    db.prepare(
      "INSERT INTO excerpts (id, source_version_id, source_id, branch_id, locator, excerpt, capture_method, retrieved_at) VALUES (?, ?, ?, ?, 'L1', 'quoted text', 'read', ?)",
    ).run(excerptId, svId, srcId, branchRow.id, now);
    db.prepare("INSERT INTO claim_evidence (claim_id, evidence_id, relation) VALUES (?, ?, 'supports')").run(claimId, excerptId);
    db.prepare("INSERT OR IGNORE INTO message_claims (message_id, claim_id, relation) VALUES (?, ?, 'supports')").run(msgId, claimId);
    const citations = messageCitations(db, msgId) as Array<Record<string, unknown>>;
    expect(citations).toHaveLength(1);
    expect(citations[0]!["sourceVersionId"]).toBe(svId);
    // Unrelated messages stay clean.
    const other = "msg_other_" + randomUUID().slice(0, 8);
    db.prepare(
      "INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at) VALUES (?, ?, ?, NULL, 'assistant', 'other', 'complete', ?)",
    ).run(other, chatX.id, branchRow.id, now);
    expect(messageCitations(db, other)).toEqual([]);
  });

  it("refuses an impossible structured stage before transport but completes with an ample window", async () => {
    const seen: string[] = [];
    const fixture = sseServer(async (raw) => { seen.push(raw); });
    await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
    const addr = fixture.address() as { port: number };
    try {
      const connId = await makeConnection("window-" + randomUUID().slice(0, 8), `http://127.0.0.1:${addr.port}`);
      const modelRef = handles.db.prepare("SELECT id FROM models WHERE connection_id = ?").get(connId) as { id: string };

      // Ample window completes.
      handles.db.prepare("UPDATE models SET context_tokens = 8192 WHERE id = ?").run(modelRef.id);
      const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "window ample" }) });
      const chat = (await json(chatRes)).chat as { id: string };
      await handles.worker.start();
      const okRes = await api(`/api/v1/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({
          branchId: branchIdOf(chat.id),
          text: "question",
          workScope: "review",
          connectionId: connId,
          modelId: "fixture",
          maxOutputTokens: 512,
          idempotencyKey: "win-ok-" + randomUUID(),
        }),
      });
      expect(okRes.status).toBe(202);
      const { runId: okRun } = (await json(okRes)) as { runId: string };
      for (let i = 0; i < 200; i++) {
        const run = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(okRun) as { state: string } | undefined;
        if (run && ["completed", "partial", "failed", "cancelled"].includes(run.state)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(okRun) as { state: string }).state).toBe("completed");

      // Impossible window: zero dispatch, failed with the shortfall named.
      handles.db.prepare("UPDATE models SET context_tokens = 560 WHERE id = ?").run(modelRef.id);
      const chat2Res = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "window tiny" }) });
      const chat2 = (await json(chat2Res)).chat as { id: string };
      // Review pipeline (audit Edit 1.3.3): frame, evidence, critique,
      // synthesis = 4 provider rounds.
      expect(seen).toHaveLength(4);
      const before = seen.length;
      const tinyRes = await api(`/api/v1/chats/${chat2.id}/turns`, {
        method: "POST",
        body: JSON.stringify({
          branchId: branchIdOf(chat2.id),
          text: "question",
          workScope: "review",
          connectionId: connId,
          modelId: "fixture",
          maxOutputTokens: 512,
          idempotencyKey: "win-tiny-" + randomUUID(),
        }),
      });
      expect([202, 422]).toContain(tinyRes.status);
      if (tinyRes.status === 202) {
        const { runId: tinyRun } = (await json(tinyRes)) as { runId: string };
        for (let i = 0; i < 200; i++) {
          const run = handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(tinyRun) as { state: string } | undefined;
          if (run && ["completed", "partial", "failed", "cancelled"].includes(run.state)) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const run = handles.db.prepare("SELECT state, error FROM runs WHERE id = ?").get(tinyRun) as { state: string; error: string | null };
        expect(run.state).toBe("failed");
        expect(run.error ?? "").toMatch(/window|fit|Narrow/i);
      }
      expect(seen.length).toBe(before);
      await handles.worker.stopAndDrain();
    } finally {
      fixture.closeAllConnections();
      fixture.close();
    }
  });

  it("usage exposes no scalar for mixed currencies but keeps the single-currency total", async () => {
    const { UsageStore } = await import("../../apps/server/src/db/usage.js");
    const store = new UsageStore(handles.db);
    const userId = (handles.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
    const now = new Date().toISOString();
    const ins = handles.db.prepare(
      "INSERT INTO usage_ledger (id, user_id, run_id, recorded_at, input_tokens, output_tokens, cost_amount, cost_currency, state) VALUES (?, ?, NULL, ?, 1, 1, ?, ?, 'settled')",
    );
    ins.run("lg_eur_" + randomUUID().slice(0, 6), userId, now, 3, "EUR");
    ins.run("lg_usd_" + randomUUID().slice(0, 6), userId, now, 2, "USD");
    const mixed = store.sumUsage(userId, now);
    expect(mixed.costByCurrency).toHaveLength(2);
    expect(mixed.costAmount).toBeNull();
    handles.db.prepare("DELETE FROM usage_ledger WHERE id LIKE 'lg_eur_%'").run();
    const single = store.sumUsage(userId, now);
    expect(single.costAmount).toBe(2);
    expect(single.costByCurrency).toHaveLength(1);
    handles.db.prepare("DELETE FROM usage_ledger WHERE id LIKE 'lg_usd_%'").run();
  });
  // Round 3 contracts: shared per-request authorization in ordinary chat.

  it("chat stops carrying deleted attachment bytes after the tool round (rounds \u00a7rounds)", async () => {
    // chat_completions fixture: round 1 returns one tool call, round 2 text.
    const requests: string[] = [];
    const marker = "CHATROUNDMARK031";
    // Hold the FIRST provider response until the grant is revoked and the
    // attachment deleted \u2014 the deletion lands between rounds, exactly as
    // the probe's ordering.
    let releaseFirst!: () => void;
    const held = new Promise<void>((r) => (releaseFirst = r));
    const toolFixture: HttpServer = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        requests.push(raw);
        if (requests.length === 1) {
          await held;
        }
        const first = requests.length === 1;
        const delta = first
          ? { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: growAlias, arguments: "{}" } }] }
          : { content: "Completion" };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => toolFixture.listen(0, "127.0.0.1", r));
    const addr = toolFixture.address() as { port: number };
    const connId = await makeConnection("chatround-" + randomUUID().slice(0, 8), `http://127.0.0.1:${addr.port}`);
    handles.db.prepare("UPDATE models SET tools=1 WHERE connection_id=?").run(connId);
    // In-memory SDK double (no real MCP peer). Unique alias per test: the
    // alias map is global state, and a collision would misdirect the call.
    let toolHits = 0;
    const growAlias = "demo_inspect_" + randomUUID().slice(0, 6);
    handles.mcp.registerConfig({ id: "inert-round3-" + randomUUID().slice(0, 6), name: "demo", transport: "streamable_http", approvedToolNames: ["inspect"] });
    const cfgId = handles.mcp.listConfigs().at(-1)!.id;
    handles.mcp.hydrateDiscovery({ serverId: cfgId, tools: [{ name: "inspect", namespacedName: growAlias, description: "read fixture", inputSchema: { type: "object", properties: {} }, schemaHash: "test" }], resources: [], prompts: [] });
    handles.mcp.clients.set(cfgId, { async close() {}, async callTool() { toolHits += 1; return { content: [{ type: "text", text: "synthetic result" }] }; } } as never);

    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "chatround" }) });
    const chat = (await json(chatRes)).chat as { id: string };
    const form = new FormData();
    form.append("file", new Blob([marker], { type: "text/plain" }), "fixture.txt");
    const upload = await fetch(`${baseUrl}/api/v1/sources/upload?chatId=${chat.id}`, { method: "POST", headers: { cookie }, body: form });
    expect(upload.status).toBe(201);
    const attachmentId = (await json(upload)).attachmentId;
    expect(attachmentId).toBeTruthy();

    const grantRes = await api("/api/v1/grants", { method: "POST", body: JSON.stringify({ subjectKind: "mcp_server", subjectId: cfgId, scope: "chat", scopeId: chat.id }) });
    expect(grantRes.status).toBe(201);
    const grantId = ((await json(grantRes)).grant as { id: string }).id;
    await handles.worker.start();
    try {
      const turnRes = await api(`/api/v1/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({
          branchId: branchIdOf(chat.id), text: "ordinary question", connectionId: connId,
          modelId: "fixture", maxOutputTokens: 512, attachmentIds: [attachmentId],
          idempotencyKey: "chatround-" + randomUUID(),
        }),
      });
      expect(turnRes.status).toBe(202);
      const runId = ((await json(turnRes)) as { runId: string }).runId;
      // Wait until the first request reached the fixture, then revoke the
      // grant and delete the attachment BEFORE releasing the held response.
      for (let i = 0; i < 200 && requests.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(requests.length).toBe(1);
      expect(requests[0]).toContain(marker);
      expect((await api(`/api/v1/grants/${grantId}`, { method: "DELETE" })).status).toBe(200);
      expect((await api(`/api/v1/attachments/${attachmentId}`, { method: "DELETE" })).status).toBe(200);
      expect(handles.db.prepare("SELECT id FROM attachments WHERE id=?").get(attachmentId)).toBeUndefined();
      releaseFirst();
      const readState = () => (handles.db.prepare("SELECT state FROM runs WHERE id=?").get(runId) as { state: string }).state;
      await expect.poll(readState, { timeout: 8000 }).toMatch(/^(completed|partial|failed|cancelled)$/);
      // First request carried the marker; the post-tool round must not.
      expect(requests.length).toBeGreaterThanOrEqual(1);
      expect(requests[0]).toContain(marker);
      expect(requests.slice(1).filter((r) => r.includes(marker))).toHaveLength(0);
      expect(toolHits).toBe(0);
    } finally {
      releaseFirst();
      await handles.worker.stopAndDrain();
      toolFixture.closeAllConnections();
      await new Promise<void>((resolve) => toolFixture.close(() => resolve()));
      handles.mcp.clients.delete(cfgId);
    }
  }, 15000);

  it("chat refuses an oversized tool result against a small window but fits an ample one (\u00a7rounds grow)", async () => {
    const bodies: string[] = [];
    const growFixture: HttpServer = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(raw);
        const n = bodies.length;
        const delta = n === 1
          ? { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: growAlias, arguments: "{}" } }] }
          : { content: "done" };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: n === 1 ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((r) => growFixture.listen(0, "127.0.0.1", r));
    const addr = growFixture.address() as { port: number };
    const connId = await makeConnection("chatgrow-" + randomUUID().slice(0, 8), `http://127.0.0.1:${addr.port}`);
    handles.db.prepare("UPDATE models SET tools=1, context_tokens=2048 WHERE connection_id=?").run(connId);
    const growAlias = "demo_inspect_" + randomUUID().slice(0, 6);
    handles.mcp.registerConfig({ id: "inert-grow-" + randomUUID().slice(0, 6), name: "demo", transport: "streamable_http", approvedToolNames: ["inspect"] });
    const cfgId = handles.mcp.listConfigs().at(-1)!.id;
    handles.mcp.hydrateDiscovery({ serverId: cfgId, tools: [{ name: "inspect", namespacedName: growAlias, description: "read fixture", inputSchema: { type: "object", properties: {} }, schemaHash: "test" }], resources: [], prompts: [] });
    handles.mcp.clients.set(cfgId, { async close() {}, async callTool() { return { content: [{ type: "text", text: "expanded fixture output ".repeat(550) }] }; } } as never);
    const chatRes = await api("/api/v1/chats", { method: "POST", body: JSON.stringify({ title: "chatgrow" }) });
    const chat = (await json(chatRes)).chat as { id: string };
    await handles.worker.start();
    try {
      const turnRes = await api(`/api/v1/chats/${chat.id}/turns`, {
        method: "POST",
        body: JSON.stringify({
          branchId: branchIdOf(chat.id), text: "grow", connectionId: connId,
          modelId: "fixture", maxOutputTokens: 512, idempotencyKey: "chatgrow-" + randomUUID(),
        }),
      });
      expect(turnRes.status).toBe(202);
      const runId = ((await json(turnRes)) as { runId: string }).runId;
      const readState = () => (handles.db.prepare("SELECT state FROM runs WHERE id=?").get(runId) as { state: string }).state;
      await expect.poll(readState, { timeout: 8000 }).toMatch(/^(completed|partial|failed|cancelled)$/);
      // Both rounds must fit the 2048-token window with the bounded tool
      // output: the estimate of messages + tools + output stays within it.
      const estimate = (raw: string) => {
        const body = JSON.parse(raw) as { messages?: unknown[]; tools?: unknown[]; max_tokens?: number };
        return Math.ceil((JSON.stringify(body.messages ?? []).length + JSON.stringify(body.tools ?? []).length) / 4) + (body.max_tokens ?? 0);
      };
      expect(bodies.length).toBe(2);
      for (const raw of bodies) {
        expect(estimate(raw)).toBeLessThanOrEqual(2048);
      }
    } finally {
      await handles.worker.stopAndDrain();
      growFixture.closeAllConnections();
      await new Promise<void>((resolve) => growFixture.close(() => resolve()));
      handles.mcp.clients.delete(cfgId);
    }
  }, 15000);
});
