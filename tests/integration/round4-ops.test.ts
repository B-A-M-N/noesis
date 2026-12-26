import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultCache } from "../../apps/server/src/runs/tool-cache.js";
import { openDatabase, runMigrations, MIGRATIONS } from "../../apps/server/src/db/schema.js";
import type Database from "better-sqlite3";

import { createServer } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBackup } from "../../apps/server/src/db/backup-service.js";
import { UsageStore } from "../../apps/server/src/db/usage.js";
import { executeExternalToolCall } from "../../apps/server/src/runs/tools.js";
import { McpClientManager } from "../../packages/sources/src/mcp.js";

import { assembleTurnContext } from "../../apps/server/src/context/assemble-turn.js";
import { applyCompactionSummary } from "../../apps/server/src/context/compaction.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { SourceService } from "@noesis/sources";

const tmps: string[] = [];
afterEach(() => {
  while (tmps.length) rmSync(tmps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "round4-ops-"));
  tmps.push(dir);
  return dir;
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}

// Real MCP Streamable HTTP. Capture credentials and path at arrival. Never
// derive the response from whichever configuration happens to be current.
async function peer() {
  const arrived = gate();
  const release = gate();
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const who = req.url + " " + req.headers.authorization;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const message = JSON.parse(raw);
    if (message.id == null) { res.writeHead(202).end(); return; }
    const reply = (result: unknown) => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    };
    if (message.method === "initialize") {
      reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "local-fixture", version: "1" } });
      return;
    }
    if (message.method !== "tools/call") { res.writeHead(400).end(); return; }
    calls.push(who);
    if (calls.length === 1) { arrived.release(); await release.ready; }
    reply({ content: [{ type: "text", text: who }] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback port");
  return { base: "http://127.0.0.1:" + address.port, calls, arrived, release, server };
}

async function setup() {
  const p = await peer();
  const d = openDatabase(join(tempDir(), "noesis.db")).db;
  runMigrations(d);
  d.exec(`
    INSERT INTO users (id,password_hash,password_salt,created_at,updated_at) VALUES ('u','x','y','2026','2026');
    INSERT INTO chats (id,title,created_at,updated_at) VALUES ('ch','t','2026','2026');
    INSERT INTO branches (id,chat_id,created_at) VALUES ('br','ch','2026');
  `);
  const mcp = new McpClientManager();
  const cache = new ToolResultCache();
  const baseRegister = mcp.registerConfig.bind(mcp);
  mcp.registerConfig = (config) => { cache.invalidateServer(config.id); baseRegister(config); };
  mcp.authorizeCall = () => true;
  const register = (path: string, token: string, schemaHash = "v1") => {
    mcp.registerConfig({ id: "s", name: "fixture", transport: "streamable_http",
      endpoint: p.base + path, bearerToken: token, approvedToolNames: ["read"] });
    mcp.hydrateDiscovery({ serverId: "s", protocolVersion: null, capabilities: null, toolSchemaHash: schemaHash, tools: [{ serverId: "s", serverName: "fixture", name: "read",
      namespacedName: "fixture_read", description: "read", inputSchema: { type: "object" },
      schemaHash, approved: true, annotations: { readOnlyHint: true } }], resources: [], prompts: [] });
  };
  register("/a", "test-a");
  let index = 0;
  const read = (signal = new AbortController().signal) => {
    const runId = "r-" + (++index);
    d.prepare(`INSERT INTO runs (id,chat_id,branch_id,state,work_scope,created_at,budget_json,consumed_json)
       VALUES (?,'ch','br','running','chat','2026',?,?)`)
      .run(runId, JSON.stringify({maxToolReads: 5}), JSON.stringify({toolReads: 0}));
    const entry = { alias: "fixture_read", serverId: "s", toolName: "read", inputSchema: { type: "object" } };
    return executeExternalToolCall({ db: d, mcp, rootRunId: runId, callId: "call-" + index,
      rawName: "fixture_read", runId, userId: "u", rawArgs: "{}", signal,
      aliasMap: new Map([["fixture_read", entry]]), toolCache: cache });
  };
  async function close() {
    p.release.release();
    await mcp.disconnectAll();
    p.server.close();
    p.server.closeAllConnections();
    d.close();
  }
  return { ...p, cache, read, close, register };
}

describe("MCP reads over loopback", () => {
  it.each([0, 1])("cancelling reader %i detaches only that reader while the peer is held", async (index) => {
    const h = await setup();
    try {
      const cs = [new AbortController(), new AbortController()];
      const done = [false, false];
      const reads = cs.map((c, i) => h.read(c.signal).finally(() => { done[i] = true; }));
      await h.arrived.ready;
      cs[index]!.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const early = [...done];
      h.release.release();
      const outputs = await Promise.all(reads);
      expect(early[index]).toBe(true);
      expect(early[1 - index]).toBe(false);
      expect(outputs[index]!.ok).toBe(false);
      expect(outputs[index]!.content).not.toContain("test-a");
      expect(outputs[1 - index]!.content).toBe("/a Bearer test-a");
      expect((await h.read()).content).toBe("/a Bearer test-a");
      expect(h.calls).toEqual(["/a Bearer test-a"]);
    } finally { await h.close(); }
  });

  it.each([
    ["endpoint", "/b", "test-a"],
    ["credential", "/a", "test-b"],
  ])("rotates %s while five subscribers are awaiting a held HTTP response", async (_, path, token) => {
    const h = await setup();
    try {
      const old = Array.from({ length: 5 }, () => h.read());
      await h.arrived.ready;
      expect(h.calls).toEqual(["/a Bearer test-a"]);
      h.register(path, token);
      const late = await h.read();
      const expected = path + " Bearer " + token;
      expect(late.content).toBe(expected);
      h.release.release();
      for (const out of await Promise.all(old)) {
        expect(out.ok).toBe(false);
        expect(out.content).not.toContain("/a Bearer test-a");
      }
      expect((await h.read()).content).toBe(expected);
      expect(h.calls).toEqual(["/a Bearer test-a", expected]);
      expect(h.cache.get("u","s","read","{}")?.content).toBe(expected);
      h.register(path, token, "v2");
      expect(h.cache.get("u","s","read","{}")).toBeNull();
      expect((await h.read()).content).toBe(expected);
      expect(h.calls).toHaveLength(3);
    } finally { await h.close(); }
  });

  it("the last subscriber cancels the read and a late completion cannot replace a newer hit", async () => {
    const cache = new ToolResultCache();
    const key = ["u","s","read","{}"] as const;
    const a = new AbortController(), b = new AbortController();
    const release = gate();
    let shared: AbortSignal | undefined;
    const result = (content: string) => ({ content, structuredContent: null, isError: false });
    const first = cache.dedupe(...key, async (s) => {
      shared = s;
      await release.ready;
      return result("late");
    }, undefined, a.signal);
    const second = cache.dedupe(...key, async () => { throw Error("duplicate"); }, undefined, b.signal);
    a.abort();
    expect(shared?.aborted).toBe(false);
    b.abort();
    expect(shared?.aborted).toBe(true);
    expect((await first).isError).toBe(true);
    expect((await second).isError).toBe(true);
    await cache.dedupe(...key, async () => result("new"));
    release.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cache.get(...key)?.content).toBe("new");
    expect((await cache.dedupe(...key, async () => result("never"), undefined, a.signal)).isError).toBe(true);
  });
});


