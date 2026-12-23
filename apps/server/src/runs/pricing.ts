// Cache-aware cost computation. Single responsibility: convert settled
// token counts into money using the model's stored pricing. No I/O, no DB —
// callers pass pricing JSON and token counts. All amounts are integer
// subunits of the pricing currency (same convention as Money in contracts).

export interface CachePricing {
  inputPerMillion: number | null;
  outputPerMillion: number | null;
  reasoningPerMillion?: number | null;
  /** Cache-read price per million. null/absent = unknown tier, NOT a free
   * or discounted one — cost stays computable only when no cached tokens
   * were actually served (see computeCost). */
  cacheReadPerMillion?: number | null;
  /** Cache-write price per million. null/absent = unknown; falls back to
   * the input rate only because writes are part of billable input. */
  cacheWritePerMillion?: number | null;
  currency: string;
  priceVersion: string;
}

export interface TokenCounts {
  /** Absent/null = the provider frame did not carry the counter (unknown,
   * not zero). computeCost only prices observed counters. */
  inputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheWriteInputTokens?: number | null;
}

export interface ComputedCost {
  /** Signed fractional remainder relative to amount, in millionths of a subunit. */
  remainderMicros: number;
  /** Integer subunits. */
  amount: number;
  currency: string;
  priceVersion: string;
  /** Equivalent full-price input tokens avoided by caching (informational). */
  cachedSavingsInputTokens: number;
}

/**
 * Compute cost from token counts and pricing. Uncached input is
 * `inputTokens - cachedInputTokens - cacheWriteInputTokens`; cache-read and
 * cache-write buckets are priced separately at DECLARED rates. No universal
 * discount/multiplier assumptions:
 * - reported cached tokens without a declared read rate → null (unknown, never invent);
 * - cache writes bill at the declared write rate, else the input rate (writes are
 *   input — documented default policy; a declared rate always wins);
 * - missing cache telemetry (fields absent) is distinct from a reported zero
 *   (fields present, 0) — telemetry absence never implies a zero-price tier.
 * Returns null when pricing is absent, incomplete, or cannot cover the
 * reported token mix — callers keep cost_status 'unknown' in that case.
 */
export function computeCost(pricing: CachePricing | null | undefined, tokens: TokenCounts): ComputedCost | null {
  if (!pricing) return null;
  const { inputPerMillion, outputPerMillion } = pricing;
  if (inputPerMillion == null || outputPerMillion == null || !validRates(pricing)) return null;

  const cachedReported = tokens.cachedInputTokens;
  const cacheWriteReported = tokens.cacheWriteInputTokens;
  const inputTotal = Math.max(0, tokens.inputTokens ?? 0);
  const cached = Math.min(cachedReported ?? 0, inputTotal);
  const cacheWrite = Math.min(cacheWriteReported ?? 0, Math.max(0, inputTotal - cached));
  const plainInput = Math.max(0, inputTotal - cached - cacheWrite);

  // A cache tier actually used requires a declared rate; without one the
  // billable amount is unknowable (0.9x/1.25x guesses are not accounting).
  if (cached > 0 && pricing.cacheReadPerMillion == null) return null;

  const readRate = pricing.cacheReadPerMillion ?? null;
  const writeRate = pricing.cacheWritePerMillion ?? inputPerMillion;
  const reasoningRate = pricing.reasoningPerMillion ?? outputPerMillion;
  // Reasoning tokens are part of output for most providers; avoid double-count.
  const plainOutput = Math.max(0, (tokens.outputTokens ?? 0) - (tokens.reasoningTokens ?? 0));
  const reasoning = tokens.reasoningTokens ?? 0;

  // Subunit fractions preserved until aggregation (no per-bucket rounding).
  const billable =
    (plainInput / 1_000_000) * inputPerMillion +
    (cached / 1_000_000) * (readRate ?? inputPerMillion) +
    (cacheWrite / 1_000_000) * writeRate +
    (plainOutput / 1_000_000) * outputPerMillion +
    (reasoning / 1_000_000) * reasoningRate;

  // Cache savings in equivalent full-price input tokens; 0 when the tier is
  // unknown or the read rate is not cheaper than the input rate.
  const cachedSavingsInputTokens =
    readRate != null && inputPerMillion > 0 ? Math.max(0, Math.round(cached * (1 - readRate / inputPerMillion))) : 0;

  if (!Number.isSafeInteger(Math.round(billable * 1_000_000)) || billable < 0) return null;
  const amount = Math.round(billable);
  return {
    amount,
    remainderMicros: Math.round((billable - amount) * 1_000_000),
    currency: pricing.currency,
    priceVersion: pricing.priceVersion,
    cachedSavingsInputTokens,
  };
}

