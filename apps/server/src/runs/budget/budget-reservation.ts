/** Budget & spend-cap reservation (G-6): model-call/tool-read reservation
 * math against the run budget and usage-ledger holds. Extracted verbatim
 * from dispatch-attempt.ts; re-exported there so all callers and suites are
 * unchanged. Transaction boundaries are unchanged — reserveModelAttempt and
 * reserveToolRead each own their transaction exactly as before. */
import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";
import { estimateMessagesTokens } from "@noesis/runtime";
import { Repository } from "../../db/repository.js";
import { computeCost, parsePricing, projectWorstCaseCost } from "../pricing.js";
import type { LeaseToken, PendingToolCall } from "../dispatch-attempt.js";
import { TERMINAL_STATES, type AttemptUsage, type RunConsumed, type RunBudget, type ReserveAttemptResult, type ReserveToolReadResult } from "./types.js";

export function usageComplete(usage: AttemptUsage | null | undefined): boolean {
  return !!usage && typeof usage.inputTokens === "number" && usage.inputTokens >= 0
    && typeof usage.outputTokens === "number" && usage.outputTokens >= 0;
}
export function resolveRootRunId(db: Database.Database, executingRunId: string): string | null {
  const row = db
    .prepare("SELECT id, root_run_id FROM runs WHERE id = ?")
    .get(executingRunId) as { id: string; root_run_id: string | null } | undefined;
  if (!row) return null;
  return row.root_run_id ?? row.id;
}
export function reserveModelAttempt(
  db: Database.Database,
  params: {
    executingRunId: string;
    lease?: LeaseToken;
    reserveMargin?: number;
    requestedMaxOutputTokens?: number;
    estimatedInputTokens?: number;
    providerMaxOutputTokens?: number | null;
    availableContextTokens?: number | null;
    nowMs?: number;
    /** Connection accepted at turn acceptance; re-authorized per request. */
    connectionId?: string | null;
    modelId?: string | null;
    /** Configuration revision captured at acceptance (legacy jobs: null). */
    acceptedConnectionRevision?: number | null;
    /**
     * Model context window for the final-payload fit rule (§window). When
     * set, the estimated input plus the clamped output reservation must fit
     * the window — not just the input budget — because tool results and
     * stage templates grow the real payload between rounds.
     */
    windowTokens?: number | null;
    /**
     * Resource dependencies bound to THIS request: every attachment/source
     * reference whose bytes are about to go out. Each must still be live
     * and authorized at the reservation-to-dispatch transition (audit
     * "between": deletion after preparation must stop later requests).
     */
    resourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }>;
  },
): ReserveAttemptResult {
  const nowMs = params.nowMs ?? Date.now();
  const margin = Math.max(0, params.reserveMargin ?? 0);

    const tx = db.transaction((): ReserveAttemptResult => {
    // Resource-liveness authorization (audit between): every attachment or
    // source whose content is bound to THIS request must still exist in
    // authoritative SQL. A cached snapshot or prepared payload cannot
    // confer access; deletion between rounds must block the next request.
    {
      for (const dep of params.resourceDeps) {
        if (dep.kind === "attachment") {
          const live = db.prepare("SELECT id FROM attachments WHERE id = ?").get(dep.id);
          if (!live) {
            return {
              ok: false,
              reason: "connection_unauthorized",
              message: `Attachment ${dep.id} was removed after this run started; later requests were stopped. Resend without it if intended.`,
            };
          }
        } else {
          const live = db.prepare("SELECT id FROM sources WHERE id = ?").get(dep.id);
          if (!live) {
            return {
              ok: false,
              reason: "connection_unauthorized",
              message: `Source ${dep.id} was removed after this run started; later requests were stopped. Resend without it if intended.`,
            };
          }
        }
      }
    }
    // Per-request authorization (check 8): the connection must still be
    // enabled and unmodified at the moment THIS request is reserved —
    // including investigation stages, tool-round follow-ups, validation
    // retries and child calls that bypass the outer per-round recheck.
    // Legacy jobs without an accepted revision only require enabled state.
    if (params.connectionId) {
      const conn = db
        .prepare("SELECT enabled, config_revision FROM connections WHERE id = ?")
        .get(params.connectionId) as { enabled: number; config_revision: number | null } | undefined;
      if (!conn) return { ok: false, reason: "connection_unauthorized", message: "Connection removed after this turn was accepted" };
      if (conn.enabled === 0) {
        return { ok: false, reason: "connection_unauthorized", message: "Connection was disabled after this turn was accepted" };
      }
      if (params.acceptedConnectionRevision != null && conn.config_revision != null && conn.config_revision !== params.acceptedConnectionRevision) {
        return {
          ok: false,
          reason: "connection_unauthorized",
          message: "Connection was reconfigured after this turn was accepted; reload the composer and resend",
        };
      }
    }
    const rootRunId = resolveRootRunId(db, params.executingRunId);
    if (!rootRunId) return { ok: false, reason: "not_found", message: "Run not found" };

    const execRun = db
      .prepare("SELECT id, state, consumed_json, connection_id, model_id FROM runs WHERE id = ?")
      .get(params.executingRunId) as
      | { id: string; state: string; consumed_json: string; connection_id: string | null; model_id: string | null }
      | undefined;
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

    // Active-time deadline check (audit Edit 0.4.1): the budget counts
    // ACTIVE time, matching the executors' accounting (execute-turn /
    // investigation persist run_control.active_elapsed_ms so paused time
    // does not burn budget). Charging raw time since root started_at
    // contradicted that: any run paused longer than maxWallClockMs failed
    // with wall_clock_exceeded the moment it resumed. The check reads the
    // durable active accumulator plus the current active segment; when no
    // run_control row exists (legacy chat runs), started_at remains the
    // conservative fallback.
    if (budget.maxWallClockMs > 0) {
      const controlRow = db
        .prepare("SELECT active_elapsed_ms FROM run_control WHERE run_id = ?")
        .get(rootRunId) as { active_elapsed_ms: number } | undefined;
      const storedActiveMs = controlRow?.active_elapsed_ms ?? 0;
      const activeElapsed =
        controlRow != null
          ? storedActiveMs
          : rootRun.started_at
            ? nowMs - new Date(rootRun.started_at).getTime()
            : 0;
      if (activeElapsed >= budget.maxWallClockMs) {
        return { ok: false, reason: "wall_clock_exceeded", message: "Active wall time limit reached" };
      }
    }

    // Sum unresolved reservations across active, uncertain, and usage-less
    // received attempts under this root so concurrent calls, uncertain dispatches,
    // and providers that omit usage frames can NEVER exceed the shared token cap (§2).
    // Once a received attempt reports a dimension (including real 0), that
    // dimension's hold releases and settled consumed usage takes over.
    const inFlight = db
      .prepare(
        `SELECT
           COALESCE(SUM(
             CASE
               WHEN state IN ('reserved', 'dispatched', 'uncertain') THEN reserved_output_tokens
               WHEN state = 'received' AND (usage_json IS NULL OR json_extract(usage_json, '$.outputTokens') IS NULL) THEN reserved_output_tokens
               ELSE 0
             END
           ), 0) AS out_res,
           COALESCE(SUM(
             CASE
               WHEN state IN ('reserved', 'dispatched', 'uncertain') THEN reserved_input_tokens
               WHEN state = 'received' AND (usage_json IS NULL OR json_extract(usage_json, '$.inputTokens') IS NULL) THEN reserved_input_tokens
               ELSE 0
             END
           ), 0) AS in_res
         FROM attempts
         WHERE root_run_id = ?`,
      )
      .get(rootRunId) as { out_res: number; in_res: number };

    const estIn = Math.max(0, Math.floor(params.estimatedInputTokens ?? 0));

    // Input token bound check (including unresolved reservations).
    if (budget.maxInputTokens != null) {
      const remainingIn = budget.maxInputTokens - consumed.inputTokens - inFlight.in_res;
      if (remainingIn <= 0 || (estIn > 0 && estIn > remainingIn)) {
        return {
          ok: false,
          reason: "token_limit_exceeded",
          message: `Input token budget exhausted (estimated ${estIn}, remaining ${Math.max(0, remainingIn)})`,
        };
      }
    }

    // Output token bound calculation:
    // remaining = rootLimit - settledUsage - unresolvedReservations - protectedSynthesis
    // allowed   = min(requestLimitOrDefault, providerLimit, remaining, availableContext)
    let allowedOutput = Math.max(1, Math.floor(params.requestedMaxOutputTokens ?? 4096));
    if (params.providerMaxOutputTokens != null && params.providerMaxOutputTokens > 0) {
      allowedOutput = Math.min(allowedOutput, Math.floor(params.providerMaxOutputTokens));
    }
    if (params.availableContextTokens != null) {
      if (params.availableContextTokens <= 0) {
        return {
          ok: false,
          reason: "token_limit_exceeded",
          message: "No remaining context window headroom for model output",
        };
      }
      allowedOutput = Math.min(allowedOutput, Math.floor(params.availableContextTokens));
    }
    if (budget.maxOutputTokens != null) {
      // Subordinate work (reserveMargin > 0) holds back at least 1 token (or a
      // bounded share) for the parent's final synthesis call.
      const protectedSynthesis = margin > 0 ? Math.max(1, Math.min(256, Math.floor(budget.maxOutputTokens / 4))) : 0;
      const remainingOut = budget.maxOutputTokens - consumed.outputTokens - inFlight.out_res - protectedSynthesis;
      if (remainingOut <= 0) {
        return { ok: false, reason: "token_limit_exceeded", message: "Output token budget exhausted" };
      }
      allowedOutput = Math.min(allowedOutput, remainingOut);
    }

    // Final-payload fit (§window): the accepted contract is that the actual
    // serialized request fits the model's context window. The estimate
    // covers the real messages and tool schemas (including tool results
    // appended after earlier rounds) plus the output cap about to be
    // reserved. Keep this separate from budget.maxInputTokens: a large
    // budget on a small-window model must still be refused. Must run AFTER
    // the output clamp so the projection uses the tokens actually held.
    if (params.windowTokens != null && params.windowTokens > 0) {
      const projected = estIn + allowedOutput;
      if (projected > Math.floor(params.windowTokens)) {
        return {
          ok: false,
          reason: "token_limit_exceeded",
          message: `Request cannot fit the model context window (estimated input ${estIn} + reserved output ${allowedOutput} exceeds ${Math.floor(params.windowTokens)}); reduce attachments, tool output or the output cap and resend`,
        };
      }
    }

    // Owner daily cap (E): the reservation is the enforcement point across
    // concurrent roots, child calls and retries. The cap counts settled
    // usage across ALL of the owner's runs for the calendar day plus every
    // unresolved reservation under this root; a request that cannot fit is
    // rejected BEFORE dispatch with a recoverable explanation.
    // Noesis is single-owner: the primary account owns the cap.
    const ownerRow = db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined;
    const capRow = ownerRow
      ? (db.prepare(`SELECT usage_cap_tokens_per_day AS cap FROM settings WHERE user_id = ?`).get(ownerRow.id) as
          | { cap: number | null }
          | undefined)
      : undefined;
    if (ownerRow && capRow?.cap != null && capRow.cap > 0) {
      const dayStart = new Date(nowMs);
      dayStart.setUTCHours(0, 0, 0, 0);
      // Reconciled holds keep their tokens enforceable: the hold row itself
      // carries settled_total_tokens while its input/output stay 0 (the
      // provider never reported real usage). Normal settlement instead
      // writes a separate usage row (input/output populated) and zeroes
      // settled_total_tokens on the hold — the CASE prevents double count.
      const settled = db
        .prepare(
          `SELECT COALESCE(SUM(
             CASE
               WHEN attempt_id IS NOT NULL AND state = 'settled' THEN COALESCE(settled_total_tokens, 0)
               ELSE input_tokens + output_tokens
             END
           ), 0) AS n FROM usage_ledger
           WHERE user_id = ? AND recorded_at >= ?`,
        )
        .get(ownerRow.id, dayStart.toISOString()) as { n: number };
      // The owner ledger is the single authority for daily admission (§5):
      // each unresolved attempt is represented by exactly one keyed hold.
      // Live attempt rows are NOT added again — that double count refused a
      // second 274-token request at a 550 cap (274 in both representations).
      // Anti-join not needed because every hold keys its attempt_id; legacy
      // attempts without holds were repaired by migration 14.
      const inFlightAll = db
        .prepare(
          `SELECT COALESCE(SUM(reserved_total_tokens), 0) AS n FROM usage_ledger
           WHERE state IN ('hold', 'uncertain') AND user_id = ?`,
        )
        .get(ownerRow.id) as { n: number };
      const projected = settled.n + inFlightAll.n + estIn + allowedOutput;
      if (projected > capRow.cap) {
        return {
          ok: false,
          reason: "daily_cap_exceeded",
          message: `Owner daily token cap reached (${settled.n} settled + ${inFlightAll.n} reserved; cap ${capRow.cap})`,
        };
      }
    }

    // Monetary spend caps (cost workstream §5; round-3 P0 §1): daily /
    // weekly / monthly windows over settled cost rows for the owner,
    // enforced on the same reservation path as the token cap.
    let reservedMoney: { amount: number; currency: string; priceVersion: string } | undefined;
    if (ownerRow) {
      const spendRow = db
        .prepare(
          `SELECT spend_cap_daily_amount, spend_cap_weekly_amount, spend_cap_monthly_amount, spend_cap_currency
           FROM settings WHERE user_id = ?`,
        )
        .get(ownerRow.id) as
        | { spend_cap_daily_amount: number | null; spend_cap_weekly_amount: number | null; spend_cap_monthly_amount: number | null; spend_cap_currency: string | null }
        | undefined;
      const caps: Array<[string, number | null, string]> = [
        ["daily", spendRow?.spend_cap_daily_amount ?? null, "UTC day"],
        ["weekly", spendRow?.spend_cap_weekly_amount ?? null, "UTC week"],
        ["monthly", spendRow?.spend_cap_monthly_amount ?? null, "UTC month"],
      ];
      // A cap is active whenever the amount is non-null — including 0, which
      // means "no spend allowed in this window" (monetary admission, round-3
      // P0 §1). Under ANY active cap an unpriceable destination is refused
      // before transport: missing/incomplete pricing and a missing or
      // unmatched currency are unknown liability, never zero. Without a cap
      // no money check runs and unpriced usage stays cost_status 'unknown'.
      const active = caps.filter(([, cap]) => cap != null) as Array<[string, number, string]>;
      // A cap can be enabled while an uncapped request is still pending.
      const connection = params.connectionId ?? execRun.connection_id;
      const model = params.modelId ?? execRun.model_id;
      const modelPricing = connection && model
        ? parsePricing((db.prepare("SELECT pricing_json FROM models WHERE connection_id = ? AND model_id = ?")
            .get(connection, model) as { pricing_json: string | null } | undefined)?.pricing_json)
        : null;
      const projection = projectWorstCaseCost(modelPricing, { inputTokens: estIn, outputTokens: allowedOutput });
      if (projection && modelPricing) reservedMoney = { ...modelPricing, ...projection };
      if (active.length > 0) {
        const now = new Date(nowMs);
        if (active.some(([, limit]) => limit === 0)) {
          return { ok: false, reason: "spend_cap_exceeded", message: "A zero spend cap blocks all model calls." };
        }
        if (!projection) {
          return {
            ok: false,
            reason: "spend_cap_exceeded",
            message: `Owner spend cap active and the destination model pricing is missing or incomplete; the cost of this dispatch cannot be bounded, so dispatch is blocked. Configure pricing or raise the cap after accounting for it.`,
          };
        }
        if (spendRow?.spend_cap_currency == null) {
          return {
            ok: false,
            reason: "spend_cap_exceeded",
            message: `Owner spend cap has no currency; enforcement cannot attribute settled amounts and refuses to aggregate unlike values. Set the cap currency or clear all caps.`,
          };
        }
        if (projection.currency !== spendRow.spend_cap_currency) {
          return {
            ok: false,
            reason: "spend_cap_exceeded",
            message: `Destination model prices in ${projection.currency} but the spend cap is in ${spendRow.spend_cap_currency}; unlike currencies cannot be compared, so dispatch is blocked`,
          };
        }
        // Money exposure = settled rows in the cap currency this window
        // (including rows converted at settlement from the reserved snapshot)
        // PLUS every unresolved money hold (they survive chat/run deletion).
        // Token holds are NEVER added to a money remainder: 595 reserved
        // tokens at 10 subunits/token is 5,950 subunits of exposure, not 595.
        const unknown = db.prepare(
          "SELECT 1 FROM usage_ledger WHERE user_id = ? AND attempt_id IS NOT NULL AND state IN ('hold','uncertain') AND (reserved_cost_amount IS NULL OR reserved_cost_currency IS NULL OR reserved_cost_currency <> ?) LIMIT 1"
        ).get(ownerRow.id, spendRow.spend_cap_currency);
        if (unknown) {
          return { ok: false, reason: "spend_cap_exceeded", message: "An unresolved charge has no comparable currency or amount. Reconcile it before dispatch." };
        }
        for (const [label, cap] of active) {
          const start = new Date(now);
          start.setUTCHours(0, 0, 0, 0);
          if (label === "weekly") start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7)); // Monday
          if (label === "monthly") start.setUTCDate(1);
          const currency = spendRow.spend_cap_currency;
          const settledCost = db
            .prepare(
              `SELECT COALESCE(SUM(cost_amount), 0) AS n, COALESCE(SUM(cost_remainder_micros), 0) AS remainder FROM usage_ledger
               WHERE user_id = ? AND recorded_at >= ? AND cost_currency = ?`,
            )
            .get(ownerRow.id, start.toISOString(), currency) as { n: number; remainder: number };
          const heldMoney = db
            .prepare(
              `SELECT COALESCE(SUM(reserved_cost_amount), 0) AS n FROM usage_ledger
               WHERE state IN ('hold','uncertain') AND user_id = ? AND reserved_cost_currency = ?`,
            )
            .get(ownerRow.id, currency) as { n: number };
          const remaining = cap - settledCost.n - Math.ceil(settledCost.remainder / 1_000_000) - heldMoney.n;
          if (projection.amount > remaining) {
            return {
              ok: false,
              reason: "spend_cap_exceeded",
              message: `Owner ${label} spend cap reached (worst-case projection ${projection.amount} + ${settledCost.n} settled + ${heldMoney.n} reserved exceeds remaining ${Math.max(0, remaining)} of ${cap} ${currency} since ${start.toISOString()})`,
            };
          }
        }
      }

      // Per-schedule cost cap (automations): enforced here so the limit the
      // UI stores is a real engine boundary, not a displayed number. Same
      // discipline as owner caps: settled rows + unresolved holds in the
      // cap's currency, worst-case projection counted at admission, and
      // refuse rather than guess when currency or pricing is unknown.
      const scheduleCap = budget.maxCostAmount;
      const scheduleCurrency = budget.maxCostCurrency;
      if (scheduleCap != null) {
        if (!projection || !modelPricing) {
          return {
            ok: false,
            reason: "spend_cap_exceeded",
            message: "Schedule cost cap is active and the destination model pricing is missing or incomplete; the cost of this dispatch cannot be bounded. Configure pricing or raise the schedule cap.",
          };
        }
        if (scheduleCurrency == null) {
          return { ok: false, reason: "spend_cap_exceeded", message: "Schedule cost cap has no currency; refusing to aggregate unlike values." };
        }
        if (projection.currency !== scheduleCurrency) {
          return {
            ok: false,
            reason: "spend_cap_exceeded",
            message: `Destination model prices in ${projection.currency} but the schedule cost cap is in ${scheduleCurrency}; unlike currencies cannot be compared`,
          };
        }
        // Scope BOTH legs to this schedule's run TREE (root + children):
        // the held query keyed on user_id aggregated every unrelated
        // in-flight hold of the owner, starving the schedule's cap.
        const scheduleSettled = db
          .prepare(
            `SELECT COALESCE(SUM(cost_amount), 0) AS n FROM usage_ledger
             WHERE (run_id = ? OR run_id IN (SELECT id FROM runs WHERE root_run_id = ?))
               AND cost_currency = ? AND state IS NOT 'hold'`,
          )
          .get(rootRunId, rootRunId, scheduleCurrency) as { n: number };
        const scheduleHeld = db
          .prepare(
            `SELECT COALESCE(SUM(reserved_cost_amount), 0) AS n FROM usage_ledger
             WHERE state IN ('hold','uncertain')
               AND (run_id = ? OR run_id IN (SELECT id FROM runs WHERE root_run_id = ?))
               AND reserved_cost_currency = ?`,
          )
          .get(rootRunId, rootRunId, scheduleCurrency) as { n: number };
        const remainingSchedule = scheduleCap - scheduleSettled.n - scheduleHeld.n;
        if (projection.amount > remainingSchedule) {
          return {
            ok: false,
            reason: "spend_cap_exceeded",
            message: `Schedule cost cap reached (projection ${projection.amount} + ${scheduleSettled.n} settled + ${scheduleHeld.n} reserved exceeds remaining ${Math.max(0, remainingSchedule)} of ${scheduleCap} ${scheduleCurrency})`,
          };
        }
      }
    }

    // Legacy fail-closed (§legacy-chat): a queued job without the accepted
    // revision cannot authorize dispatch against whatever the connection is
    // configured to NOW. A missing historical revision is unrecoverable
    // from today's state — the row predates destination binding. Stop
    // before any I/O with a recoverable resubmit explanation. (Jobs saved
    // before config revisions existed are preserved read-only in history.)
    if (params.connectionId && params.acceptedConnectionRevision == null) {
      const cfgRow = db
        .prepare("SELECT config_revision FROM connections WHERE id = ?")
        .get(params.connectionId) as { config_revision: number | null } | undefined;
      if (cfgRow && cfgRow.config_revision != null) {
        return {
          ok: false,
          reason: "connection_unauthorized",
          message: "This run predates destination binding and has no accepted connection revision; resend the turn to bind it to the current destination",
        };
      }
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
      `INSERT INTO attempts (
         id, run_id, root_run_id, state, kind, usage_json, outcome_unknown,
         created_at, dispatched_at, received_at, cost_status,
         reserved_output_tokens, reserved_input_tokens
       ) VALUES (?, ?, ?, 'reserved', 'model_call', NULL, 0, ?, NULL, NULL, 'unknown', ?, ?)`,
    ).run(attemptId, params.executingRunId, rootRunId, nowIso, allowedOutput, estIn);

    // Durable accounting (audit holds): every reservation opens an
    // owner-scoped ledger hold that survives chat deletion (usage_ledger has
    // no FK to runs). Closed at settlement (usage-reported) or reconciled as
    // a lasting hold when usage never arrives.
    if (ownerRow) {
      db.prepare(
        `INSERT INTO usage_ledger (id, user_id, run_id, attempt_id, reserved_total_tokens, state, recorded_at,
           reserved_cost_amount, reserved_cost_currency, reserved_price_version, reserved_pricing_json)
         VALUES (?, ?, ?, ?, ?, 'hold', ?, ?, ?, ?, ?)`,
      ).run(
        "ledger-" + attemptId,
        ownerRow.id,
        rootRunId,
        attemptId,
        estIn + allowedOutput,
        nowIso,
        reservedMoney?.amount ?? null,
        reservedMoney?.currency ?? null,
        reservedMoney?.priceVersion ?? null,
        reservedMoney ? JSON.stringify(reservedMoney) : null,
      );
    }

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
      allowedMaxOutputTokens: allowedOutput,
    };
  });

  return tx();
}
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
