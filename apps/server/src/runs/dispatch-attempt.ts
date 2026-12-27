import type Database from "better-sqlite3";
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
export function usageComplete(usage: AttemptUsage | null | undefined): boolean {
  return !!usage && typeof usage.inputTokens === "number" && usage.inputTokens >= 0
    && typeof usage.outputTokens === "number" && usage.outputTokens >= 0;
}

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

/**
 * Mark an already-dispatched attempt uncertain on transport/crash failure.
 * Preserves the model-call reservation so an uncertain billed call is never
 * silently replayed or refunded.
 */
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
