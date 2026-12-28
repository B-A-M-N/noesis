/** Shared budget/ledger types and constants (G-6). Extracted verbatim from
 * dispatch-attempt.ts. */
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

export interface RunConsumed {
  modelCalls: number;
  toolReads: number;
  activeWallClockMs: number;
  inputTokens: number;
  outputTokens: number;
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

export interface RunBudget {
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

export const TERMINAL_STATES = new Set(["completed", "partial", "failed", "cancelled"]);

export type ReserveToolReadResult =
  | { ok: true; remainingToolReads: number }
  | { ok: false; reason: "not_found" | "inactive" | "lease_lost" | "tool_budget_exhausted"; message: string };
