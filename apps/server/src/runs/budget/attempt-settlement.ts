/** Attempt settlement (G-6): post-dispatch attempt/ledger state transitions.
 * Extracted verbatim from dispatch-attempt.ts; re-exported there so all
 * callers and suites are unchanged. Each function keeps its own atomic
 * transaction — none is split across modules. */
import type Database from "better-sqlite3";
import { TERMINAL_STATES, type AttemptUsage, type RunConsumed } from "./types.js";
import { usageComplete } from "./budget-reservation.js";
import { Repository } from "../../db/repository.js";
import { computeCost, parsePricing } from "../pricing.js";

export function markAttemptDispatched(db: Database.Database, attemptId: string, nowMs = Date.now()): void {
  db.prepare("UPDATE attempts SET state = 'dispatched', dispatched_at = ? WHERE id = ? AND state = 'reserved'").run(
    new Date(nowMs).toISOString(),
    attemptId,
  );
}
export function cancelPreDispatchAttempt(db: Database.Database, attemptId: string): boolean {
  const tx = db.transaction(() => {
    const row = db
      .prepare("SELECT run_id, root_run_id, state FROM attempts WHERE id = ?")
      .get(attemptId) as { run_id: string; root_run_id: string | null; state: string } | undefined;
    if (!row || row.state !== "reserved") return false;
    db.prepare("UPDATE attempts SET state = 'cancelled' WHERE id = ?").run(attemptId);
    // Refund: an unsent reservation releases its ledger hold too.
    db.prepare("UPDATE usage_ledger SET state = 'cancelled', resolved_at = ?, reason = 'pre-dispatch-refund' WHERE attempt_id = ?").run(
      new Date().toISOString(),
      attemptId,
    );
    const rootId = row.root_run_id ?? row.run_id;
    const root = db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(rootId) as { consumed_json: string } | undefined;
    if (root) {
      const consumed = JSON.parse(root.consumed_json) as RunConsumed;
      consumed.modelCalls = Math.max(0, consumed.modelCalls - 1);
      db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(consumed), rootId);
    }
    return true;
  });
  return tx();
}
export function settleAttemptReceipt(
  db: Database.Database,
  params: {
    attemptId: string;
    executingRunId: string;
    rootRunId: string;
    userId: string;
    connectionId: string | null;
    modelId: string | null;
    finishReason: string | null;
    usage: AttemptUsage | null;
    nowMs?: number;
  },
): void {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const repo = new Repository(db);

  const tx = db.transaction(() => {
    const existing = db
      .prepare("SELECT state FROM attempts WHERE id = ?")
      .get(params.attemptId) as { state: string } | undefined;
    if (!existing || existing.state === "received") return; // idempotent: never double-settle

    // Cost priority: provider-reported cost wins; otherwise compute from the
    // pricing snapshot RESERVED for this attempt (round-3 P0 §2) — the price
    // version the spend cap admitted, never a later catalog change. Only
    // when the hold carries no snapshot (legacy rows, direct calls) fall
    // back to the current catalog row. No pricing → 'unknown' (never invent).
    let costRemainderMicros = 0;
    let effectiveCost = params.usage?.cost ?? null;
    // Shared completeness rule (round-4 review P1): absent input/output
    // counters are UNKNOWN, not zero. Only a complete receipt settles the
    // full bill; a partial one records its observed portion and leaves the
    // reserved hold in place for the unresolved remainder.
    const complete = usageComplete(params.usage);
    if (!effectiveCost && params.usage && complete) {
      // RESERVED SNAPSHOT (round-3 P0 §2): the exact pricing JSON the cap
      // admitted at reservation. A rate change between reservation and
      // settlement prices the receipt from the snapshot — the amount charged
      // is always the amount the cap admitted, at the version recorded then.
      const holdRow = db
        .prepare("SELECT reserved_pricing_json, reserved_cost_currency FROM usage_ledger WHERE attempt_id = ? AND reserved_pricing_json IS NOT NULL")
        .get(params.attemptId) as { reserved_pricing_json: string; reserved_cost_currency: string } | undefined;
      let pricing: ReturnType<typeof parsePricing> = null;
      if (holdRow) {
        pricing = parsePricing(holdRow.reserved_pricing_json);
      } else if (params.connectionId && params.modelId) {
        // Legacy rows / direct calls without a hold snapshot: current catalog.
        const modelRow = db
          .prepare("SELECT pricing_json FROM models WHERE connection_id = ? AND model_id = ?")
          .get(params.connectionId, params.modelId) as { pricing_json: string | null } | undefined;
        pricing = parsePricing(modelRow?.pricing_json);
      }
      const computed = computeCost(pricing, params.usage);
      costRemainderMicros = computed?.remainderMicros ?? 0;
      if (computed) effectiveCost = { amount: computed.amount, currency: computed.currency, priceVersion: computed.priceVersion };
    }
    const costStatus = effectiveCost ? "reported" : !params.usage ? "unknown" : complete ? "unknown" : "partial";
    db.prepare(
      `UPDATE attempts
       SET state = 'received', received_at = ?, usage_json = ?, finish_reason = ?, outcome_unknown = 0, cost_status = ?
       WHERE id = ?`,
    ).run(
      nowIso,
      params.usage ? JSON.stringify(params.usage) : null,
      params.finishReason ?? null,
      costStatus,
      params.attemptId,
    );

    // Durable accounting (audit holds): reconcile this attempt's ledger
    // hold. With reported usage, close the hold as a settled (zero-reserve)
    // row — the real charge lands in recordUsage below. Without usage the
    // hold stays OPEN with the reserved amounts; deleting the run/chat can
    // never erase it (unique attempt_id keeps reconciliation single).
    if (params.usage && complete) {
      // Money reconciliation (round-3 P0 §2): the settled charge replaces
      // the hold ONCE — but ONLY for a COMPLETE receipt. With reported cost
      // the real charge lands in recordUsage below and the hold releases to
      // zero reserve. Without provider-reported cost the reserved price
      // snapshot (already admitted against the cap) becomes the settled
      // amount — a rate change mid-flight can never convert a 17-unit
      // settlement into 1,700. Unpriced holds keep their reserved amounts
      // as an explicit liability.
      const wasHold = db
        .prepare("SELECT reserved_cost_amount, reserved_cost_currency, reserved_price_version, reserved_total_tokens FROM usage_ledger WHERE attempt_id = ? AND state IN ('hold','uncertain')")
        .get(params.attemptId) as
        | { reserved_cost_amount: number | null; reserved_cost_currency: string | null; reserved_price_version: string | null; reserved_total_tokens: number | null }
        | undefined;
      if (effectiveCost) {
        db.prepare(
          `UPDATE usage_ledger SET state = 'settled', resolved_at = ?, reason = 'usage-reported',
             settled_total_tokens = 0, reserved_total_tokens = 0,
             settled_cost_amount = ?, reserved_cost_amount = NULL, reserved_cost_currency = NULL, reserved_price_version = NULL
           WHERE attempt_id = ? AND state IN ('hold','uncertain')`,
        ).run(nowIso, effectiveCost.amount, params.attemptId);
      } else if (wasHold) {
        db.prepare(
          `UPDATE usage_ledger SET state = 'hold', resolved_at = NULL, reason = 'usage-missing-at-settlement',
             settled_total_tokens = 0, reserved_total_tokens = 0,
             reserved_cost_amount = ?, reserved_cost_currency = ?, reserved_price_version = ?
           WHERE attempt_id = ? AND state IN ('hold','uncertain')`,
        ).run(
          wasHold.reserved_cost_amount,
          wasHold.reserved_cost_currency ?? null,
          wasHold.reserved_price_version ?? null,
          params.attemptId,
        );
      }
    } else {
      // No usage at all, or a PARTIAL receipt: the hold stays open with its
      // reserved money AND token counts (token exposure is independent of
      // money and is never released by an incomplete bill).
      const holdReason = params.usage ? 'usage-partial-at-settlement' : 'usage-missing-at-settlement';
      db.prepare(
        `UPDATE usage_ledger SET state = 'hold', resolved_at = NULL, reason = ?,
           reserved_total_tokens = MAX(COALESCE(reserved_total_tokens, 0),
             (SELECT COALESCE(reserved_input_tokens + reserved_output_tokens, 0) FROM attempts WHERE id = ?))
         WHERE attempt_id = ?`,
      ).run(holdReason, params.attemptId, params.attemptId);
    }

    if (params.usage) {
      // Observed counters only: absent = 0 for the RECORDED portion (the
      // ledger row must reflect what was actually seen; the unresolved
      // remainder lives in the retained hold above, not in this row).
      const inputTokens = params.usage.inputTokens ?? 0;
      const outputTokens = params.usage.outputTokens ?? 0;
      const reasoningTokens = params.usage.reasoningTokens ?? 0;

      const rootRow = db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(params.rootRunId) as { consumed_json: string } | undefined;
      if (rootRow) {
        const consumed = JSON.parse(rootRow.consumed_json) as RunConsumed;
        consumed.inputTokens += inputTokens;
        consumed.outputTokens += outputTokens;
        db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(consumed), params.rootRunId);
      }
      if (params.executingRunId !== params.rootRunId) {
        const childRow = db.prepare("SELECT consumed_json FROM runs WHERE id = ?").get(params.executingRunId) as { consumed_json: string } | undefined;
        if (childRow) {
          const childConsumed = JSON.parse(childRow.consumed_json) as RunConsumed;
          childConsumed.inputTokens += inputTokens;
          childConsumed.outputTokens += outputTokens;
          db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(childConsumed), params.executingRunId);
        }
      }

      // Single usage_ledger charge attributed to the executing run.
      repo.usage.recordUsage({
        userId: params.userId,
        runId: params.executingRunId,
        connectionId: params.connectionId,
        modelId: params.modelId,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedInputTokens: params.usage.cachedInputTokens ?? null,
        cacheWriteInputTokens: params.usage.cacheWriteInputTokens ?? null,
        costRemainderMicros,
        costAmount: effectiveCost?.amount ?? null,
        costCurrency: effectiveCost?.currency ?? null,
        priceVersion: effectiveCost?.priceVersion ?? null,
      });

      repo.runs.appendEventAuto(params.rootRunId, "usage", {
        usage: params.usage,
        attemptId: params.attemptId,
        runId: params.executingRunId,
      });
    }
  });
  tx();
}
export function markAttemptUncertain(db: Database.Database, attemptId: string, error?: string): void {
  // ONE transaction: the attempt flip and its ledger hold must move
  // together — a hold left in 'hold' while the attempt is 'uncertain'
  // double-counts (both legs of the anti-join) and a ledger left behind
  // after a crash misstates exposure.
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE attempts SET state = 'uncertain', outcome_unknown = 1, error = ?
       WHERE id = ? AND state IN ('reserved', 'dispatched')`,
    ).run(error ? error.slice(0, 500) : null, attemptId);
    db.prepare(
      `UPDATE usage_ledger SET state = 'uncertain' WHERE attempt_id = ? AND state = 'hold'`,
    ).run(attemptId);
  });
  tx();
}
