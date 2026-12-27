import type { Budget, WorkScope } from "@noesis/contracts";
import { DEFAULT_BUDGETS } from "@noesis/contracts";

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface RunLimits {
  budget: Budget;
  /** Active wall clock in ms; paused time excluded. */
  activeWallClockMs: number;
}

export function defaultBudgetFor(scope: WorkScope): Budget {
  return { ...DEFAULT_BUDGETS[scope] };
}

/**
 * Check whether a run may dispatch another step. Returns a reason string when
 * the run must stop, or null when it may continue.
 */
export function checkLimits(limits: RunLimits, clock: Clock): string | null {
  if (limits.activeWallClockMs >= limits.budget.maxWallClockMs) {
    return "active wall time limit reached";
  }
  void clock;
  return null;
}

/** Deterministic stop conditions for the investigation loop. */
export interface StopConditionInput {
  consecutiveNoProgressCycles: number;
  openQuestions: number;
  answeredQuestions: number;
  budgetRemaining: { modelCalls: number; toolReads: number };
  cancelled: boolean;
}

export function shouldStop(input: StopConditionInput): { stop: boolean; reason: string | null } {
  if (input.cancelled) return { stop: true, reason: "cancelled" };
  if (input.budgetRemaining.modelCalls <= 0) return { stop: true, reason: "model call budget exhausted" };
  if (input.consecutiveNoProgressCycles >= 2) {
    return { stop: true, reason: "two consecutive cycles without new evidence or a resolved question" };
  }
  // Audit Edit 1.3.2: the old branch returned { stop: false } here — both
  // arms of the if were identical dead code, so a fully-answered frame
  // never let the loop conclude on its own terms. When every open question
  // from the frame has been answered by gathered evidence, the
  // investigation is DONE: stop cleanly.
  if (input.openQuestions === 0 && input.answeredQuestions > 0) {
    return { stop: true, reason: "all discriminating checks resolved" };
  }
  return { stop: false, reason: null };
}
