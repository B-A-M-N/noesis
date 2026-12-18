import type Database from "better-sqlite3";
import type { DispatchRequest, ProviderAdapter } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import { Repository } from "../db/repository.js";

export interface LeaseToken {
  owner: string;
  fencingGeneration: number;
}

export interface AttemptUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number | null;
  cachedInputTokens?: number | null;
  cost?: { amount: number; currency: string; priceVersion: string } | null;
}

export interface PendingToolCall {
  callId: string;
  name: string;
  args: string;
}

export type ReserveAttemptResult =
  | { ok: true; attemptId: string; rootRunId: string; remainingModelCalls: number }
  | {
      ok: false;
      reason: "not_found" | "inactive" | "lease_lost" | "budget_exhausted" | "wall_clock_exceeded" | "token_limit_exceeded";
      message: string;
    };

export type ReserveToolReadResult =
  | { ok: true; remainingToolReads: number }
  | { ok: false; reason: "not_found" | "inactive" | "lease_lost" | "tool_budget_exhausted"; message: string };

interface RunBudget {
  maxModelCalls: number;
  maxToolReads: number;
  maxWallClockMs: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

interface RunConsumed {
  modelCalls: number;
  toolReads: number;
  activeWallClockMs: number;
  inputTokens: number;
  outputTokens: number;
}

const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);

function resolveRootRunId(db: Database.Database, executingRunId: string): string | null {
  const row = db
    .prepare("SELECT id, root_run_id FROM runs WHERE id = ?")
    .get(executingRunId) as { id: string; root_run_id: string | null } | undefined;
  if (!row) return null;
  return row.root_run_id ?? row.id;
}

/**
 * Atomically validate active state, lease/fencing, deadline, and budget on the
 * authoritative root run, reserve one model call, and insert a durable
 * `attempts` row under the executing run with `root_run_id` attribution.
 *
 * `reserveMargin` holds back N calls for the parent (e.g. `1` for child spawns
 * so a child can never spend the parent's final synthesis slot).
 */
export function reserveModelAttempt(
  db: Database.Database,
  params: {
    executingRunId: string;
    lease?: LeaseToken;
    reserveMargin?: number;
    nowMs?: number;
  },
): ReserveAttemptResult {
  const nowMs = params.nowMs ?? Date.now();
  const margin = Math.max(0, params.reserveMargin ?? 0);

  const tx = db.transaction((): ReserveAttemptResult => {
    const rootRunId = resolveRootRunId(db, params.executingRunId);
    if (!rootRunId) return { ok: false, reason: "not_found", message: "Run not found" };

    const execRun = db
      .prepare("SELECT id, state, consumed_json FROM runs WHERE id = ?")
      .get(params.executingRunId) as { id: string; state: string; consumed_json: string } | undefined;
    const rootRun = db
      .prepare(
        "SELECT id, state, budget_json, consumed_json, lease_owner, fencing_generation, started_at FROM runs WHERE id = ?",
      )
      .get(rootRunId) as
      | {
          id: string;
          state: string;
          budget_json: string;
          consumed_json: string;
          lease_owner: string | null;
          fencing_generation: number;
          started_at: string | null;
        }
      | undefined;

    if (!execRun || !rootRun) return { ok: false, reason: "not_found", message: "Run not found" };
    if (TERMINAL_STATES.has(execRun.state) || TERMINAL_STATES.has(rootRun.state)) {
      return { ok: false, reason: "inactive", message: `Run is already ${rootRun.state}` };
    }
    if (params.lease) {
      if (rootRun.lease_owner !== params.lease.owner || rootRun.fencing_generation !== params.lease.fencingGeneration) {
        return { ok: false, reason: "lease_lost", message: "Worker lease lost before dispatch" };
      }
    }

    const budget = JSON.parse(rootRun.budget_json) as RunBudget;
    const consumed = JSON.parse(rootRun.consumed_json) as RunConsumed;

    // Wall-clock deadline check against root start time.
    if (rootRun.started_at && budget.maxWallClockMs > 0) {
      const elapsed = nowMs - new Date(rootRun.started_at).getTime();
      if (elapsed >= budget.maxWallClockMs) {
        return { ok: false, reason: "wall_clock_exceeded", message: "Active wall time limit reached" };
      }
    }

    // Token caps if explicitly set on budget.
    if (budget.maxInputTokens != null && consumed.inputTokens >= budget.maxInputTokens) {
      return { ok: false, reason: "token_limit_exceeded", message: "Input token budget exhausted" };
    }
    if (budget.maxOutputTokens != null && consumed.outputTokens >= budget.maxOutputTokens) {
      return { ok: false, reason: "token_limit_exceeded", message: "Output token budget exhausted" };
    }

    // Model-call allowance check (including synthesis reserve margin).
    if (consumed.modelCalls + 1 + margin > budget.maxModelCalls) {
      return {
        ok: false,
        reason: "budget_exhausted",
        message:
          margin > 0
            ? "Model-call budget reserves the final call for synthesis; no subagent can be spawned."
            : "Model-call budget exhausted",
      };
    }

    const attemptId = newId("att");
    const nowIso = new Date(nowMs).toISOString();
    db.prepare(
      `INSERT INTO attempts (id, run_id, root_run_id, state, kind, usage_json, outcome_unknown, created_at, dispatched_at, received_at, cost_status)
       VALUES (?, ?, ?, 'reserved', 'model_call', NULL, 0, ?, NULL, NULL, 'unknown')`,
    ).run(attemptId, params.executingRunId, rootRunId, nowIso);

    consumed.modelCalls += 1;
    db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(consumed), rootRunId);

    if (params.executingRunId !== rootRunId) {
      const childConsumed = JSON.parse(execRun.consumed_json) as RunConsumed;
      childConsumed.modelCalls += 1;
      db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(childConsumed), params.executingRunId);
    }

    return {
      ok: true,
      attemptId,
      rootRunId,
      remainingModelCalls: budget.maxModelCalls - consumed.modelCalls,
    };
  });

  return tx();
}

