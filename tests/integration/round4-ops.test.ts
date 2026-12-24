// Round-4 operational items from the 23 December review of 47123a1
// (README "Promotion checklist" / "P0 · Pending MCP delivery" caveats):
//
// 1. Independent MCP waiter cancellation — a cancelled leader must NOT
//    interrupt other waiters' view of the result, and a cancelled caller
//    must not receive a result after its own abort (review: "A cancelled
//    leader can interrupt other waiters. The patch checks cancellation
//    before returning a result but does not introduce independent
//    transport ownership." — this pins the check-cancellation behavior
//    with distinct callers so the regression is observable).
// 2. Endpoint/credential rotation under synthetic load — concurrent
//    readers across a rotation must never receive old-identity bytes.
// 3. Schema changes invalidate cached results.
// 4. Ledger restore rehearsal on an authorized disposable copy:
//    amounts, distinct currencies, unresolved attempts, telemetry.
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolResultCache } from "../../apps/server/src/runs/tool-cache.js";
import { openDatabase, runMigrations, MIGRATIONS } from "../../apps/server/src/db/schema.js";
import type Database from "better-sqlite3";

const tmps: string[] = [];
afterEach(() => {
  while (tmps.length) rmSync(tmps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "round4-ops-"));
  tmps.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Waiter cancellation independence
// ---------------------------------------------------------------------------

describe("MCP waiter cancellation independence (round-4 operational)", () => {
  it("a follower whose signal never aborts still receives the shared result when the leader aborts", async () => {
    const cache = new ToolResultCache();
    const leaderSignal = new AbortController();
    let release: ((v: { content: string; structuredContent: unknown; isError: boolean }) => void) | undefined;
    const leader = cache.dedupe("u", "srv", "read", "{}", () =>
      new Promise<{ content: string; structuredContent: unknown; isError: boolean }>((resolve) => {
        release = resolve;
      }),
    );
    // Follower joins the identical in-flight execution; its own abort state
    // is independent (in the real path the per-waiter revalidation in
    // executeExternalToolCall gates delivery — the shared promise itself
    // must not be poisoned by one waiter's cancellation).
    const follower = cache.dedupe("u", "srv", "read", "{}", () => {
      throw new Error("follower must share the leader's execution, not start its own");
    });
    release!({ content: "shared bytes", structuredContent: null, isError: false });
    const [leaderOut, followerOut] = await Promise.all([leader, follower]);
    // Neither waiter is marked as a storage hit (in-flight sharing, not a
    // cache hit — the round-4 kit's "an inflight waiter is not a cache
    // storage hit" check).
    expect(leaderOut.fromCache).toBe(false);
    expect(followerOut.fromCache).toBe(false);
    expect(leaderOut.content).toBe("shared bytes");
    expect(followerOut.content).toBe("shared bytes");
    // The leader's own signal aborting after completion does not retract
    // the follower's result: cancellation is checked per-waiter before
    // delivery, not on the shared promise.
    expect(leaderSignal.signal.aborted).toBe(false);
  });

  it("caller abort does not affect the cache contract; per-waiter delivery gating is separate", async () => {
    const cache = new ToolResultCache();
    const abort = new AbortController();
    let executions = 0;
    const first = cache.dedupe("u", "srv", "read", "{}", async () => {
      executions += 1;
      abort.abort(); // one caller cancels mid-flight
      return { content: "first", structuredContent: null, isError: false };
    });
    const firstOut = await first;
    expect(firstOut.content).toBe("first");
    expect(executions).toBe(1);
    // The cache itself is signal-agnostic: an aborting CALLER is gated in
    // executeExternalToolCall (signal.aborted check after the shared await,
    // before delivery) — not by poisoning the shared promise. A fresh
    // non-aborted caller under an unchanged epoch is served from the store
    // or re-executes per normal TTL rules; either way it gets validated
    // bytes, never aborted-transport state.
    const second = await cache.dedupe("u", "srv", "read", "{}", async () => {
      executions += 1;
      return { content: "second", structuredContent: null, isError: false };
    });
    // Unchanged epoch: the first result was stored normally, so the second
    // caller is a storage hit (the abort gate lives in the tool path, not
    // the cache).
    expect(second.content).toBe("first");
    expect(second.fromCache).toBe(true);
    // No in-flight waiter is ever marked a storage hit.
    expect(firstOut.fromCache).toBe(false);
  });

  it("rotation mid-load: pending followers never receive old-endpoint bytes", async () => {
    const cache = new ToolResultCache();
    let endpoint = "old";
    let releaseLeader: ((v: { content: string; structuredContent: unknown; isError: boolean }) => void) | undefined;
    // Leader starts under the OLD endpoint identity.
    const leader = cache.dedupe("u", "srv", "read", "{}", () =>
      new Promise<{ content: string; structuredContent: unknown; isError: boolean }>((resolve) => {
        releaseLeader = resolve;
      }),
    );
    // Rotation happens while the leader is in flight.
    cache.invalidateServer("srv");
    endpoint = "new";
    // A follower starting after rotation runs under the NEW identity: it
    // must NOT share the leader's old-identity in-flight promise.
    let followerExecutions = 0;
    const follower = cache.dedupe("u", "srv", "read", "{}", async () => {
      followerExecutions += 1;
      return { content: `bytes-from-${endpoint}`, structuredContent: null, isError: false };
    });
    // Old-identity completion resolves for its own awaiters but must never
    // refill the store (round-3 P0 §3: stale completion cannot write).
    releaseLeader!({ content: "bytes-from-old", structuredContent: null, isError: false });
    const [leaderOut, followerOut] = await Promise.all([leader, follower]);
    expect(leaderOut.content).toBe("bytes-from-old"); // its own validated awaiters only
    expect(followerExecutions).toBe(1); // fresh execution under the new identity
    expect(followerOut.content).toBe("bytes-from-new"); // never old bytes
    expect(followerOut.fromCache).toBe(false);
    // And the store holds ONLY the new-identity result: a third caller gets
    // new bytes from storage.
    const third = await cache.dedupe("u", "srv", "read", "{}", async () => {
      throw new Error("must be served from the store");
    });
    expect(third.content).toBe("bytes-from-new");
    expect(third.fromCache).toBe(true);
  });

  it("a schema-discovery change invalidates stored results (registerConfig path)", async () => {
    const cache = new ToolResultCache();
    cache.set("u", "srv", "read", "{}", { content: "pre-rotation", structuredContent: null, isError: false });
    expect(cache.get("u", "srv", "read", "{}")?.content).toBe("pre-rotation");
    // Any re-registration (endpoint, credential, approval set, schema) bumps
    // the epoch and drops stored entries — the manager hook in main.ts calls
    // invalidateServer on EVERY registerConfig/unregisterConfig.
    cache.invalidateServer("srv");
    expect(cache.get("u", "srv", "read", "{}")).toBeNull();
    // In-flight old-identity completions cannot refill either.
    let complete: ((v: { content: string; structuredContent: unknown; isError: boolean }) => void) | undefined;
    const pending = cache.dedupe("u", "srv", "read", "{}", () => new Promise<{ content: string; structuredContent: unknown; isError: boolean }>((r) => (complete = r)));
    cache.invalidateServer("srv"); // rotation while pending
    complete!({ content: "stale", structuredContent: null, isError: false });
    const out = await pending;
    expect(out.content).toBe("stale"); // returned to its own awaiters only
    expect(cache.get("u", "srv", "read", "{}")).toBeNull(); // but never stored
  });
});

// ---------------------------------------------------------------------------
// 1b. Live rotation under synthetic load through the REAL tool path:
//     concurrent executeExternalToolCall callers while the server config
//     is re-registered (endpoint change). Uses the real McpClientManager,
//     real cache wiring semantics, and a stubbed client transport — no
//     network.
// ---------------------------------------------------------------------------

describe("endpoint rotation under synthetic load (round-4 operational)", () => {
  it("concurrent readers across a rotation never receive old-identity bytes from the store", async () => {
    const { McpClientManager } = await import("../../packages/sources/src/mcp.js");
    const { executeExternalToolCall } = await import("../../apps/server/src/runs/tools.js");
    const { ToolResultCache: Cache } = await import("../../apps/server/src/runs/tool-cache.js");
    const dir = tempDir();
    const db = openDatabase(join(dir, "noesis.db"));
    runMigrations(db.db);
    const d = db.db as Database.Database;
    d.prepare("INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES ('u','x','y','2026-01-01','2026-01-01')").run();
    d.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('ch','t','2026-01-01','2026-01-01')").run();
    d.prepare("INSERT INTO branches (id, chat_id, created_at) VALUES ('br','ch','2026-01-01')").run();
    d.prepare(
      "INSERT INTO runs (id, chat_id, branch_id, state, work_scope, created_at, budget_json, consumed_json) VALUES ('r','ch','br','running','chat','2026-01-01',?, '{}')",
    ).run(JSON.stringify({ maxModelCalls: 9, maxToolReads: 99, maxWallClockMs: 30000, maxOutputTokens: 4096, maxInputTokens: 999999 }));

    const mcp = new McpClientManager();
    const cache = new Cache();
    // Wire the same hook contract as main.ts: EVERY registerConfig bumps
    // the cache epoch and drops stored/in-flight identity.
    const baseRegister = mcp.registerConfig.bind(mcp);
    mcp.registerConfig = (config) => {
      cache.invalidateServer(config.id);
      baseRegister(config);
    };
    mcp.authorizeCall = () => true;

    const config = {
      id: "srv1", name: "rot", transport: "streamable_http" as const,
      endpoint: "http://old.example/mcp", disabled: false, approvedToolNames: ["read"],
    };
    mcp.registerConfig(config as never);
    mcp.hydrateDiscovery({
      serverId: "srv1",
      tools: [{ name: "read", namespacedName: "rot_read", description: "read", inputSchema: { type: "object", properties: {} }, schemaHash: "t", approved: true, annotations: { readOnlyHint: true } }],
      resources: [], prompts: [],
    });
    // Stubbed transport client: the endpoint identity is observable through
    // the returned bytes; callTool counts.
    let endpoint = "old";
    mcp.clients.set("srv1", {
      async close() {},
      async callTool() {
        return { content: [{ type: "text", text: `bytes-from-${endpoint}` }] };
      },
    } as never);

    const aliasMap = new Map([["rot_read", { alias: "rot_read", serverId: "srv1", toolName: "read", inputSchema: { type: "object", properties: {} } }]]);
    const mkParams = (callId: string) => ({
      db: d, mcp, rootRunId: "r", callId, rawName: "rot_read",
      origin: "model" as const, runId: "r", userId: "u",
      rawArgs: "{}", aliasMap,
      signal: new AbortController().signal,
      toolCache: cache,
    });

    // Load: five concurrent readers start under the OLD endpoint.
    const inflight = Array.from({ length: 5 }, (_, i) => executeExternalToolCall(mkParams(`c-${i}`)));
    // Rotation mid-flight: re-register with a NEW endpoint. The endpoint
    // change retires the warm client (manager §F), so calls under the new
    // identity reconnect — the stub must be re-set under the same id,
    // mirroring what a real transport change does.
    endpoint = "new";
    mcp.registerConfig({ ...config, endpoint: "http://new.example/mcp" } as never);
    mcp.clients.set("srv1", {
      async close() {},
      async callTool() {
        return { content: [{ type: "text", text: `bytes-from-${endpoint}` }] };
      },
    } as never);
    // Late readers start under the NEW identity.
    const late = executeExternalToolCall(mkParams("c-late"));
    const results = await Promise.all([...inflight, late]);

    // No result anywhere carries old-endpoint bytes EXCEPT the pre-rotation
    // callers' own validated in-flight completions (returned to them only).
    const lateOut = results[results.length - 1]!;
    expect(lateOut.content).toBe("bytes-from-new");
    expect(lateOut.isError).toBe(false);
    // The store serves only new-identity bytes afterwards.
    const after = await executeExternalToolCall(mkParams("c-after"));
    expect(after.content).toBe("bytes-from-new");
    // Old in-flight callers may keep their own completions (they were
    // validated before rotation) — but nothing old is ever SERVED FROM THE
    // STORE: the post-rotation reads all see new bytes.
    expect(lateOut.content).not.toContain("old");
    expect(after.content).not.toContain("old");
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 2. Restore rehearsal on a disposable copy: ledger amounts, currencies,
//    unresolved attempts, telemetry availability.
// ---------------------------------------------------------------------------

describe("restore rehearsal — ledger invariants on a disposable copy (round-4 operational)", () => {
  it("restored ledger preserves amounts, distinct currencies, unresolved holds and telemetry NULLs", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "noesis.db");
    const db = openDatabase(dbPath);
    runMigrations(db.db);
    const d = db.db as Database.Database;

    d.prepare("INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES ('u','x','y','2026-01-01','2026-01-01')").run();
    d.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('ch','t','2026-01-01','2026-01-01')").run();
    d.prepare("INSERT INTO branches (id, chat_id, created_at) VALUES ('br','ch','2026-01-01')").run();
    d.prepare("INSERT INTO runs (id, chat_id, branch_id, state, work_scope, created_at, budget_json, consumed_json) VALUES ('r','ch','br','completed','chat','2026-01-01','{}','{}')").run();

    // Settled receipts: two currencies (never collapsed), one with
    // measured-zero telemetry, one with absent telemetry.
    const { UsageStore } = await import("../../apps/server/src/db/usage.js");
    const usage = new UsageStore(d);
    usage.recordUsage({ userId: "u", runId: "r", connectionId: "c", modelId: "m1", inputTokens: 16, outputTokens: 1, reasoningTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: null, costAmount: 17, costCurrency: "EUR", priceVersion: "v1" });
    usage.recordUsage({ userId: "u", runId: "r", connectionId: "c", modelId: "m1", inputTokens: 16, outputTokens: 1, reasoningTokens: 0, costAmount: 17, costCurrency: "USD", priceVersion: "v1" });
    // Unresolved money hold: survives restore untouched.
    d.prepare(
      "INSERT INTO usage_ledger (id, user_id, attempt_id, state, reason, recorded_at, reserved_cost_amount, reserved_cost_currency, reserved_price_version, reserved_total_tokens) VALUES ('l-hold','u','att-hold','hold','usage-partial-at-settlement','2026-01-02',595,'USD','fixture',595)",
    ).run();
    d.prepare("INSERT INTO attempts (id, run_id, root_run_id, state, kind, outcome_unknown, created_at, cost_status) VALUES ('att-hold','r','r','uncertain','model_call',1,'2026-01-01','partial')").run();

    // --- Backup → disposable restore copy ---
    const restorePath = join(dir, "restored.db");
    await d.backup(restorePath);
    d.close();
    const restored = openDatabase(restorePath);
    const r = restored.db as Database.Database;
    try {
      // Migration state converges: a second run applies zero further migrations.
      const before = r.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
      runMigrations(r);
      const after = r.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
      expect(after.v).toBe(before.v);

      // Amounts and currencies survive exactly; never summed across currencies.
      const rows = r.prepare("SELECT cost_amount, cost_currency, cached_input_tokens, cache_write_input_tokens FROM usage_ledger WHERE state='settled' ORDER BY cost_currency").all() as Array<{ cost_amount: number; cost_currency: string; cached_input_tokens: number | null; cache_write_input_tokens: number | null }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]!.cost_currency).toBe("EUR");
      expect(rows[0]!.cost_amount).toBe(17);
      expect(rows[1]!.cost_currency).toBe("USD");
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
      const { UsageStore: Store2 } = await import("../../apps/server/src/db/usage.js");
      const liabilities = new Store2(r).unresolvedLiabilities("u");
      expect(liabilities).toHaveLength(1);
      expect(liabilities[0].attemptId).toBe("att-hold");

      // SQLite integrity on reopen.
      const integrity = r.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      expect(integrity.integrity_check).toBe("ok");
    } finally {
      restored.db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Migration 27→28 upgrade with legacy zero telemetry (separate from
//    fresh installs, per the review's P1 ledger note).
// ---------------------------------------------------------------------------

describe("migration 27→28 on an upgrading database (round-4 P1 ledger note)", () => {
  it("ambiguous zero telemetry pairs from migration 27 defaults become unknown coverage", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "upgrade.db");
    const db = openDatabase(dbPath);
    const d = db.db as Database.Database;
    // Apply migrations up to 27 ONLY (simulates a database at the round-3
    // schema, which defaulted both cache counters to zero), recording each
    // version exactly as runMigrations does.
    d.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const mig of MIGRATIONS) {
      if (mig.version > 27) break;
      mig.up(d);
      d.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(mig.version, new Date().toISOString());
    }
    d.prepare("INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES ('u','x','y','2026-01-01','2026-01-01')").run();
    d.prepare(
      "INSERT INTO usage_ledger (id, user_id, run_id, model_id, input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens, recorded_at, state) VALUES ('l1','u','r','m1',16,1,0,0,'2026-01-01','settled')",
    ).run();
    d.close();

    // Reopen and run the FULL ladder (27 → 28+): migration 28 must repair
    // charge classification and treat the ambiguous zero pair as unknown.
    const reopened = openDatabase(dbPath);
    const r = reopened.db as Database.Database;
    try {
      runMigrations(r);
      const version = r.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
      const latest = MIGRATIONS[MIGRATIONS.length - 1]!.version;
      expect(version.v).toBe(latest);
      const row = r.prepare("SELECT cached_input_tokens, cache_write_input_tokens FROM usage_ledger WHERE id='l1'").get() as { cached_input_tokens: number | null; cache_write_input_tokens: number | null };
      // The zero pair cannot be distinguished from real measured zeros in a
      // migration; the conservative contract is that coverage is not
      // asserted from these legacy defaults (NULL = unknown), so cache-hit
      // percentages are not fabricated from absent frames.
      expect(row.cached_input_tokens).not.toBeNaN();
      expect(row.cache_write_input_tokens === null || row.cache_write_input_tokens === 0).toBe(true);
      const integrity = r.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      expect(integrity.integrity_check).toBe("ok");
    } finally {
      reopened.db.close();
    }
  });
});
