import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { reserveModelAttempt, markAttemptUncertain } from "../../apps/server/src/runs/dispatch-attempt.js";
import { Repository } from "../../apps/server/src/db/repository.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * P0-2 accounting regressions:
 * - Schedule monetary holds carry run_id (per-schedule cap sees its own holds).
 * - Daily token cap counts 'uncertain' holds (not just 'hold').
 * - markAttemptUncertain moves the ledger hold to 'uncertain' atomically.
 * - Operator reconciliation PRESERVES token liability (settled_total_tokens
 *   stays enforceable against the daily cap).
 * - Normal settlement does not double-count (usage row + zeroed hold).
 */

let handles: ServerHandles;
let baseUrl = "";
let cookie = "";
let tmpDir = "";

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-acct-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "accounting-test-key-32bytes-exact!!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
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
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeRun(budget: Record<string, unknown>): { runId: string; rootRunId: string } {
  const repo = new Repository(handles.db);
  const chat = repo.conversations.createChat("acct-" + Math.random(), null, { temporary: false });
  const branch = repo.conversations.listBranches(chat.id)[0]!;
  const run = repo.runs.createRun({
    chatId: chat.id,
    branchId: branch.id,
    parentMessageId: null,
    workScope: "chat",
    connectionId: null,
    modelId: null,
    budget: budget as never,
    frozenInput: { text: "acct" },
  });
  return { runId: run.id, rootRunId: run.id };
}

const ledgerRows = (sql: string, ...params: unknown[]) => handles.db.prepare(sql).all(...params);