/** Mark attempt dispatched immediately before touching the provider transport. */
export function markAttemptDispatched(db: Database.Database, attemptId: string, nowMs = Date.now()): void {
  db.prepare("UPDATE attempts SET state = 'dispatched', dispatched_at = ? WHERE id = ? AND state = 'reserved'").run(
    new Date(nowMs).toISOString(),
    attemptId,
  );
}

/**
 * Safely cancel a pre-dispatch attempt (still in 'reserved', never touched transport)
 * and refund its model call reservation.
 */
export function cancelPreDispatchAttempt(db: Database.Database, attemptId: string): boolean {
  const tx = db.transaction(() => {
    const row = db
      .prepare("SELECT run_id, root_run_id, state FROM attempts WHERE id = ?")
      .get(attemptId) as { run_id: string; root_run_id: string | null; state: string } | undefined;
    if (!row || row.state !== "reserved") return false;
    db.prepare("UPDATE attempts SET state = 'cancelled' WHERE id = ?").run(attemptId);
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

/**
 * Settle an attempt receipt exactly once: records per-attempt usage, finish reason,
 * updates root/child token counters, appends a single usage_ledger entry attributed
 * to the executing run (never double-charged), and emits a usage event.
 */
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

    const costStatus = params.usage?.cost ? "reported" : "unknown";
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

    if (params.usage) {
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
      repo.recordUsage({
        userId: params.userId,
        runId: params.executingRunId,
        connectionId: params.connectionId,
        modelId: params.modelId,
        inputTokens,
        outputTokens,
        reasoningTokens,
        costAmount: params.usage.cost?.amount ?? null,
        costCurrency: params.usage.cost?.currency ?? null,
        priceVersion: params.usage.cost?.priceVersion ?? null,
      });

      repo.appendEventAuto(params.rootRunId, "usage", {
        usage: params.usage,
        attemptId: params.attemptId,
        runId: params.executingRunId,
      });
    }
  });
  tx();
}

/**
 * Mark an already-dispatched attempt uncertain on transport/crash failure.
 * Preserves the model-call reservation so an uncertain billed call is never
 * silently replayed or refunded.
 */
export function markAttemptUncertain(db: Database.Database, attemptId: string, error?: string): void {
  db.prepare(
    `UPDATE attempts SET state = 'uncertain', outcome_unknown = 1, error = ?
     WHERE id = ? AND state IN ('reserved', 'dispatched')`,
  ).run(error ? error.slice(0, 500) : null, attemptId);
}

/**
 * Atomically reserve one external tool read against the root run's `maxToolReads`
 * budget. Completely separate from model calls and subagent delegation.
 */
export function reserveToolRead(
  db: Database.Database,
  rootRunId: string,
  lease?: LeaseToken,
): ReserveToolReadResult {
  const tx = db.transaction((): ReserveToolReadResult => {
    const rootRun = db
      .prepare("SELECT state, budget_json, consumed_json, lease_owner, fencing_generation FROM runs WHERE id = ?")
      .get(rootRunId) as
      | {
          state: string;
          budget_json: string;
          consumed_json: string;
          lease_owner: string | null;
          fencing_generation: number;
        }
      | undefined;
    if (!rootRun) return { ok: false, reason: "not_found", message: "Run not found" };
    if (TERMINAL_STATES.has(rootRun.state)) {
      return { ok: false, reason: "inactive", message: `Run is already ${rootRun.state}` };
    }
    if (lease && (rootRun.lease_owner !== lease.owner || rootRun.fencing_generation !== lease.fencingGeneration)) {
      return { ok: false, reason: "lease_lost", message: "Worker lease lost" };
    }
    const budget = JSON.parse(rootRun.budget_json) as RunBudget;
    const consumed = JSON.parse(rootRun.consumed_json) as RunConsumed;
    if (consumed.toolReads >= budget.maxToolReads) {
      return { ok: false, reason: "tool_budget_exhausted", message: "Tool read budget exhausted" };
    }
    consumed.toolReads += 1;
    db.prepare("UPDATE runs SET consumed_json = ? WHERE id = ?").run(JSON.stringify(consumed), rootRunId);
    return { ok: true, remainingToolReads: budget.maxToolReads - consumed.toolReads };
  });
  return tx();
}

