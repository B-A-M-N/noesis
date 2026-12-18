import { describe, it, expect } from "vitest";
import { RunController } from "@noesis/runtime";
import type { Budget } from "@noesis/contracts";

const budget: Budget = { maxModelCalls: 4, maxToolReads: 6, maxWallClockMs: 300_000 };

function makeRun(ctrl: RunController) {
  return ctrl.createRun({
    chatId: "chat_1",
    branchId: "branch_1",
    parentId: null,
    workScope: "chat",
    connectionId: null,
    modelId: "model_1",
    budget,
    frozenInput: { text: "hello" },
  });
}

describe("RunController", () => {
  it("creates a run in queued state", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    expect(run.state).toBe("queued");
    expect(run.stateVersion).toBe(1);
  });

  it("claims a queued run with lease and fencing", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    const result = ctrl.claim(run.id, "worker_a");
    expect(result.ok).toBe(true);
    const updated = ctrl.getRun(run.id);
    expect(updated?.state).toBe("running");
    expect(updated?.leaseOwner).toBe("worker_a");
    expect(updated?.fencingGeneration).toBe(1);
  });

  it("rejects claim from another worker while leased", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    const result = ctrl.claim(run.id, "worker_b");
    expect(result.ok).toBe(false);
  });

  it("rejects claim on terminal run", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    ctrl.transition(run.id, "completed");
    const result = ctrl.claim(run.id, "worker_b");
    expect(result.ok).toBe(false);
  });

  it("isLeaseValid rejects expired lease", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a", 1); // 1ms lease
    // Wait for expiry.
    const start = Date.now();
    while (Date.now() - start < 5) { /* busy wait */ }
    expect(ctrl.isLeaseValid(run.id, "worker_a")).toBe(false);
  });

  it("isLeaseValid rejects non-owner", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    expect(ctrl.isLeaseValid(run.id, "worker_b")).toBe(false);
  });

  it("preDispatchCheck blocks cancelled run", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    ctrl.transition(run.id, "cancelled");
    const check = ctrl.preDispatchCheck(run.id);
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/cancelled/i);
  });

  it("preDispatchCheck blocks paused run", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    ctrl.transition(run.id, "pausing");
    ctrl.transition(run.id, "paused");
    const check = ctrl.preDispatchCheck(run.id);
    expect(check.ok).toBe(false);
  });

  it("reserveAttempt increments consumed and creates attempt", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    const res = ctrl.reserveAttempt(run.id, "model_call");
    expect(res.ok).toBe(true);
    expect(res.attempt?.state).toBe("reserved");
    const updated = ctrl.getRun(run.id);
    expect(updated?.consumed.modelCalls).toBe(1);
  });

  it("reserveAttempt blocks when budget exhausted", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    for (let i = 0; i < 4; i++) ctrl.reserveAttempt(run.id, "model_call");
    const res = ctrl.reserveAttempt(run.id, "model_call");
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/budget/i);
  });

  it("markUncertain flags outcome unknown", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    const res = ctrl.reserveAttempt(run.id, "model_call");
    ctrl.markDispatched(res.attempt!.id);
    ctrl.markUncertain(res.attempt!.id);
    // recoverUncertain should find it.
    const uncertain = ctrl.recoverUncertain();
    expect(uncertain.length).toBeGreaterThan(0);
  });

  it("events are appended in sequence", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    // createRun already appended a status event (seq 1).
    ctrl.appendEvent(run.id, "response.delta", { text: "hi" });
    const { events } = ctrl.getEvents(run.id);
    expect(events).toHaveLength(2);
    expect(events[0]!.seq).toBe(1);
    expect(events[1]!.seq).toBe(2);
  });

  it("getEvents respects afterSeq cursor", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    // seq 1 is the auto status event from createRun.
    ctrl.appendEvent(run.id, "response.delta", { text: "hi" });
    ctrl.appendEvent(run.id, "terminal", { state: "completed" });
    const { events } = ctrl.getEvents(run.id, 1);
    expect(events).toHaveLength(2);
    expect(events[0]!.seq).toBe(2);
  });

  it("stopped job cannot schedule a replacement step", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    ctrl.transition(run.id, "cancelled");
    expect(ctrl.canScheduleStep(run.id)).toBe(false);
  });

  it("invalid transition is rejected", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    // queued -> completed is not valid.
    const result = ctrl.transition(run.id, "completed");
    expect(result.ok).toBe(false);
  });

  it("steer invalidates pending steps", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    ctrl.addStep(run.id, "model_call", "digest_1");
    ctrl.addStep(run.id, "tool_read", "digest_2");
    const count = ctrl.invalidatePendingSteps(run.id);
    expect(count).toBe(2);
    const steps = ctrl.getSteps(run.id);
    expect(steps.every((s) => s.status === "invalidated")).toBe(true);
  });

  it("late usage adjusts accounting without reopening", () => {
    const ctrl = new RunController();
    const run = makeRun(ctrl);
    ctrl.claim(run.id, "worker_a");
    const res = ctrl.reserveAttempt(run.id, "model_call");
    ctrl.markReceived(res.attempt!.id, { inputTokens: 10, outputTokens: 20, cost: null });
    ctrl.transition(run.id, "completed");
    // Late usage after terminal.
    ctrl.reconcileLateUsage(res.attempt!.id, { inputTokens: 5, outputTokens: 5, cost: null });
    const updated = ctrl.getRun(run.id);
    expect(updated?.state).toBe("completed"); // not reopened
    expect(updated?.consumed.inputTokens).toBe(15);
  });
});
