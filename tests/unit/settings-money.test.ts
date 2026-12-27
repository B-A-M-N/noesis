import { describe, expect, it } from "vitest";
import { unitsToSubunits, isValidCurrencyCode } from "../../apps/web/src/features/settings/money.js";

describe("unitsToSubunits (spending-cap editor)", () => {
  it("converts plain amounts to integer subunits", () => {
    expect(unitsToSubunits("5")).toBe(500);
    expect(unitsToSubunits("5.00")).toBe(500);
    expect(unitsToSubunits("0.05")).toBe(5);
    expect(unitsToSubunits("  12.34 ")).toBe(1234);
    expect(unitsToSubunits("0")).toBe(0); // block-all stays meaningful
  });

  it("treats empty input as 'no cap' (null), not an error", () => {
    expect(unitsToSubunits("")).toBe(null);
    expect(unitsToSubunits("   ")).toBe(null);
  });

  it("rejects more than two decimal places instead of silently rounding", () => {
    // "1.239" was previously SILENTLY rounded to 124 subunits.
    expect(unitsToSubunits("1.239")).toBeNaN();
    expect(unitsToSubunits("1.2399")).toBeNaN();
  });

  it("rejects malformed strings", () => {
    expect(unitsToSubunits("abc")).toBeNaN();
    expect(unitsToSubunits("1..2")).toBeNaN();
    expect(unitsToSubunits("--1")).toBeNaN();
    expect(unitsToSubunits("1,5")).toBeNaN();
    expect(unitsToSubunits("5.")).toBeNaN();
  });

  it("rejects negative values", () => {
    expect(unitsToSubunits("-1")).toBeNaN();
    expect(unitsToSubunits("-5.00")).toBeNaN();
  });

  it("rejects magnitudes beyond the safe-integer subunit range", () => {
    // Number.MAX_SAFE_INTEGER subunits ≈ 9.007e15 → ~9e13 units is the edge;
    // anything above yields a non-safe-integer product and must be rejected
    // rather than silently drifting.
    expect(unitsToSubunits("93000000000000")).toBeNaN();
    // Right inside the boundary: 90_000_000_000_000 units = 9e15 subunits,
    // a safe integer.
    expect(unitsToSubunits("90000000000000")).toBe(9e15);
  });
});

describe("isValidCurrencyCode (spending-cap editor)", () => {
  it("accepts exactly three letters A-Z", () => {
    expect(isValidCurrencyCode("USD")).toBe(true);
    expect(isValidCurrencyCode("eur")).toBe(true); // normalized to EUR
    expect(isValidCurrencyCode(" USD ")).toBe(true);
  });

  it("rejects two-letter and otherwise invalid codes", () => {
    expect(isValidCurrencyCode("US")).toBe(false);
    expect(isValidCurrencyCode("USDT")).toBe(false);
    expect(isValidCurrencyCode("")).toBe(false);
    expect(isValidCurrencyCode("U1D")).toBe(false);
  });
});
