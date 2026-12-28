import type Database from "better-sqlite3";

// G-6 decomposition: reservation and settlement phases extracted verbatim to
// runs/budget/*. Re-exported here — the public API of this module is
// unchanged (callers and suites import from dispatch-attempt.js).
export {
  usageComplete,
  reserveModelAttempt,
  reserveToolRead,
} from "./budget/budget-reservation.js";
export {
  markAttemptDispatched,
  cancelPreDispatchAttempt,
  settleAttemptReceipt,
  markAttemptUncertain,
} from "./budget/attempt-settlement.js";

import { usageComplete, reserveModelAttempt, reserveToolRead, resolveRootRunId } from "./budget/budget-reservation.js";
import { markAttemptDispatched, cancelPreDispatchAttempt, settleAttemptReceipt, markAttemptUncertain } from "./budget/attempt-settlement.js";
import type { DispatchRequest, ProviderAdapter } from "@noesis/contracts";
import { newId } from "@noesis/sources/util";
import { estimateMessagesTokens } from "@noesis/runtime";
import { Repository } from "../db/repository.js";
import { computeCost, parsePricing, projectWorstCaseCost } from "./pricing.js";

export interface LeaseToken {
  owner: string;
  fencingGeneration: number;
}

export interface AttemptUsage {
  /** Absent/undefined = the provider frame did not carry the counter.
   * A measured zero is 0; the two are never interchangeable at settlement. */
  inputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheWriteInputTokens?: number | null;
  cost?: { amount: number; currency: string; priceVersion: string } | null;
}

/** A receipt is COMPLETE only when every billed counter (input and output)
 * is actually present and non-negative. A partial receipt is settled only
 * for the observed portion; the unresolved remainder stays a hold. */

export interface PendingToolCall {
  callId: string;
  name: string;
  args: string;
}

/** A provider tool call rejected by identity/argument validation this round. */
export interface RejectedToolCall {
  itemId: string;
  callId: string | null;
  /** Safe, bounded explanation (identifiers/lengths only). */
  reason: string;
}

export type ReserveAttemptResult =
  | {
      ok: true;
      attemptId: string;
      rootRunId: string;
      remainingModelCalls: number;
      allowedMaxOutputTokens: number;
    }
  | {
      ok: false;
      reason:
        | "not_found"
        | "inactive"
        | "lease_lost"
        | "budget_exhausted"
        | "wall_clock_exceeded"
        | "token_limit_exceeded"
        | "daily_cap_exceeded"
        | "spend_cap_exceeded"
        | "connection_unauthorized";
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
  /** Automations only: per-schedule monetary cap in integer subunits.
   * Enforced on the same reservation path as owner caps — a cap the UI
   * displays but the engine never checks is a placebo. */
  maxCostAmount?: number | null;
  maxCostCurrency?: string | null;
}

interface RunConsumed {
  modelCalls: number;
  toolReads: number;
  activeWallClockMs: number;
  inputTokens: number;
  outputTokens: number;
}

const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);


/**
 * Atomically validate active state, lease/fencing, deadline, and budget on the
 * authoritative root run, reserve one model call, and insert a durable
 * `attempts` row under the executing run with `root_run_id` attribution.
 *
 * `reserveMargin` holds back N calls for the parent (e.g. `1` for child spawns
 * so a child can never spend the parent's final synthesis slot).
 */

/** Mark attempt dispatched immediately before touching the provider transport. */

/**
 * Safely cancel a pre-dispatch attempt (still in 'reserved', never touched transport)
 * and refund its model call reservation.
 */

/**
 * Settle an attempt receipt exactly once: records per-attempt usage, finish reason,
 * updates root/child token counters, appends a single usage_ledger entry attributed
 * to the executing run (never double-charged), and emits a usage event.
 */

/**
 * Mark an already-dispatched attempt uncertain on transport/crash failure.
 * Preserves the model-call reservation so an uncertain billed call is never
 * silently replayed or refunded.
 */

/**
 * Atomically reserve one external tool read against the root run's `maxToolReads`
 * budget. Completely separate from model calls and subagent delegation.
 */