function validRates(p: CachePricing): boolean {
  return [p.inputPerMillion, p.outputPerMillion, p.reasoningPerMillion, p.cacheReadPerMillion, p.cacheWritePerMillion]
    .every((r) => r == null || (Number.isFinite(r) && r >= 0));
}

/** Upper bound for the supplied token counts across all declared tiers. */
export function projectWorstCaseCost(
  pricing: CachePricing | null | undefined,
  tokens: { inputTokens: number; outputTokens: number },
): { amount: number; currency: string; priceVersion: string } | null {
  if (!pricing) return null;
  const { inputPerMillion, outputPerMillion } = pricing;
  if (inputPerMillion == null || outputPerMillion == null || !validRates(pricing)) return null;
  const inputRate = Math.max(inputPerMillion, pricing.cacheReadPerMillion ?? 0, pricing.cacheWritePerMillion ?? 0);
  const outputRate = Math.max(outputPerMillion, pricing.reasoningPerMillion ?? 0);
  const micros = Math.max(0, tokens.inputTokens) * inputRate + Math.max(0, tokens.outputTokens) * outputRate;
  if (!Number.isSafeInteger(Math.ceil(micros))) return null;
  const amount = Math.ceil(micros / 1_000_000);
  if (!Number.isSafeInteger(amount)) return null;
  return { amount, currency: pricing.currency, priceVersion: pricing.priceVersion };
}

/** Parse stored pricing_json into CachePricing, or null when unusable. */
export function parsePricing(pricingJson: string | null | undefined): CachePricing | null {
  if (!pricingJson) return null;
  try {
    const raw = JSON.parse(pricingJson) as Record<string, unknown>;
    const inputPerMillion = typeof raw["inputPerMillion"] === "number" ? raw["inputPerMillion"] : null;
    const outputPerMillion = typeof raw["outputPerMillion"] === "number" ? raw["outputPerMillion"] : null;
    const currency = typeof raw["currency"] === "string" ? raw["currency"] : null;
    const priceVersion = typeof raw["priceVersion"] === "string" ? raw["priceVersion"] : null;
    if (!currency || !priceVersion) return null;
    // A negative or non-finite rate is invalid data, not a discount — the
    // parsed pricing is unusable so admission and settlement both fail closed.
    for (const key of ["inputPerMillion", "outputPerMillion", "reasoningPerMillion", "cacheReadPerMillion", "cacheWritePerMillion"]) {
      const value = raw[key];
      if (value != null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) return null;
    }
    return {
      inputPerMillion,
      outputPerMillion,
      reasoningPerMillion: typeof raw["reasoningPerMillion"] === "number" ? raw["reasoningPerMillion"] : null,
      cacheReadPerMillion: typeof raw["cacheReadPerMillion"] === "number" ? raw["cacheReadPerMillion"] : null,
      cacheWritePerMillion: typeof raw["cacheWritePerMillion"] === "number" ? raw["cacheWritePerMillion"] : null,
      currency,
      priceVersion,
    };
  } catch {
    return null;
  }
}
