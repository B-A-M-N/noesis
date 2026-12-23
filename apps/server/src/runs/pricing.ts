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
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheWriteInputTokens?: number | null;
}

export interface ComputedCost {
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
  if (inputPerMillion == null || outputPerMillion == null) return null;

  const cachedReported = tokens.cachedInputTokens;
  const cacheWriteReported = tokens.cacheWriteInputTokens;
  const cached = Math.min(cachedReported ?? 0, Math.max(0, tokens.inputTokens));
  const cacheWrite = Math.min(cacheWriteReported ?? 0, Math.max(0, tokens.inputTokens - cached));
  const plainInput = Math.max(0, tokens.inputTokens - cached - cacheWrite);

  // A cache tier actually used requires a declared rate; without one the
  // billable amount is unknowable (0.9x/1.25x guesses are not accounting).
  if (cached > 0 && pricing.cacheReadPerMillion == null) return null;

  const readRate = pricing.cacheReadPerMillion ?? null;
  const writeRate = pricing.cacheWritePerMillion ?? inputPerMillion;
  const reasoningRate = pricing.reasoningPerMillion ?? outputPerMillion;
  // Reasoning tokens are part of output for most providers; avoid double-count.
  const plainOutput = Math.max(0, tokens.outputTokens - (tokens.reasoningTokens ?? 0));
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

  return {
    amount: Math.round(billable),
    currency: pricing.currency,
    priceVersion: pricing.priceVersion,
    cachedSavingsInputTokens,
  };
}

/**
 * Worst-case money projection for ONE dispatch, used by the reservation path
 * (monetary admission): assumes NO cache discount and full-price output, so
 * a cap can never be exceeded by this attempt regardless of how the provider
 * buckets the tokens. Returns null when pricing is absent/incomplete — an
 * unpriceable destination is NOT zero; under any active cap it must block.
 * Rounds UP (ceil) at subunit precision: a reservation must never round an
 * unaffordable cost down through the cap.
 */
export function projectWorstCaseCost(
  pricing: CachePricing | null | undefined,
  tokens: { inputTokens: number; outputTokens: number },
): { amount: number; currency: string; priceVersion: string } | null {
  if (!pricing) return null;
  const { inputPerMillion, outputPerMillion } = pricing;
  if (inputPerMillion == null || outputPerMillion == null) return null;
  if (![inputPerMillion, outputPerMillion].every((r) => Number.isFinite(r) && r >= 0)) return null;
  // Cache reads are never more expensive than plain input; cache writes are
  // never cheaper than plain input (documented write policy). Reasoning is
  // part of output. This is the maximum the invoice can reach for these
  // token counts — every realized bucket is priced at or below these rates.
  const input = Math.max(0, tokens.inputTokens);
  const output = Math.max(0, tokens.outputTokens);
  const amount = Math.ceil((input / 1_000_000) * inputPerMillion + (output / 1_000_000) * outputPerMillion);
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
    const rates = [inputPerMillion, outputPerMillion];
    if (rates.some((r) => r != null && (!Number.isFinite(r) || r < 0))) return null;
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
