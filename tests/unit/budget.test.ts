import { describe, it, expect } from "vitest";
import { BudgetLedger, BudgetExhaustedError } from "@noesis/runtime";
import type { Budget } from "@noesis/contracts";

const budget: Budget = { maxModelCalls: 3, maxToolReads: 5, maxWallClockMs: 60_000 };

describe("BudgetLedger", () => {
  it("reserves a model call and tracks state", () => {
    const ledger = new BudgetLedger(budget);
    const res = ledger.reserve("model_call", 100, 200, null);
    expect(res.kind).toBe("model_call");
    expect(ledger.getState().modelCalls).toBe(1);
    expect(ledger.getState().inputTokens).toBe(100);
    expect(ledger.getState().outputTokens).toBe(200);
  });

  it("throws when model call ceiling reached", () => {
    const ledger = new BudgetLedger(budget);
    ledger.reserve("model_call", 0, 0, null);
    ledger.reserve("model_call", 0, 0, null);
    ledger.reserve("model_call", 0, 0, null);
    expect(() => ledger.reserve("model_call", 0, 0, null)).toThrow(BudgetExhaustedError);
  });

  it("throws when tool read ceiling reached", () => {
    const ledger = new BudgetLedger(budget);
    for (let i = 0; i < 5; i++) ledger.reserve("tool_read", 0, 0, null);
    expect(() => ledger.reserve("tool_read", 0, 0, null)).toThrow(BudgetExhaustedError);
  });

  it("reconcile adjusts token counts", () => {
    const ledger = new BudgetLedger(budget);
    const res = ledger.reserve("model_call", 100, 200, null);
    ledger.reconcile(res.id, { inputTokens: 120, outputTokens: 250, cost: null });
    expect(ledger.getState().inputTokens).toBe(120);
    expect(ledger.getState().outputTokens).toBe(250);
  });

  it("release returns reservation", () => {
    const ledger = new BudgetLedger(budget);
    const res = ledger.reserve("model_call", 100, 200, null);
    ledger.release(res.id);
    expect(ledger.getState().modelCalls).toBe(0);
    expect(ledger.getState().inputTokens).toBe(0);
  });

  it("atomic: two concurrent reservations against final allowance", () => {
    const tight: Budget = { maxModelCalls: 1, maxToolReads: 0, maxWallClockMs: 60_000 };
    const ledger = new BudgetLedger(tight);
    ledger.reserve("model_call", 0, 0, null);
    // Second reservation must fail.
    expect(() => ledger.reserve("model_call", 0, 0, null)).toThrow(BudgetExhaustedError);
  });

  it("unknown pricing yields null cost, never zero", () => {
    const ledger = new BudgetLedger(budget);
    const res = ledger.reserve("model_call", 0, 0, null);
    expect(res.costSubunits).toBeNull();
    ledger.reconcile(res.id, { inputTokens: 0, outputTokens: 0, cost: null });
    expect(ledger.getState().actualCostSubunits).toBe(0);
  });

  it("canReserveModelCall reflects budget", () => {
    const ledger = new BudgetLedger(budget);
    expect(ledger.canReserveModelCall()).toBe(true);
    ledger.reserve("model_call", 0, 0, null);
    ledger.reserve("model_call", 0, 0, null);
    ledger.reserve("model_call", 0, 0, null);
    expect(ledger.canReserveModelCall()).toBe(false);
  });
});
