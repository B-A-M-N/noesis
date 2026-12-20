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
    costAmount: number | null;
    costCurrency: string | null;
    priceVersion: string | null;
  }): void {
    this.db.prepare(
      `INSERT INTO usage_ledger (id, user_id, run_id, connection_id, model_id, input_tokens, output_tokens, reasoning_tokens,
        cost_amount, cost_currency, price_version, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId("use"),
      input.userId,
      input.runId,
      input.connectionId,
      input.modelId,
      input.inputTokens,
      input.outputTokens,
      input.reasoningTokens,
      input.costAmount,
      input.costCurrency,
      input.priceVersion,
      new Date().toISOString(),
    );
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