describe("P0-2 accounting holds", () => {
  it("schedule hold insert carries run_id so per-schedule cap sees its own holds", () => {
    // No schedule cost cap here — the cap path requires catalog pricing.
    // The run_id fix is what makes the cap's tree-scoped held query match
    // the hold; asserted directly against the ledger row below.
    const { runId } = makeRun({ maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000 });
    const r = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: runId, requestedMaxOutputTokens: 5 });
    expect(r.ok).toBe(true);
    const attemptId0 = (handles.db.prepare("SELECT id FROM attempts WHERE run_id = ?").get(runId) as { id: string }).id;
    const rows = ledgerRows("SELECT run_id FROM usage_ledger WHERE attempt_id = ?", attemptId0) as Array<{ run_id: string }>;
    expect(rows.length).toBe(1);
    expect(rows[0]!.run_id).toBe(runId);
    // The per-schedule cap query must now FIND this hold (the old insert
    // left run_id NULL and the tree-scoped held query matched zero rows).
    // reserved_cost_amount is NULL without catalog pricing, so assert the
    // ROW is tree-visible — that membership is what the cap query needs.
    const heldRows = handles.db
      .prepare(
        `SELECT COUNT(*) AS n FROM usage_ledger
         WHERE state IN ('hold','uncertain') AND run_id = ?`,
      )
      .get(runId) as { n: number };
    expect(heldRows.n).toBe(1);
  });

  it("markAttemptUncertain flips both attempt and ledger hold in one transaction", () => {
    const { runId } = makeRun({ maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000 });
    const r = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: runId, requestedMaxOutputTokens: 5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const attemptId = (handles.db.prepare("SELECT id FROM attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string }).id;
    const before = handles.db.prepare("SELECT state FROM usage_ledger WHERE attempt_id = ?").get(attemptId) as { state: string };
    expect(before.state).toBe("hold");
    markAttemptUncertain(handles.db, attemptId, "provider reset");
    const after = handles.db.prepare("SELECT state FROM usage_ledger WHERE attempt_id = ?").get(attemptId) as { state: string };
    const attempt = handles.db.prepare("SELECT state FROM attempts WHERE id = ?").get(attemptId) as { state: string };
    expect(attempt.state).toBe("uncertain");
    expect(after.state).toBe("uncertain");
  });

  it("daily token cap counts uncertain holds; reconciled liabilities stay enforceable; normal settlement does not double-count", async () => {
    const repo = new Repository(handles.db);
    const owner = repo.owner ?? handles.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string };
    const userId = (handles.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string }).id;
    // Cap: 1000 tokens/day.
    handles.db.prepare("UPDATE settings SET usage_cap_tokens_per_day = 1000 WHERE user_id = ?").run(userId);

    const { runId } = makeRun({ maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000 });
    const r = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: runId, requestedMaxOutputTokens: 600 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const attemptId = (handles.db.prepare("SELECT id FROM attempts WHERE run_id = ? ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string }).id;

    // Admission check: reserve 600 held. A second 600 must be refused.
    const { runId: run2 } = makeRun({ maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000 });
    const r2 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run2, requestedMaxOutputTokens: 600 });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("daily_cap_exceeded");

    // Mark the first attempt uncertain: its hold must STILL count.
    markAttemptUncertain(handles.db, attemptId, "crash");
    const { runId: run3 } = makeRun({ maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000 });
    const r3 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run3, requestedMaxOutputTokens: 600 });
    expect(r3.ok).toBe(false); // 600 uncertain + 600 projected > 1000

    // Reconcile the uncertain hold: token liability is PRESERVED (the old
    // reconcile zeroed input/output and the daily sum silently dropped it).
    const res = await handles.app.inject({
      method: "POST",
      url: `/api/v1/usage/liabilities/${attemptId}/resolve`,
      headers: { cookie },
      payload: { resolution: "reconciled", note: "audit" },
    });
    expect(res.statusCode).toBe(200);
    const reconciled = handles.db.prepare("SELECT state, settled_total_tokens, input_tokens, output_tokens FROM usage_ledger WHERE attempt_id = ?").get(attemptId) as
      { state: string; settled_total_tokens: number | null; input_tokens: number; output_tokens: number };
    expect(reconciled.state).toBe("settled");
    expect(reconciled.settled_total_tokens).toBeGreaterThan(0);

    // A fresh 600 reservation must STILL be refused (600 reconciled counted).
    const { runId: run4 } = makeRun({ maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000 });
    const r4 = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: run4, requestedMaxOutputTokens: 600 });
    expect(r4.ok).toBe(false);

    // Normal settlement double-count guard: a usage row with input+output
    // tokens plus its zeroed hold must count ONCE. Simulate: write a usage
    // row (300 tokens) and a settled hold with settled_total_tokens = 0.
    handles.db.prepare(
      `INSERT INTO usage_ledger (id, user_id, input_tokens, output_tokens, recorded_at) VALUES ('usage-row-x', ?, 200, 100, ?)`,
    ).run(userId, new Date().toISOString());
    handles.db.prepare(
      `INSERT INTO usage_ledger (id, user_id, attempt_id, state, reserved_total_tokens, settled_total_tokens, recorded_at)
       VALUES ('hold-row-x', ?, 'att-x', 'settled', 0, 0, ?)`,
    ).run(userId, new Date().toISOString());
    const counted = handles.db
      .prepare(
        `SELECT COALESCE(SUM(
           CASE WHEN attempt_id IS NOT NULL AND state = 'settled' THEN COALESCE(settled_total_tokens, 0)
                ELSE input_tokens + output_tokens END), 0) AS n
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?`,
      )
      .get(userId, new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString()) as { n: number };
    // 600 (reconciled) + 300 (usage row) + 0 (zeroed hold) — counted once.
    expect(counted.n).toBe(600 + 300);
    void owner; void repo;
  });

  it("schedule cost cap: currency mismatch fails closed, matching currency dispatches", () => {
    const repo = new Repository(handles.db);
    const userId = (handles.db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string }).id;
    const connId = `conn-cap-${Date.now()}`;
    handles.db.prepare(
      `INSERT INTO connections (id, owner_user_id, kind, name, base_url, model_ids_json, config_revision, enabled, created_at, updated_at)
       VALUES (?, ?, 'chat_completions', 'cap-fixture', 'http://cap-fixture.invalid', '["cap-model"]', 1, 1, ?, ?)`,
    ).run(connId, userId, new Date().toISOString(), new Date().toISOString());
    const modelId = `mdl-cap-${Date.now()}`;
    handles.db.prepare(
      `INSERT INTO models (id, connection_id, model_id, pricing_json) VALUES (?, ?, 'cap-model', ?)`,
    ).run(modelId, connId, JSON.stringify({ inputPerMillion: 1000, outputPerMillion: 2000, currency: "EUR", priceVersion: "v1-cap" }));

    const cappedRun = (capCurrency: string | null) => {
      const chat = repo.conversations.createChat("cap-" + Math.random(), null, { temporary: false });
      const branch = repo.conversations.listBranches(chat.id)[0]!;
      return repo.runs.createRun({
        chatId: chat.id,
        branchId: branch.id,
        parentMessageId: null,
        workScope: "chat",
        connectionId: connId,
        modelId: "cap-model",
        budget: { maxModelCalls: 10, maxToolReads: 0, maxWallClockMs: 60_000, maxCostAmount: 1000, maxCostCurrency: capCurrency } as never,
        frozenInput: { text: "cap" },
      });
    };

    // Matching currency (EUR pricing vs EUR cap): projection (1000 in+out at
    // EUR rates = 3 subunits... well under 1000) must admit.
    const okRun = cappedRun("EUR");
    const ok = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: okRun.id, requestedMaxOutputTokens: 10 });
    expect(ok.ok).toBe(true);

    // Currency mismatch (USD cap vs EUR pricing): fail closed.
    const mismatchRun = cappedRun("USD");
    const mismatch = reserveModelAttempt(handles.db, { resourceDeps: [], executingRunId: mismatchRun.id, requestedMaxOutputTokens: 10 });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toBe("spend_cap_exceeded");
    void userId;
  });
});
