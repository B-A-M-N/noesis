/**
 * Money math for the Usage & limits spending-cap editor.
 *
 * Pure functions so the validation rules are unit-testable without a DOM:
 * the editor component imports these at the API boundary.
 */

/**
 * Parse a user-entered currency amount ("5.00") into integer subunits
 * (500). Returns NaN for anything the money format cannot express exactly:
 * non-numeric input ("abc"), negatives, more than two decimal places
 * ("1.239" — previously SILENTLY rounded to 124 subunits), and magnitudes
 * beyond the safe-integer range once converted to subunits. An empty string
 * means "no cap" and returns null (NOT an error).
 */
export function unitsToSubunits(units: string): number | null {
  const trimmed = units.trim();
  if (trimmed === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return NaN;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return NaN;
  const sub = Math.round(value * 100);
  if (!Number.isSafeInteger(sub)) return NaN;
  return sub;
}

/**
 * A spend cap needs a shared currency: exactly three letters A-Z once
 * trimmed and uppercased ("USD", "EUR" — not "US", not "usd1").
 */
export function isValidCurrencyCode(code: string): boolean {
  return /^[A-Z]{3}$/.test(code.trim().toUpperCase());
}