describe("restore rehearsal — ledger invariants on a disposable copy (round-4 operational)", () => {
  it("restored ledger preserves amounts, distinct currencies, unresolved holds and telemetry NULLs", async () => {
    const dir = tempDir();
    const source = join(dir, "data");
    mkdirSync(source);
    const dbPath = join(source, "noesis.db");
    const db = openDatabase(dbPath);
    runMigrations(db.db);
    const d = db.db as Database.Database;

    d.prepare("INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES ('u','x','y','2026-01-01','2026-01-01')").run();
    d.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('ch','t','2026-01-01','2026-01-01')").run();
    d.prepare("INSERT INTO branches (id, chat_id, created_at) VALUES ('br','ch','2026-01-01')").run();
    d.prepare("INSERT INTO runs (id, chat_id, branch_id, state, work_scope, created_at, budget_json, consumed_json) VALUES ('r','ch','br','completed','chat','2026-01-01','{}','{}')").run();

    // Settled receipts: two currencies (never collapsed), one with
    // measured-zero telemetry, one with absent telemetry.
    const usage = new UsageStore(d);
    usage.recordUsage({ userId: "u", runId: "r", connectionId: "c", modelId: "m1", inputTokens: 16, outputTokens: 1, reasoningTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: null, costAmount: 17, costCurrency: "EUR", priceVersion: "v1" });
    usage.recordUsage({ userId: "u", runId: "r", connectionId: "c", modelId: "m1", inputTokens: 16, outputTokens: 1, reasoningTokens: 0, costAmount: 17, costCurrency: "USD", priceVersion: "v1" });
    // Unresolved money hold: survives restore untouched.
    d.prepare(
      "INSERT INTO usage_ledger (id, user_id, attempt_id, state, reason, recorded_at, reserved_cost_amount, reserved_cost_currency, reserved_price_version, reserved_total_tokens) VALUES ('l-hold','u','att-hold','hold','usage-partial-at-settlement','2026-01-02',595,'USD','fixture',595)",
    ).run();
    d.prepare("INSERT INTO attempts (id, run_id, root_run_id, state, kind, outcome_unknown, created_at, cost_status) VALUES ('att-hold','r','r','uncertain','model_call',1,'2026-01-01','partial')").run();

    const backup = join(dir, "backup");
    const target = join(dir, "restored");
    const created = await createBackup(d, source, backup);
    d.close();
    expect(created.ok).toBe(true);
    const cli = fileURLToPath(new URL("../../apps/server/src/cli/restore.ts", import.meta.url));
    const out = spawnSync(process.execPath, ["--import","tsx",cli,"--path",backup,"--data-dir",target], {encoding:"utf8"});
    expect(out.status, out.stderr).toBe(0);
    const restorePath = join(target, "noesis.db");
    const restored = openDatabase(restorePath);
    const r = restored.db as Database.Database;
    try {
      // Migration state converges: a second run applies zero further migrations.
      const before = r.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
      expect(runMigrations(r).applied).toEqual([]);
      const after = r.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
      expect(after.v).toBe(before.v);

      // Amounts and currencies survive exactly; never summed across currencies.
      const rows = r.prepare("SELECT cost_amount, cost_currency, cached_input_tokens, cache_write_input_tokens FROM usage_ledger WHERE state='settled' ORDER BY cost_currency").all() as Array<{ cost_amount: number; cost_currency: string; cached_input_tokens: number | null; cache_write_input_tokens: number | null }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]!.cost_currency).toBe("EUR");
      expect(rows[0]!.cost_amount).toBe(17);
      expect(rows[1]!.cost_currency).toBe("USD");
      expect(rows[1]!.cost_amount).toBe(17);
      expect(rows[1]!.cache_write_input_tokens).toBeNull();
      expect(r.pragma("foreign_key_check")).toEqual([]);
      const totals = new UsageStore(r).sumUsage("u", "2000");
      expect(totals.costAmount).toBeNull();
      expect(totals.costByCurrency).toHaveLength(2);
      // Measured zero vs absent telemetry stays distinct after restore.
      expect(rows[0]!.cached_input_tokens).toBe(0); // measured zero
      expect(rows[0]!.cache_write_input_tokens).toBeNull(); // absent
      expect(rows[1]!.cached_input_tokens).toBeNull(); // no telemetry frame

      // The unresolved hold keeps its identity, amount and reason.
      const hold = r.prepare("SELECT state, reason, reserved_cost_amount, reserved_cost_currency, reserved_total_tokens FROM usage_ledger WHERE attempt_id='att-hold'").get() as { state: string; reason: string; reserved_cost_amount: number; reserved_cost_currency: string; reserved_total_tokens: number };
      expect(hold.state).toBe("hold");
      expect(hold.reason).toBe("usage-partial-at-settlement");
      expect(hold.reserved_cost_amount).toBe(595);
      expect(hold.reserved_cost_currency).toBe("USD");
      expect(hold.reserved_total_tokens).toBe(595);

      // Unresolved liabilities remain visible to the owner surface.
      const liabilities = new UsageStore(r).unresolvedLiabilities("u");
      expect(liabilities).toHaveLength(1);
      expect(liabilities[0]!.attemptId).toBe("att-hold");

      // SQLite integrity on reopen.
      const integrity = r.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      expect(integrity.integrity_check).toBe("ok");
    } finally {
      restored.db.close();
    }
  });
});

