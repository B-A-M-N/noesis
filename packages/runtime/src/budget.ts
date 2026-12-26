import type { Budget, Usage } from "@noesis/contracts";

export interface Reservation {
  id: string;
  runId: string;
  kind: "model_call" | "tool_read";
  inputTokens: number;
  outputTokens: number;
  costSubunits: number | null;
  createdAt: number;
}

export interface LedgerState {
  modelCalls: number;
  toolReads: number;
  inputTokens: number;
  outputTokens: number;
  reservedCostSubunits: number;
  actualCostSubunits: number;
}

export class BudgetExhaustedError extends Error {
  constructor(readonly reason: string, readonly budget: Budget, readonly state: LedgerState) {
    super(`Budget exhausted: ${reason}`);
    this.name = "BudgetExhaustedError";
  }
}

/**
 * Transactional budget ledger. Reservations are atomic: two concurrent
 * reservations against the final allowance cannot both succeed. Money is
 * tracked in integer subunits; unknown pricing yields null cost, never zero.
 */
export class BudgetLedger {
  private state: LedgerState = {
    modelCalls: 0,
    toolReads: 0,
    inputTokens: 0,
    outputTokens: 0,
    reservedCostSubunits: 0,
    actualCostSubunits: 0,
  };
  private reservations: Reservation[] = [];
  private nextId = 1;

  constructor(private readonly budget: Budget) {}

  getState(): LedgerState {
    return { ...this.state };
  }

  getBudget(): Budget {
    return this.budget;
  }

  /**
   * Atomically reserve worst-case capacity for one model call or tool read.
   * Throws BudgetExhaustedError when the ceiling would be exceeded.
   */
  reserve(kind: "model_call" | "tool_read", estimatedInputTokens: number, estimatedOutputTokens: number, costSubunits: number | null): Reservation {
    // Token/cost ceilings are checked BEFORE any state mutation — a throw
    // mid-way previously left modelCalls incremented (leaked on throw).
    if (this.budget.maxInputTokens != null && this.state.inputTokens + estimatedInputTokens > this.budget.maxInputTokens) {
      throw new BudgetExhaustedError("input token ceiling reached", this.budget, this.getState());
    }
    if (this.budget.maxOutputTokens != null && this.state.outputTokens + estimatedOutputTokens > this.budget.maxOutputTokens) {
      throw new BudgetExhaustedError("output token ceiling reached", this.budget, this.getState());
    }
    if (
      this.budget.maxCostAmount != null &&
      costSubunits != null &&
      this.state.actualCostSubunits + this.state.reservedCostSubunits + costSubunits > this.budget.maxCostAmount
    ) {
      throw new BudgetExhaustedError("cost ceiling reached", this.budget, this.getState());
    }
    if (kind === "model_call") {
      if (this.state.modelCalls >= this.budget.maxModelCalls) {
        throw new BudgetExhaustedError("model call ceiling reached", this.budget, this.getState());
      }
      this.state.modelCalls += 1;
    } else {
      if (this.state.toolReads >= this.budget.maxToolReads) {
        throw new BudgetExhaustedError("tool read ceiling reached", this.budget, this.getState());
      }
      this.state.toolReads += 1;
    }
    this.state.inputTokens += estimatedInputTokens;
    this.state.outputTokens += estimatedOutputTokens;
    if (costSubunits != null) this.state.reservedCostSubunits += costSubunits;

    const reservation: Reservation = {
      id: `res_${this.nextId++}`,
      runId: "",
      kind,
      inputTokens: estimatedInputTokens,
      outputTokens: estimatedOutputTokens,
      costSubunits,
      createdAt: Date.now(),
    };
    this.reservations.push(reservation);
    return reservation;
  }

  /** Release a reservation that will not be dispatched. */
  release(reservationId: string): void {
    const idx = this.reservations.findIndex((r) => r.id === reservationId);
    if (idx === -1) return;
    const [res] = this.reservations.splice(idx, 1);
    if (!res) return;
    if (res.kind === "model_call") this.state.modelCalls -= 1;
    else this.state.toolReads -= 1;
    this.state.inputTokens -= res.inputTokens;
    this.state.outputTokens -= res.outputTokens;
    if (res.costSubunits != null) this.state.reservedCostSubunits -= res.costSubunits;
  }

  /**
   * Reconcile actual usage for a completed attempt. Unknown pricing keeps
   * cost null; actual spend is tracked separately from reserved estimates.
   */
  reconcile(reservationId: string, actual: Usage): void {
    const idx = this.reservations.findIndex((r) => r.id === reservationId);
    if (idx === -1) return;
    const [res] = this.reservations.splice(idx, 1);
    if (!res) return;
    this.state.inputTokens += actual.inputTokens - res.inputTokens;
    this.state.outputTokens += actual.outputTokens - res.outputTokens;
    // The reservation's worst-case cost was added to reservedCostSubunits at
    // reserve() and never released — every completed call was then counted
    // TWICE (once as estimate, once as actual) against the cost ceiling.
    if (res.costSubunits != null) {
      this.state.reservedCostSubunits = Math.max(0, this.state.reservedCostSubunits - res.costSubunits);
    }
    if (actual.cost != null) {
      this.state.actualCostSubunits += actual.cost.amount;
    }
  }

  /** Mark wall-clock elapsed. Paused time must be excluded by the caller. */
  noteWallClock(ms: number): void {
    void ms;
  }

  canReserveModelCall(): boolean {
    return this.state.modelCalls < this.budget.maxModelCalls;
  }

  canReserveToolRead(): boolean {
    return this.state.toolReads < this.budget.maxToolReads;
  }
}