export interface StreamDispatchResult {
  ok: boolean;
  attemptId?: string;
  text: string;
  /** Deliberation trace when the provider returned reasoning deltas (else ""). */
  reasoningText: string;
  finishReason: string;
  usage: AttemptUsage | null;
  toolCalls: PendingToolCall[];
  /** Provider tool calls rejected this round (safe identifiers only). */
  rejectedToolCalls: RejectedToolCall[];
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
  /** Revision captured at turn acceptance; null on legacy jobs (enabled-only check). */
  acceptedConnectionRevision?: number | null;
  /** Resource identities whose bytes ride THIS request; re-validated in the reservation transaction. */
  resourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }>;
  /** Model context window; when known, input + reserved output must fit (§window). */
  windowTokens?: number | null;
  onDelta?: (text: string) => void;
  /** Accumulated reasoning trace chunks (audit Edit 1.4.2); coalesced upstream. */
  onReasoningDelta?: (text: string) => void;
}): Promise<StreamDispatchResult> {
  if (params.signal.aborted) {
    return { ok: false, text: "", reasoningText: "", finishReason: "cancelled", usage: null, toolCalls: [], rejectedToolCalls: [], aborted: true, leaseLost: params.signal.reason === "lease_lost" };
  }

  // Estimate input tokens conservatively from messages + tool definitions.
  // Per-part aware: images count at the fixed vision estimate, never their
  // base64 length (a 2 MB PNG serialized as text estimated ~675k tokens
  // and produced false token_limit_exceeded refusals on multimodal turns).
  const estimatedInputTokens = estimateMessagesTokens(params.request.messages, params.request.tools);

  // Look up provider model's max_output_tokens ceiling if known.
  let providerMaxOutputTokens: number | null = null;
  if (params.connectionId && params.modelId) {
    const mRow = params.db
      .prepare("SELECT max_output_tokens FROM models WHERE connection_id = ? AND model_id = ?")
      .get(params.connectionId, params.modelId) as { max_output_tokens: number | null } | undefined;
    providerMaxOutputTokens = mRow?.max_output_tokens ?? null;
  }

  const reservation = reserveModelAttempt(params.db, {
    executingRunId: params.executingRunId,
    lease: params.lease,
    reserveMargin: params.reserveMargin,
    requestedMaxOutputTokens: params.request.maxOutputTokens,
    estimatedInputTokens,
    providerMaxOutputTokens,
    connectionId: params.connectionId,
    modelId: params.modelId,
    acceptedConnectionRevision: params.acceptedConnectionRevision,
    resourceDeps: params.resourceDeps,
    windowTokens: params.windowTokens,
  });

  if (!reservation.ok) {
    return {
      ok: false,
      text: "",
      reasoningText: "",
      finishReason: reservation.reason,
      usage: null,
      toolCalls: [],
      rejectedToolCalls: [],
      aborted: reservation.reason === "inactive" || reservation.reason === "connection_unauthorized",
      budgetExhausted:
        reservation.reason === "budget_exhausted" ||
        reservation.reason === "wall_clock_exceeded" ||
        reservation.reason === "token_limit_exceeded" ||
        reservation.reason === "daily_cap_exceeded" ||
        reservation.reason === "spend_cap_exceeded",
      leaseLost: reservation.reason === "lease_lost",
      error: reservation.message,
    };
  }

  const { attemptId, rootRunId, allowedMaxOutputTokens } = reservation;
  const clampedRequest: DispatchRequest = {
    ...params.request,
    maxOutputTokens: allowedMaxOutputTokens,
  };

  // Recheck abort BEFORE touching transport so a pre-dispatch cancel refunds cleanly.
  if (params.signal.aborted) {
    cancelPreDispatchAttempt(params.db, attemptId);
    return { ok: false, attemptId, text: "", reasoningText: "", finishReason: "cancelled", usage: null, toolCalls: [], rejectedToolCalls: [], aborted: true, leaseLost: params.signal.reason === "lease_lost" };
  }

  markAttemptDispatched(params.db, attemptId);

  let text = "";
  let reasoningText = "";
  let finishReason = "unknown";
  let usage: AttemptUsage | null = null;
  const pendingCalls = new Map<string, PendingToolCall>();
  const rejectedToolCalls: RejectedToolCall[] = [];

  try {
    const handle = await params.adapter.stream(clampedRequest, params.signal);
    for await (const chunk of handle.chunks) {
      if (params.signal.aborted) break;
      switch (chunk.kind) {
        case "delta":
          text += chunk.text;
          params.onDelta?.(chunk.text);
          break;
        case "reasoning_delta":
          // Reasoning deltas stay separate from visible answer text; when
          // the caller wants the trace it streams via onReasoningDelta
          // (audit Edit 1.4.2) and the accumulated text rides the result.
          reasoningText += chunk.text;
          params.onReasoningDelta?.(chunk.text);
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
        case "protocol_violation": {
          // Provider validated this tool call as a protocol violation
          // (identity/argument contradiction). It never becomes executable;
          // keep the safe record so the run layer can explain an honest
          // terminal state instead of an empty success.
          rejectedToolCalls.push({ itemId: chunk.itemId, callId: chunk.callId, reason: chunk.reason });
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
      reasoningText,
      finishReason: params.signal.aborted ? "cancelled" : finishReason,
      usage,
      toolCalls: [...pendingCalls.values()],
      rejectedToolCalls,
      aborted: params.signal.aborted,
      leaseLost: params.signal.aborted && params.signal.reason === "lease_lost",
    };
  } catch (err) {
    const message = safeProviderError(err);
    markAttemptUncertain(params.db, attemptId, message);
    return {
      ok: false,
      attemptId,
      text,
      reasoningText,
      finishReason: params.signal.aborted ? "cancelled" : "error",
      usage,
      toolCalls: [],
      rejectedToolCalls: [],
      aborted: params.signal.aborted,
      leaseLost: params.signal.aborted && params.signal.reason === "lease_lost",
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