describe("historical telemetry", () => {
  it.each([26, 27])("upgrades version %i and checks actual coverage", (start) => {
    const path = join(tempDir(), "upgrade.db");
    const d = openDatabase(path).db;
    d.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const mig of MIGRATIONS) {
      if (mig.version > start) break;
      mig.up(d);
      d.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(mig.version, new Date().toISOString());
    }
    d.exec("INSERT INTO users (id,password_hash,password_salt,created_at,updated_at) VALUES ('u','x','y','2026','2026')");
    if (start === 26) {
      d.exec("INSERT INTO usage_ledger (id,user_id,input_tokens,recorded_at,state) VALUES ('sample','u',16,'2026','settled')");
    } else {
      // v27 already accepts NULL. An explicit observed zero cannot be erased.
      // Identical zeros copied by historical v27 binaries lack provenance.
      d.exec("INSERT INTO usage_ledger (id,user_id,input_tokens,recorded_at,state,cached_input_tokens,cache_write_input_tokens) VALUES ('sample','u',16,'2026','settled',0,0)");
    }
    d.close();
    const r = openDatabase(path).db;
    try {
      runMigrations(r);
      const value = start === 26 ? null : 0;
      expect(r.prepare("SELECT cached_input_tokens,cache_write_input_tokens FROM usage_ledger WHERE id='sample'").get())
        .toEqual({cached_input_tokens: value, cache_write_input_tokens: value});
      const result = new UsageStore(r).cacheSummary("u", "2025");
      expect(result.telemetryCoverage).toEqual({withTelemetry: start === 26 ? 0 : 1, total: 1});
      expect(result.cacheHitPercent).toBe(value);
      expect(r.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: MIGRATIONS.at(-1)!.version });
      expect(r.pragma("integrity_check", {simple:true})).toBe("ok");
    } finally { r.close(); }
  });
});


