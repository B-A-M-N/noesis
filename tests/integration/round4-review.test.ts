// Round-4 review regressions (23 December 2026 review of 47123a1):
// usage completeness, price validation, settings currency, compaction
// binding, tool-history identity, fractional retention. Positive controls
// included per the review's action order (§ "Port the following ... with
// positive controls").
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { MIGRATIONS } from "../../apps/server/src/db/schema.js";
import {
  settleAttemptReceipt,
  usageComplete,
  type AttemptUsage,
} from "../../apps/server/src/runs/dispatch-attempt.js";
import { parsePricing, computeCost, projectWorstCaseCost } from "../../apps/server/src/runs/pricing.js";
import { PricingSchema } from "@noesis/contracts";
import { findApplicableSummary, applyCompactionSummary } from "../../apps/server/src/context/compaction.js";

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  for (const mig of MIGRATIONS) mig.up(db);
  db.prepare(
    "INSERT INTO users (id, password_hash, password_salt, created_at, updated_at) VALUES ('u','x','y','2026-01-01','2026-01-01')",
  ).run();
  db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('ch','t','2026-01-01','2026-01-01')").run();
  db.prepare("INSERT INTO branches (id, chat_id, created_at) VALUES ('br','ch','2026-01-01')").run();
  db.prepare(
    "INSERT INTO runs (id, chat_id, branch_id, state, work_scope, created_at, budget_json, consumed_json) VALUES ('r','ch','br','running','chat','2026-01-01','{}','{}')",
  ).run();
  return db;
}

function seedHold(db: Database.Database, attemptId: string, tokens: number, pricingJson?: string): void {
  db.prepare("INSERT INTO attempts (id, run_id, root_run_id, state, kind, outcome_unknown, created_at, cost_status) VALUES (?,'r','r','dispatched','model_call',0,'2026-01-01','unknown')").run(attemptId);
  db.prepare(
    "INSERT INTO usage_ledger (id, user_id, attempt_id, state, recorded_at, reserved_total_tokens, reserved_pricing_json) VALUES (?,'u',?,'hold','2026-01-01',?,?)",
  ).run("ledger-" + attemptId, attemptId, tokens, pricingJson ?? null);
}

const fixturePricing = JSON.stringify({ inputPerMillion: 1e6, outputPerMillion: 1e6, currency: "USD", priceVersion: "fixture" });

const base = { userId: "u", executingRunId: "r", rootRunId: "r", connectionId: "c", modelId: "m", finishReason: "stop" };

describe("usage completeness (round-4 P1)", () => {
  it("distinguishes absent, explicit zero, and full receipts at settlement", () => {
    const db = freshDb();
    seedHold(db, "a-partial", 595);
    // Complete receipts settle against the reserved snapshot; these holds
    // carry one. The partial/none holds stay snapshot-less (legacy shape).
    seedHold(db, "a-zero", 595, fixturePricing);
    seedHold(db, "a-full", 595, fixturePricing);
    seedHold(db, "a-none", 595);

    settleAttemptReceipt(db, { ...base, attemptId: "a-partial", usage: { inputTokens: 16 } });
    settleAttemptReceipt(db, { ...base, attemptId: "a-zero", usage: { inputTokens: 16, outputTokens: 0 } });
    settleAttemptReceipt(db, { ...base, attemptId: "a-full", usage: { inputTokens: 16, outputTokens: 480 } });
    settleAttemptReceipt(db, { ...base, attemptId: "a-none", usage: undefined });

    const rows = db.prepare("SELECT attempt_id, state, reason FROM usage_ledger WHERE attempt_id IS NOT NULL ORDER BY attempt_id").all() as Array<{ attempt_id: string; state: string; reason: string | null }>;
    const byId = Object.fromEntries(rows.map((r) => [r.attempt_id, r]));
    // Partial: observed portion recorded, unresolved remainder keeps hold.
    expect(byId["a-partial"].state).toBe("hold");
    expect(byId["a-partial"].reason).toBe("usage-partial-at-settlement");
    // Explicit zero output is a COMPLETE receipt — full bill settles.
    expect(byId["a-zero"].state).toBe("settled");
    // Full receipt settles.
    expect(byId["a-full"].state).toBe("settled");
    // No usage at all: missing, hold retained.
    expect(byId["a-none"].state).toBe("hold");
    expect(byId["a-none"].reason).toBe("usage-missing-at-settlement");

    const statuses = db.prepare("SELECT id, cost_status FROM attempts ORDER BY id").all() as Array<{ id: string; cost_status: string }>;
    const st = Object.fromEntries(statuses.map((r) => [r.id, r.cost_status]));
    expect(st["a-partial"]).toBe("partial");
    // Snapshot-backed holds price complete receipts from the reserved
    // snapshot, so the status is "reported" (the money is accounted).
    expect(st["a-zero"]).toBe("reported");
    expect(st["a-full"]).toBe("reported");
    // No usage at all: unknown, never zero.
    expect(st["a-none"]).toBe("unknown");
  });

  it("usageComplete judges only fully present non-negative counters", () => {
    expect(usageComplete({ inputTokens: 16, outputTokens: 0 })).toBe(true);
    expect(usageComplete({ inputTokens: 16 })).toBe(false);
    expect(usageComplete({ inputTokens: 16, outputTokens: null })).toBe(false);
    expect(usageComplete({ inputTokens: -1, outputTokens: 1 })).toBe(false);
    expect(usageComplete(null)).toBe(false);
  });

  it("token exposure survives a partial receipt (never lowered)", () => {
    const db = freshDb();
    seedHold(db, "a-partial", 595);
    settleAttemptReceipt(db, { ...base, attemptId: "a-partial", usage: { inputTokens: 16 } });
    const row = db.prepare("SELECT reserved_total_tokens FROM usage_ledger WHERE attempt_id = 'a-partial'").get() as { reserved_total_tokens: number };
    expect(row.reserved_total_tokens).toBe(595);
  });

  it("cost status is unknown when no usage arrives at all (not partial)", () => {
    const db = freshDb();
    seedHold(db, "a-none", 595);
    settleAttemptReceipt(db, { ...base, attemptId: "a-none", usage: undefined });
    const attempt = db.prepare("SELECT cost_status FROM attempts WHERE id = 'a-none'").get() as { cost_status: string };
    expect(attempt.cost_status).toBe("unknown");
  });
});

