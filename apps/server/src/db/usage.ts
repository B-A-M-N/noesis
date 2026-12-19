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

  sumUsage(userId: string, sinceIso: string): { inputTokens: number; outputTokens: number; costAmount: number | null } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens,
                SUM(cost_amount) AS cost_amount
         FROM usage_ledger WHERE user_id = ? AND recorded_at >= ?`,
      )
      .get(userId, sinceIso) as { input_tokens: number; output_tokens: number; cost_amount: number | null };
    return { inputTokens: row.input_tokens, outputTokens: row.output_tokens, costAmount: row.cost_amount };
  }
}