it("compaction keeps a raw interior endpoint out of the summary and removes short covered rows before tool expansion", () => {
  // NOTE on windowing semantics: this test runs TWO phases with a shared
  // fixture. Phase 1 (before) needs the tool pair INSIDE the window; phase
  // 2 (after) needs budget omissions so the summary-injection gate opens.
  // Under contiguous suffix packing those phases conflict on ONE fixture
  // (omissions always clip the oldest rows, where the tool pair lives), so
  // phase 2 re-assembles against a LARGER current-request that pushes the
  // oldest retained rows out — the summary then covers them.
  const db = openDatabase(join(tempDir(),"history.db")).db;
  try {
    runMigrations(db);
    db.exec("INSERT INTO chats (id,title,created_at,updated_at) VALUES ('ch','t','2026','2026')");
    db.exec("INSERT INTO branches (id,chat_id,created_at) VALUES ('br','ch','2026')");
    const repo = new Repository(db);
    const sources = new SourceService();
    let head: string | null = null;
    const append = (role: "user" | "assistant", content: string): string => {
      const row = repo.conversations.appendMessage({chatId:"ch",branchId:"br",parentMessageId:head,role,content,status:"complete"});
      head = row.id;
      repo.conversations.setBranchHead("br",head);
      return row.id;
    };
    append("user","short");
    const answer = append("assistant","Done");
    db.prepare("UPDATE messages SET parts_json=? WHERE id=?").run(JSON.stringify([
      {kind:"tool_call",id:"x",name:"read",arguments:{}},
      {kind:"tool_result",callId:"x",content:"covered tool result"},
    ]),answer);
    // The fixture must fit the 12000-token window in FULL — this test
    // exercises compaction, not windowing. (14 markers × 6000 chars ≈ 21kt
    // previously overflowed: contiguity dropped the oldest rows, including
    // the "short" user turn and the assistant turn holding the tool pair,
    // so the tool result was never in the window to expand.) 1500-char
    // markers ≈ 380t each keep all rows inside the window while the
    // summary (4000 S chars) still cannot fit alongside them.
    const ids = Array.from({length:14},(_,i) => append("user","marker-"+i+" "+"x".repeat(1500)));
    // Phase 1: everything fits — the tool pair is on the wire.
    const assemble = () => assembleTurnContext({db,sources},{chatId:"ch",branchId:"br",includeHeadMessageId:head,text:"next",contextTokensOverride:12000});
    const before = assemble();
    const retained = ids.filter(id => before.report.includedMessageIds.includes(id));
    expect(retained.length).toBeGreaterThan(1);
    expect(JSON.stringify(before.messages)).toContain("covered tool result");
    const apply = (id: string) => applyCompactionSummary(db, {chatId:"ch",branchId:"br",summaryText:"summary "+"S".repeat(4000),coversThroughMessageId:id});
    apply(retained[0]!);
    const overlap = assemble();
    expect(overlap.compactionSummary).toBeUndefined();
    expect(overlap.report.omitted.some(o => o.messageId === retained[0])).toBe(false);
    apply(ids[1]!);
    // Phase 2: a larger current-request pushes the oldest rows (short,
    // Done, m0, m1) out of the window — the omissions END on m1, so the
    // ids[1]-covering summary becomes eligible and replaces them. The
    // newest message (head) still fits after the swap.
    const pressured = assembleTurnContext({db,sources},{chatId:"ch",branchId:"br",includeHeadMessageId:head,text:"p "+"y".repeat(8000),contextTokensOverride:12000});
    expect(pressured.compactionSummary?.throughMessageId).toBe(ids[1]);
    // The covered rows (including the tool pair) have left the wire — the
    // summary stands in for them.
    expect(JSON.stringify(pressured.messages)).not.toContain("covered tool result");
    // Report hygiene: omissions are unique, never double-listed with
    // included rows, and the token estimate fits the window with reserves.
    const omittedIds = pressured.report.omitted.map(o => o.messageId);
    expect(new Set(omittedIds).size).toBe(omittedIds.length);
    expect(omittedIds.filter(id => pressured.report.includedMessageIds.includes(id))).toEqual([]);
    expect(pressured.report.tokenEstimate + 4096 + 1024).toBeLessThanOrEqual(12000);
    // Phase-1 assembly (unpressured) still shows the head included.
    expect(before.report.includedMessageIds).toContain(head);
  } finally { db.close(); }
});

it("an in-flight read shares one request and only a subsequent storage hit sets fromCache", async () => {
  const cache = new ToolResultCache();
  const key = ["u","s","read","{}"] as const;
  const held = gate();
  let executions = 0;
  const run = async () => {
    executions++;
    await held.ready;
    return {content:"shared",structuredContent:null,isError:false};
  };
  const a = cache.dedupe(...key, run);
  const b = cache.dedupe(...key, run);
  held.release();
  expect((await a).fromCache).toBe(false);
  expect((await b).fromCache).toBe(false);
  expect((await cache.dedupe(...key, run)).fromCache).toBe(true);
  expect(executions).toBe(1);
});
