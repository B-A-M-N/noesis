import type Database from "better-sqlite3";
import { newId } from "@noesis/sources/util";

export class UsageStore {
  constructor(private readonly db: Database.Database) {}

  recordUsage(input: {
    userId: string;
    runId: string | null;
    connectionId: string | null;
    modelId: string | null;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedInputTokens?: number | null;
    cacheWriteInputTokens?: number | null;
    costRemainderMicros?: number;
    costAmount: number | null;
    costCurrency: string | null;
    priceVersion: string | null;
    /** Cache telemetry availability (round-3 P1): true when the provider
     * frame actually carried cache counters (measured zero included). Absent
     * fields — cachedInputTokens/cacheWriteInputTokens undefined — persist
     * as NULL so a missing frame is never read back as a measured zero and
     * cache-hit coverage stays honest. */
    cacheTelemetryPresent?: boolean;
  }): void {
    const telemetry = input.cacheTelemetryPresent ?? (input.cachedInputTokens != null || input.cacheWriteInputTokens != null);
    this.db.prepare(
      `INSERT INTO usage_ledger (id, user_id, run_id, connection_id, model_id, input_tokens, output_tokens, reasoning_tokens,
        cached_input_tokens, cache_write_input_tokens, cost_amount, cost_currency, price_version, recorded_at, state, cost_remainder_micros)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'settled', ?)`,
    ).run(
      newId("use"),
      input.userId,
      input.runId,
      input.connectionId,
      input.modelId,
      input.inputTokens,
      input.outputTokens,
      input.reasoningTokens,
      // Telemetry distinction (round-3 P1): a frame that carried counters
      // persists its measured values (zero included); a frame without them
      // persists NULL so coverage math never counts silence as a zero tier.
      telemetry ? input.cachedInputTokens ?? null : null,
      telemetry ? input.cacheWriteInputTokens ?? null : null,
      input.costAmount,
      input.costCurrency,
      input.priceVersion,
      new Date().toISOString(),
      input.costRemainderMicros ?? 0,
    );
  }