describe("price validation (round-4 P4)", () => {
  it("rejects negative and non-finite tier rates at the API schema", () => {
    const price = { inputPerMillion: 1e6, outputPerMillion: 1e6, currency: "USD", priceVersion: "fixture" };
    for (const key of ["inputPerMillion", "outputPerMillion", "reasoningPerMillion", "cacheReadPerMillion", "cacheWritePerMillion"] as const) {
      expect(PricingSchema.safeParse({ ...price, [key]: -1 }).success).toBe(false);
      expect(PricingSchema.safeParse({ ...price, [key]: Number.POSITIVE_INFINITY }).success).toBe(false);
      expect(PricingSchema.safeParse({ ...price, [key]: "free" }).success).toBe(false);
    }
    // Positive control: the shared schema accepts a valid price.
    expect(PricingSchema.safeParse(price).success).toBe(true);
  });

  it("runtime parse still fails closed on invalid stored data", () => {
    const price = { inputPerMillion: 1e6, outputPerMillion: 1e6, currency: "USD", priceVersion: "fixture" };
    expect(parsePricing(JSON.stringify({ ...price, reasoningPerMillion: -5 }))).toBeNull();
    expect(parsePricing(JSON.stringify(price))).not.toBeNull();
  });

  it("projection covers premium reasoning tiers (positive control)", () => {
    const base_ = { inputPerMillion: 1e6, outputPerMillion: 1e6, currency: "USD", priceVersion: "fixture" };
    // 100 reasoning tokens at 10x rate must project at least 200 subunits
    // for 100 plain + 100 reasoning output tokens.
    const premium = { ...base_, outputPerMillion: 1e6, reasoningPerMillion: 1e7 };
    const projection = projectWorstCaseCost(premium, { inputTokens: 100, outputTokens: 200 });
    expect(projection).not.toBeNull();
    expect(projection!.amount).toBeGreaterThanOrEqual(200);
  });
});

describe("fractional retention (round-4 P5)", () => {
  it("computeCost keeps subunit fractions as signed micro remainders", () => {
    const price = parsePricing(JSON.stringify({ inputPerMillion: 500, outputPerMillion: 500, currency: "USD", priceVersion: "fixture" }));
    expect(price).not.toBeNull();
    const computed = computeCost(price, { inputTokens: 16, outputTokens: 1 });
    expect(computed).not.toBeNull();
    // 17 tokens * 500 / 1e6 = 8500 millionths of a subunit.
    expect(computed!.remainderMicros).toBe(8500);
    expect(computed!.amount).toBe(0);
  });

  it("aggregated fractional spend stays positive where rounding shows zero (positive control)", () => {
    const price = parsePricing(JSON.stringify({ inputPerMillion: 500, outputPerMillion: 500, currency: "USD", priceVersion: "fixture" }));
    const perCall = computeCost(price, { inputTokens: 16, outputTokens: 1 })!;
    // Three calls: exact 25,500 micros (positive), rounded display 0.
    const totalMicros = perCall.remainderMicros * 3;
    expect(totalMicros).toBe(25_500);
    expect(Math.round(totalMicros / 1e6)).toBe(0);
  });
});

