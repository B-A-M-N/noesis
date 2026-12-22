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
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    costAmount: number | null;
    costCurrency: string | null;
    priceVersion: string | null;
  }): void {
    this.db.prepare(
      `INSERT INTO usage_ledger (id, user_id, run_id, connection_id, model_id, input_tokens, output_tokens, reasoning_tokens,
        cached_input_tokens, cache_write_input_tokens, cost_amount, cost_currency, price_version, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId("use"),
      input.userId,
      input.runId,
      input.connectionId,
      input.modelId,
      input.inputTokens,
      input.outputTokens,
      input.reasoningTokens,
      input.cachedInputTokens ?? 0,
      input.cacheWriteInputTokens ?? 0,
      input.costAmount,
      input.costCurrency,
      input.priceVersion,
      new Date().toISOString(),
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
    const cacheAware = row.input_tokens > 0;
    return {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cachedInputTokens: row.cached_input_tokens,
      cacheWriteInputTokens: row.cache_write_input_tokens,
      reasoningTokens: row.reasoning_tokens,
      cacheHitPercent: cacheAware && row.input_tokens > 0
        ? Math.round((row.cached_input_tokens / row.input_tokens) * 100)
        : null,
    };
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
                SUM(cost_amount) AS cost_amount, COALESCE(MAX(cost_currency), '') AS cost_currency
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?
         GROUP BY ${col} ORDER BY cost_amount DESC`,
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
        `SELECT COALESCE(cost_currency, 'unknown') AS currency, SUM(cost_amount) AS amount
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ? AND cost_amount IS NOT NULL
         GROUP BY COALESCE(cost_currency, 'unknown') ORDER BY currency`,
      )
      .all(userId, sinceIso) as Array<{ currency: string; amount: number }>;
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
      costByCurrency: currencyRows,
      unpricedCount: unpriced.n,
    };
  }
}