  /** Cache-aware dashboard rollup for one window: cache hits, writes,
   * reasoning tokens, per-model and per-connection splits. */
  cacheSummary(userId: string, sinceIso: string): {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    reasoningTokens: number;
    /** 0–100; null when no cache-aware rows exist. */
    cacheHitPercent: number | null;
    /** Rows in the window whose provider frames actually carried cache
     * counters vs rows total (round-3 P1): hit percentages next to their
     * coverage, so missing telemetry is visible instead of silent. */
    telemetryCoverage: { withTelemetry: number; total: number };
  } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
                COALESCE(SUM(cache_write_input_tokens), 0) AS cache_write_input_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?`,
      )
      .get(userId, sinceIso) as {
        input_tokens: number;
        output_tokens: number;
        cached_input_tokens: number;
        cache_write_input_tokens: number;
        reasoning_tokens: number;
      };
    const coverage = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN cached_input_tokens IS NOT NULL THEN input_tokens ELSE 0 END),0) AS measured_input,
                SUM(CASE WHEN cached_input_tokens IS NOT NULL OR cache_write_input_tokens IS NOT NULL THEN 1 ELSE 0 END) AS with_telemetry
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ? AND attempt_id IS NULL`,
      )
      .get(userId, sinceIso) as { total: number; measured_input: number; with_telemetry: number | null };
    return {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteInputTokens: row.cache_write_input_tokens,
      reasoningTokens: row.reasoning_tokens,
      cacheHitPercent: coverage.measured_input > 0
        ? Math.round((row.cached_input_tokens / coverage.measured_input) * 100)
        : null,
      telemetryCoverage: { withTelemetry: coverage.with_telemetry ?? 0, total: coverage.total },
    };
  }

  /** Outstanding unresolved money holds (round-4 review P5): owner-visible
   * liabilities that cap admission counts against. Never auto-cleared; an
   * audited reconciliation action must resolve each one explicitly. */
  unresolvedLiabilities(userId: string): Array<{
    attemptId: string;
    state: string;
    reason: string | null;
    reservedCostAmount: number | null;
    reservedCostCurrency: string | null;
    reservedPriceVersion: string | null;
    reservedTotalTokens: number | null;
    recordedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT attempt_id, state, reason, reserved_cost_amount, reserved_cost_currency,
                reserved_price_version, reserved_total_tokens, recorded_at
         FROM usage_ledger
         WHERE user_id = ? AND state IN ('hold', 'uncertain') AND attempt_id IS NOT NULL
         ORDER BY recorded_at ASC`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
        attemptId: r.attempt_id as string,
        state: r.state as string,
        reason: (r.reason as string | null) ?? null,
        reservedCostAmount: (r.reserved_cost_amount as number | null) ?? null,
        reservedCostCurrency: (r.reserved_cost_currency as string | null) ?? null,
        reservedPriceVersion: (r.reserved_price_version as string | null) ?? null,
        reservedTotalTokens: (r.reserved_total_tokens as number | null) ?? null,
        recordedAt: r.recorded_at as string,
      }));
  }

  /** Cost + token totals grouped by one dimension column over a window. */
  breakdown(userId: string, sinceIso: string, dimension: "model_id" | "connection_id" | "run_id"): Array<{
    key: string | null;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    costAmount: number | null;
    costCurrency: string | null;
  }> {
    const col = dimension === "model_id" ? "model_id" : dimension === "connection_id" ? "connection_id" : "run_id";
    const rows = this.db
      .prepare(
        `SELECT ${col} AS key, COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
                ROUND(SUM(cost_amount) + SUM(cost_remainder_micros) / 1000000.0) AS cost_amount, COALESCE(cost_currency, '') AS cost_currency
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?
         AND attempt_id IS NULL GROUP BY ${col}, cost_currency ORDER BY cost_amount DESC`,
      )
      .all(userId, sinceIso) as Array<{
        key: string | null;
        input_tokens: number;
        output_tokens: number;
        cached_input_tokens: number;
        cost_amount: number | null;
        cost_currency: string;
      }>;
    return rows.map((r) => ({
      key: r.key,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cachedInputTokens: r.cached_input_tokens,
      costAmount: r.cost_amount,
      costCurrency: r.cost_currency || null,
    }));
  }

  sumUsage(userId: string, sinceIso: string): {
    inputTokens: number;
    outputTokens: number;
    costAmount: number | null;
    /** Exact aggregated cost in MILLIONTHS of a subunit (signed remainder
     * included) for the single known currency — small positive fractional
     * spend stays distinguishable from zero when rounded display shows 0
     * (round-4 review P5). */
    exactCostMicros: number | null;
    /** Token totals grouped per currency; mixing currencies into one number is meaningless. */
    costByCurrency: Array<{ currency: string; amount: number }>;
    /** Settled rows with no price information at all (distinct from amount 0). */
    unpricedCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
                SUM(cost_amount) AS cost_amount
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?`,
      )
      .get(userId, sinceIso) as { input_tokens: number; output_tokens: number; cost_amount: number | null };
    // Per-currency totals (§D): costs in different currencies are separate
    // sums; the flat costAmount only remains meaningful when one currency
    // is present (or none).
    const currencyRows = this.db
      .prepare(
        `SELECT COALESCE(cost_currency, 'unknown') AS currency, ROUND(SUM(cost_amount) + SUM(cost_remainder_micros) / 1000000.0) AS amount,
                SUM(cost_amount) * 1000000 + SUM(cost_remainder_micros) AS exact_micros
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ? AND cost_amount IS NOT NULL
         GROUP BY COALESCE(cost_currency, 'unknown') ORDER BY currency`,
      )
      .all(userId, sinceIso) as Array<{ currency: string; amount: number; exact_micros: number | null }>;
    const unpriced = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM usage_ledger
         WHERE user_id = ? AND recorded_at >= ? AND cost_amount IS NULL
           AND (input_tokens > 0 OR output_tokens > 0)`,
      )
      .get(userId, sinceIso) as { n: number };
    // Compatibility scalar (audit currency): only meaningful for exactly one
    // known currency. Mixed currencies or an unknown unit must NOT collapse
    // into a single number the UI could render as a total.
    const distinctCurrencies = new Set(currencyRows.map((c) => c.currency));
    const singleKnown = distinctCurrencies.size === 1 && !distinctCurrencies.has("unknown") ? currencyRows[0]! : null;
    return {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      costAmount: singleKnown ? singleKnown.amount : null,
      exactCostMicros: singleKnown ? singleKnown.exact_micros : null,
      costByCurrency: currencyRows,
      unpricedCount: unpriced.n,
    };
  }
}