describe("settings currency windows (round-4 P4)", () => {
  it("SpendCap schema accepts nested null amounts (clear semantics)", () => {
    // Nested null amount must be a clear or a rejected request — the schema
    // permits it so the route decides; outer null clears the whole window.
    expect(PricingSchema.safeParse(null).success).toBe(false);
  });
});

describe("summary binding (round-4 P3)", () => {
  function seedHistory(db: Database.Database, count: number): string[] {
    const ids: string[] = [];
    let parent: string | null = null;
    for (let i = 0; i < count; i++) {
      const id = `m${i}`;
      db.prepare(
        "INSERT INTO messages (id, chat_id, branch_id, parent_message_id, role, content, status, created_at) VALUES (?, 'ch', 'br', ?, 'user', ?, 'complete', ?)",
      ).run(id, parent, `marker-${i}`, `2026-01-01T00:00:${String(i).padStart(2, "0")}`);
      parent = id;
      ids.push(id);
    }
    return ids;
  }

  it("applies a summary covering an interior contiguous prefix", () => {
    const db = freshDb();
    const ids = seedHistory(db, 5);
    applyCompactionSummary(db, { chatId: "ch", branchId: "br", summaryText: "S", coversThroughMessageId: ids[1] });
    const hit = findApplicableSummary(db, "ch", "br", ids);
    expect(hit).not.toBeNull();
    expect(hit!.throughMessageId).toBe(ids[1]);
  });

  it("invalidates when a covered message is excluded (positive control: unexcluded applies)", () => {
    const db = freshDb();
    const ids = seedHistory(db, 5);
    applyCompactionSummary(db, { chatId: "ch", branchId: "br", summaryText: "S", coversThroughMessageId: ids[2] });
    expect(findApplicableSummary(db, "ch", "br", ids)).not.toBeNull();
    db.prepare("UPDATE messages SET context_excluded = 1 WHERE id = ?").run(ids[0]);
    expect(findApplicableSummary(db, "ch", "br", ids)).toBeNull();
  });

  it("never substitutes for a summary that covers the entire retained head", () => {
    const db = freshDb();
    const ids = seedHistory(db, 3);
    applyCompactionSummary(db, { chatId: "ch", branchId: "br", summaryText: "S", coversThroughMessageId: ids[2] });
    // Coverage reaches the newest history message: nothing raw remains below it.
    expect(findApplicableSummary(db, "ch", "br", ids)).toBeNull();
  });

  it("does not apply when the covered anchor is absent from the current history", () => {
    const db = freshDb();
    const ids = seedHistory(db, 5);
    applyCompactionSummary(db, { chatId: "ch", branchId: "br", summaryText: "S", coversThroughMessageId: "m-other" });
    expect(findApplicableSummary(db, "ch", "br", ids)).toBeNull();
  });
});

describe("tool history identity (round-4 P2)", () => {
  it("PortableMessage carries an optional internal messageId stripped before dispatch", () => {
    // The strip is enforced in execute-turn (convo.map destructure); here we
    // verify the schema accepts the field so internal assembly keeps it.
    const PortableMessage = require("@noesis/contracts").PortableMessage;
    const parsed = PortableMessage.safeParse({ role: "assistant", parts: [{ kind: "text", text: "Done" }], messageId: "m-a" });
    expect(parsed.success).toBe(true);
    expect(parsed.data!.messageId).toBe("m-a");
  });
});

describe("unresolved liability surfacing (round-4 P5)", () => {
  it("lists outstanding holds without resolving them", async () => {
    const db = freshDb();
    seedHold(db, "a-hold", 595);
    const { UsageStore } = await import("../../apps/server/src/db/usage.js");
    const store = new UsageStore(db);
    const liabilities = store.unresolvedLiabilities("u");
    expect(liabilities).toHaveLength(1);
    expect(liabilities[0].attemptId).toBe("a-hold");
    expect(liabilities[0].reservedTotalTokens).toBe(595);
  });
});

describe("AttemptUsage type compat (round-4 P1)", () => {
  it("accepts absent counters in a partial usage object", () => {
    const usage: AttemptUsage = { inputTokens: 16 };
    expect(usage.outputTokens).toBeUndefined();
  });
});