export interface StreamDispatchResult {
  ok: boolean;
  attemptId?: string;
  text: string;
  finishReason: string;
  usage: AttemptUsage | null;
  toolCalls: PendingToolCall[];
  aborted: boolean;
  budgetExhausted?: boolean;
  leaseLost?: boolean;
  error?: string;
}

/**
 * Single unified model-call dispatch path for parent rounds, child subagents,
 * investigation stages, retries, continuations and comparisons.
 */
export async function dispatchModelStream(params: {
  db: Database.Database;
  executingRunId: string;
  userId: string;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  request: DispatchRequest;
  signal: AbortSignal;
  lease?: LeaseToken;
  reserveMargin?: number;
  onDelta?: (text: string) => void;
}): Promise<StreamDispatchResult> {
  if (params.signal.aborted) {
    return { ok: false, text: "", finishReason: "cancelled", usage: null, toolCalls: [], aborted: true };
  }

  const reservation = reserveModelAttempt(params.db, {
    executingRunId: params.executingRunId,
    lease: params.lease,
    reserveMargin: params.reserveMargin,
  });

  if (!reservation.ok) {
    return {
      ok: false,
      text: "",
      finishReason: reservation.reason,
      usage: null,
      toolCalls: [],
      aborted: reservation.reason === "inactive",
      budgetExhausted:
        reservation.reason === "budget_exhausted" ||
        reservation.reason === "wall_clock_exceeded" ||
        reservation.reason === "token_limit_exceeded",
      leaseLost: reservation.reason === "lease_lost",
      error: reservation.message,
    };
  }

  const { attemptId, rootRunId } = reservation;

  // Recheck abort BEFORE touching transport so a pre-dispatch cancel refunds cleanly.
  if (params.signal.aborted) {
    cancelPreDispatchAttempt(params.db, attemptId);
    return { ok: false, attemptId, text: "", finishReason: "cancelled", usage: null, toolCalls: [], aborted: true };
  }

  markAttemptDispatched(params.db, attemptId);

  let text = "";
  let finishReason = "unknown";
  let usage: AttemptUsage | null = null;
  const pendingCalls = new Map<string, PendingToolCall>();

  try {
    const handle = await params.adapter.stream(params.request, params.signal);
    for await (const chunk of handle.chunks) {
      if (params.signal.aborted) break;
      switch (chunk.kind) {
        case "delta":
          text += chunk.text;
          params.onDelta?.(chunk.text);
          break;
        case "reasoning_delta":
          // Reasoning deltas stay separate from visible answer text.
          break;
        case "usage":
          usage = chunk.usage;
          break;
        case "finish":
          finishReason = chunk.reason;
          break;
        case "tool_call_delta": {
          const entry = pendingCalls.get(chunk.callId) ?? { callId: chunk.callId, name: "", args: "" };
          if (chunk.name) entry.name = chunk.name;
          entry.args += chunk.argumentsDelta;
          pendingCalls.set(chunk.callId, entry);
          break;
        }
        case "tool_call_end":
          break;
      }
    }

    settleAttemptReceipt(params.db, {
      attemptId,
      executingRunId: params.executingRunId,
      rootRunId,
      userId: params.userId,
      connectionId: params.connectionId,
      modelId: params.modelId,
      finishReason: params.signal.aborted ? "cancelled" : finishReason,
      usage,
    });

    return {
      ok: !params.signal.aborted,
      attemptId,
      text,
      finishReason: params.signal.aborted ? "cancelled" : finishReason,
      usage,
      toolCalls: [...pendingCalls.values()],
      aborted: params.signal.aborted,
    };
  } catch (err) {
    const message = safeProviderError(err);
    markAttemptUncertain(params.db, attemptId, message);
    return {
      ok: false,
      attemptId,
      text,
      finishReason: params.signal.aborted ? "cancelled" : "error",
      usage,
      toolCalls: [],
      aborted: params.signal.aborted,
      error: message,
    };
  }
}

export function safeProviderError(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    const pe = err as { code?: string; message?: string };
    if (typeof pe.code === "string" && typeof pe.message === "string") {
      return `${pe.code}: ${pe.message}`.slice(0, 500);
    }
  }
  return String(err).slice(0, 500);
}
