import type { Budget, RunState, Usage, WorkScope } from "@noesis/contracts";
import { newId, nowIso } from "@noesis/sources/util";

export interface RunRecord {
  id: string;
  chatId: string;
  branchId: string;
  parentId: string | null;
  state: RunState;
  stateVersion: number;
  workScope: WorkScope;
  connectionId: string | null;
  modelId: string | null;
  budget: Budget;
  consumed: {
    modelCalls: number;
    toolReads: number;
    activeWallClockMs: number;
    inputTokens: number;
    outputTokens: number;
  };
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** Frozen dispatch inputs. */
  frozenInput: unknown;
  /** Lease metadata. */
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  fencingGeneration: number;
}

export interface AttemptRecord {
  id: string;
  runId: string;
  state: "reserved" | "dispatched" | "received" | "failed" | "uncertain" | "cancelled";
  createdAt: string;
  dispatchedAt: string | null;
  receivedAt: string | null;
  usage: Usage | null;
  /** True when a crash between intent and receipt left outcome unknown. */
  outcomeUnknown: boolean;
}

export interface StepRecord {
  id: string;
  runId: string;
  order: number;
  kind: "model_call" | "tool_read" | "synthesize";
  status: "pending" | "running" | "done" | "skipped" | "invalidated";
  inputDigest: string;
  resultDigest: string | null;
  createdAt: string;
}

export interface EventRecord {
  runId: string;
  seq: number;
  type: string;
  at: string;
  payload: unknown;
}

/**
 * In-memory run store with lease + fencing semantics. The server persists
 * these records to SQLite; this module defines the state machine and the
 * invariants the persistence layer must honor.
 */
export class RunController {
  private runs = new Map<string, RunRecord>();
  private attempts = new Map<string, AttemptRecord>();
  private steps = new Map<string, StepRecord[]>();
  private events = new Map<string, EventRecord[]>();
  private eventSeq = new Map<string, number>();

  createRun(input: {
    chatId: string;
    branchId: string;
    parentId: string | null;
    workScope: WorkScope;
    connectionId: string | null;
    modelId: string | null;
    budget: Budget;
    frozenInput: unknown;
  }): RunRecord {
    const run: RunRecord = {
      id: newId("run"),
      chatId: input.chatId,
      branchId: input.branchId,
      parentId: input.parentId,
      state: "queued",
      stateVersion: 1,
      workScope: input.workScope,
      connectionId: input.connectionId,
      modelId: input.modelId,
      budget: input.budget,
      consumed: { modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 },
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      error: null,
      frozenInput: input.frozenInput,
      leaseOwner: null,
      leaseExpiresAt: null,
      fencingGeneration: 0,
    };
    this.runs.set(run.id, run);
    this.eventSeq.set(run.id, 0);
    this.events.set(run.id, []);
    this.steps.set(run.id, []);
    this.appendEvent(run.id, "status", { state: "queued", stateVersion: run.stateVersion });
    return run;
  }

  getRun(id: string): RunRecord | undefined {
    return this.runs.get(id);
  }

  listRuns(): RunRecord[] {
    return Array.from(this.runs.values());
  }

