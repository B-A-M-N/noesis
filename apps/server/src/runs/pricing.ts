// Cache-aware cost computation. Single responsibility: convert settled
// token counts into money using the model's stored pricing. No I/O, no DB —
// callers pass pricing JSON and token counts. All amounts are integer
// subunits of the pricing currency (same convention as Money in contracts).

export interface CachePricing {
  inputPerMillion: number | null;
  outputPerMillion: number | null;
  reasoningPerMillion?: number | null;
  /** Cache-read price per million; defaults to a 90% discount off input. */
  cacheReadPerMillion?: number | null;
  /** Cache-write price per million; defaults to 1.25x input (Anthropic convention). */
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

const DEFAULT_CACHE_READ_DISCOUNT = 0.1; // cached input costs 10% of input
const DEFAULT_CACHE_WRITE_MULTIPLIER = 1.25; // cache writes cost 125% of input

/**
 * Compute cost from token counts and pricing. Uncached input is
 * `inputTokens - cachedInputTokens`; cache-read and cache-write buckets are
 * priced separately. Returns null when pricing is absent or incomplete —
 * callers keep cost_status 'unknown' in that case (never invent a price).
 */
export function computeCost(pricing: CachePricing | null | undefined, tokens: TokenCounts): ComputedCost | null {
  if (!pricing) return null;
  const { inputPerMillion, outputPerMillion } = pricing;
  if (inputPerMillion == null || outputPerMillion == null) return null;

  const cached = Math.min(tokens.cachedInputTokens ?? 0, tokens.inputTokens);
  const cacheWrite = Math.min(tokens.cacheWriteInputTokens ?? 0, Math.max(0, tokens.inputTokens - cached));
  const plainInput = Math.max(0, tokens.inputTokens - cached - cacheWrite);

  const readRate = pricing.cacheReadPerMillion ?? inputPerMillion * DEFAULT_CACHE_READ_DISCOUNT;
  const writeRate = pricing.cacheWritePerMillion ?? inputPerMillion * DEFAULT_CACHE_WRITE_MULTIPLIER;
  const reasoningRate = pricing.reasoningPerMillion ?? outputPerMillion;
  // Reasoning tokens are part of output for most providers; avoid double-count.
  const plainOutput = Math.max(0, tokens.outputTokens - (tokens.reasoningTokens ?? 0));
  const reasoning = tokens.reasoningTokens ?? 0;

  const billable =
    (plainInput / 1_000_000) * inputPerMillion +
    (cached / 1_000_000) * readRate +
    (cacheWrite / 1_000_000) * writeRate +
    (plainOutput / 1_000_000) * outputPerMillion +
    (reasoning / 1_000_000) * reasoningRate;

  // Cache savings expressed in equivalent full-price input tokens:
  // cached tokens priced at readRate instead of inputPerMillion.
  const cachedSavingsInputTokens = Math.round(cached * (1 - readRate / inputPerMillion));

  return {
    amount: Math.round(billable),
    currency: pricing.currency,
    priceVersion: pricing.priceVersion,
    cachedSavingsInputTokens,
  };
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