  /** Claim a job with a renewable lease and fencing generation. */
  claim(runId: string, owner: string, leaseMs = 30_000): { ok: boolean; reason?: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, reason: "run not found" };
    if (run.state === "cancelled" || run.state === "completed" || run.state === "failed" || run.state === "partial") {
      return { ok: false, reason: `run is terminal (${run.state})` };
    }
    const now = Date.now();
    if (run.leaseOwner && run.leaseOwner !== owner && run.leaseExpiresAt && run.leaseExpiresAt > now) {
      return { ok: false, reason: `run is leased to ${run.leaseOwner}` };
    }
    run.leaseOwner = owner;
    run.leaseExpiresAt = now + leaseMs;
    run.fencingGeneration += 1;
    if (run.state === "queued") {
      run.state = "running";
      run.startedAt = nowIso();
      run.stateVersion += 1;
      this.appendEvent(runId, "status", { state: "running", stateVersion: run.stateVersion });
    }
    return { ok: true };
  }

  renewLease(runId: string, owner: string, leaseMs = 30_000): boolean {
    const run = this.runs.get(runId);
    if (!run || run.leaseOwner !== owner) return false;
    run.leaseExpiresAt = Date.now() + leaseMs;
    return true;
  }

  /** Reject updates from expired or non-owner workers. */
  isLeaseValid(runId: string, owner: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    if (run.leaseOwner !== owner) return false;
    if (run.leaseExpiresAt == null) return false;
    return run.leaseExpiresAt > Date.now();
  }

  /** Recheck cancellation, permissions, time, budget before each network call. */
  preDispatchCheck(runId: string): { ok: boolean; reason?: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, reason: "run not found" };
    if (run.state === "cancelled") return { ok: false, reason: "run cancelled" };
    if (run.state === "paused" || run.state === "pausing") return { ok: false, reason: "run paused" };
    if (run.state === "waiting_input") return { ok: false, reason: "run waiting for input" };
    if (run.consumed.modelCalls >= run.budget.maxModelCalls) return { ok: false, reason: "model call budget exhausted" };
    if (run.consumed.toolReads >= run.budget.maxToolReads) return { ok: false, reason: "tool read budget exhausted" };
    if (run.consumed.activeWallClockMs >= run.budget.maxWallClockMs) return { ok: false, reason: "wall clock exhausted" };
    return { ok: true };
  }

  /** Reserve shared allowance, insert an attempt, mark dispatch intent. */
  reserveAttempt(runId: string, kind: "model_call" | "tool_read"): { ok: boolean; attempt?: AttemptRecord; reason?: string } {
    const check = this.preDispatchCheck(runId);
    if (!check.ok) return { ok: false, reason: check.reason };
    const run = this.runs.get(runId)!;
    if (kind === "model_call") {
      run.consumed.modelCalls += 1;
    } else {
      run.consumed.toolReads += 1;
    }
    const attempt: AttemptRecord = {
      id: newId("att"),
      runId,
      state: "reserved",
      createdAt: nowIso(),
      dispatchedAt: null,
      receivedAt: null,
      usage: null,
      outcomeUnknown: false,
    };
    this.attempts.set(attempt.id, attempt);
    return { ok: true, attempt };
  }

  markDispatched(attemptId: string): void {
    const attempt = this.attempts.get(attemptId);
    if (attempt) {
      attempt.state = "dispatched";
      attempt.dispatchedAt = nowIso();
    }
  }

  markReceived(attemptId: string, usage: Usage): void {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;
    attempt.state = "received";
    attempt.receivedAt = nowIso();
    attempt.usage = usage;
    const run = this.runs.get(attempt.runId);
    if (run) {
      run.consumed.inputTokens += usage.inputTokens;
      run.consumed.outputTokens += usage.outputTokens;
    }
  }

  markFailed(attemptId: string, error: string): void {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;
    attempt.state = "failed";
    attempt.receivedAt = nowIso();
    void error;
  }

  /** A crash between intent and receipt produces an uncertain attempt. */
  markUncertain(attemptId: string): void {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;
    attempt.state = "uncertain";
    attempt.outcomeUnknown = true;
  }

  /** Late usage adjusts accounting without reopening the answer. */
  reconcileLateUsage(attemptId: string, usage: Usage): void {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) return;
    const run = this.runs.get(attempt.runId);
    if (!run) return;
    run.consumed.inputTokens += usage.inputTokens;
    run.consumed.outputTokens += usage.outputTokens;
    this.appendEvent(attempt.runId, "usage", { usage, attemptId, late: true });
  }

  addStep(runId: string, kind: StepRecord["kind"], inputDigest: string): StepRecord {
    const list = this.steps.get(runId) ?? [];
    const step: StepRecord = {
      id: newId("step"),
      runId,
      order: list.length,
      kind,
      status: "pending",
      inputDigest,
      resultDigest: null,
      createdAt: nowIso(),
    };
    list.push(step);
    this.steps.set(runId, list);
    return step;
  }

  getSteps(runId: string): StepRecord[] {
    return this.steps.get(runId) ?? [];
  }

  /** Steering invalidates affected pending steps. */
  invalidatePendingSteps(runId: string): number {
    const list = this.steps.get(runId) ?? [];
    let count = 0;
    for (const step of list) {
      if (step.status === "pending") {
        step.status = "invalidated";
        count += 1;
      }
    }
    return count;
  }

  /** A stopped job cannot schedule a replacement step. */
  canScheduleStep(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    return run.state !== "cancelled" && run.state !== "completed" && run.state !== "failed" && run.state !== "partial";
  }

  transition(runId: string, to: RunState, note?: string): { ok: boolean; reason?: string } {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, reason: "run not found" };
    const valid = VALID_TRANSITIONS[run.state];
    if (!valid || !valid.includes(to)) {
      return { ok: false, reason: `invalid transition ${run.state} -> ${to}` };
    }
    run.state = to;
    run.stateVersion += 1;
    if (to === "running" && !run.startedAt) run.startedAt = nowIso();
    if (to === "completed" || to === "partial" || to === "failed" || to === "cancelled") {
      run.finishedAt = nowIso();
      run.leaseOwner = null;
      run.leaseExpiresAt = null;
    }
    this.appendEvent(runId, "status", { state: to, stateVersion: run.stateVersion, note: note ?? null });
    if (to === "completed" || to === "partial" || to === "failed" || to === "cancelled") {
      this.appendEvent(runId, "terminal", { state: to, reason: note ?? null });
    }
    return { ok: true };
  }

  appendEvent(runId: string, type: string, payload: unknown): EventRecord {
    const seq = (this.eventSeq.get(runId) ?? 0) + 1;
    this.eventSeq.set(runId, seq);
    const event: EventRecord = { runId, seq, type, at: nowIso(), payload };
    const list = this.events.get(runId) ?? [];
    list.push(event);
    this.events.set(runId, list);
    return event;
  }

  getEvents(runId: string, afterSeq = 0, limit = 500): { events: EventRecord[]; lastSeq: number; hasMore: boolean } {
    const list = this.events.get(runId) ?? [];
    const filtered = list.filter((e) => e.seq > afterSeq);
    const page = filtered.slice(0, limit);
    return { events: page, lastSeq: page.length > 0 ? page[page.length - 1]!.seq : afterSeq, hasMore: filtered.length > limit };
  }

  /** Replay after compaction: snapshot of current state. */
  snapshot(runId: string): { run: RunRecord | undefined; lastSeq: number } {
    const run = this.runs.get(runId);
    return { run, lastSeq: this.eventSeq.get(runId) ?? 0 };
  }

  /** Recover uncertain in-flight attempts after a process restart. */
  recoverUncertain(): AttemptRecord[] {
    const out: AttemptRecord[] = [];
    for (const attempt of this.attempts.values()) {
      if (attempt.state === "dispatched" || attempt.state === "uncertain") {
        attempt.state = "uncertain";
        attempt.outcomeUnknown = true;
        out.push(attempt);
      }
    }
    return out;
  }
}

const VALID_TRANSITIONS: Record<RunState, RunState[]> = {
  queued: ["running", "cancelled", "failed"],
  running: ["pausing", "paused", "waiting_input", "completed", "partial", "failed", "cancelled"],
  pausing: ["paused", "running", "cancelled"],
  paused: ["running", "cancelled"],
  waiting_input: ["running", "cancelled"],
  completed: [],
  partial: [],
  failed: [],
  cancelled: [],
};
