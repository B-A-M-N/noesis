/**
 * Cron recurrence evaluation for the Automations subsystem.
 *
 * Scope: 5-field cron (minute hour day-of-month month day-of-week) in a
 * named IANA timezone, using only `Intl.DateTimeFormat` — no external cron
 * library. DST handling: occurrences are computed as local wall-clock times
 * in the schedule's own timezone via the standard "double correction" for
 * Intl timezone math, so a 02:30 daily job fires at 02:30 local time on
 * every day that local time exists; a time skipped by a spring-forward gap
 * resolves to the shifted instant (the wall clock is authoritative).
 *
 * Deliberately small semantics:
 * - `nextOccurrence`: first matching minute strictly after `after`
 *   (bounded scan; a never-firing expression returns null and is rejected
 *   at schedule creation).
 * - `occurrencesBetween`: match instants in (after, until] — bounded
 *   enumeration the caller uses for catch-up policy.
 * - Fields: star, star-slash-N steps, A-B ranges, comma lists; DOW 0=Sunday.
 *   Standard cron DOM/DOW OR-semantics when both are restricted.
 */

export interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

const FIELD_BOUNDS = [
  { min: 0, max: 59 }, // minute
  { min: 0, max: 23 }, // hour
  { min: 1, max: 31 }, // day of month
  { min: 1, max: 12 }, // month
  { min: 0, max: 6 },  // day of week
] as const;

const MINUTE_SCAN_CAP = 60 * 24 * 366 * 2; // ~2 years of minutes

/** Common aliases accepted for operator convenience. */
const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

/** Parse a 5-field cron expression (or @alias); throws with a precise
 * message on any malformed field so bad schedules fail at creation, not at
 * run time. Day-of-week accepts 0-7 (7 = Sunday, normalized to 0) and
 * name ranges like MON-FRI. */
export function parseCron(expr: string): CronFields {
  const aliased = ALIASES[expr.trim().toLowerCase()] ?? expr;
  const parts = aliased.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error("Cron expression must have exactly 5 fields: minute hour day-of-month month day-of-week (or an @alias)");
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parts;
  return {
    minutes: parseField(minutes!, FIELD_BOUNDS[0]),
    hours: parseField(hours!, FIELD_BOUNDS[1]),
    daysOfMonth: parseField(daysOfMonth!, FIELD_BOUNDS[2]),
    months: parseField(months!, FIELD_BOUNDS[3]),
    daysOfWeek: parseField(daysOfWeek!, FIELD_BOUNDS[4]),
  };
}

function parseField(field: string, bounds: { min: number; max: number }): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    // Number("") === 0, so "1,,* * * * *" (empty token) and "-5 * * * *"
    // (empty range endpoint) silently parsed as 0 — reject up front.
    if (part.trim() === "") throw new Error("Cron field contains an empty token: '" + field + "'");
    const [rangePartRaw, stepPart] = part.split("/");
    const rangePart = rangePartRaw ?? "";
    if (rangePart === "" || rangePart === "-" || rangePart.startsWith("-")) throw new Error("Cron field has an empty range endpoint: " + part);
    if (stepPart === "") throw new Error("Cron step is empty: " + part);
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error("Cron step must be a positive integer: " + part);
    let min: number;
    let max: number;
    if (rangePart === "*") {
      min = bounds.min;
      max = bounds.max;
    } else if (/^[A-Za-z]{3}(-[A-Za-z]{3})?$/.test(rangePart) && bounds.max === 6) {
      // Day-of-week names (MON, MON-FRI). en-US short names. MUST be tested
      // before the generic numeric-dash branch, which would reject them.
      const names = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
      const [aRaw, bRaw] = rangePart.split("-");
      const a = names.indexOf((aRaw ?? "").toUpperCase());
      if (a < 0) throw new Error("Unknown day-of-week name: " + part);
      min = a;
      max = bRaw !== undefined ? names.indexOf(bRaw.toUpperCase()) : a;
      if (max < 0) throw new Error("Unknown day-of-week name: " + part);
      // Wraparound DOW ranges (FRI-MON = Fri, Sat, Sun, Mon).
      if (max < min) {
        for (let v = min; v <= bounds.max; v += step) out.add(v);
        for (let v = bounds.min; v <= max; v += step) out.add(v);
        continue;
      }
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-").map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) throw new Error("Cron range endpoints must be integers: " + part);
      min = a!;
      max = b!;
      // Standard cron extras for DOW (0-6 with 7 = Sunday):
      // - min 7 normalizes to 0 FIRST so wraparound ranges work —
      //   7-2 (Sun-Tue) becomes 0-2 instead of failing "out of range 0-6".
      // - max 7 must ADD Sunday, not clamp: 5-7 = FRI,SAT,SUN (5,6,0) —
      //   setting max = 6 silently dropped Sunday.
      // - 7-7 is just Sunday: handled before min-normalization, which would
      //   otherwise turn min into 0 and expand to the whole week.
      if (bounds.max === 6 && min === 7 && max === 7) {
        out.add(0);
        continue;
      }
      if (bounds.max === 6 && min === 7) min = 0;
      if (bounds.max === 6 && max === 7) {
        if (min < 0 || min > 7) throw new Error("Cron field value out of range 0-7: " + part);
        for (let v = min; v <= 7; v += step) out.add(v === 7 ? 0 : v);
        continue;
      }
      // Numeric DOW wraparound mirrors the named-day branch: 5-1 = FRI,SAT,SUN,MON.
      if (bounds.max === 6 && min > max) {
        for (let v = min; v <= bounds.max; v += step) out.add(v);
        for (let v = bounds.min; v <= max; v += step) out.add(v);
        continue;
      }
    } else {
      let v = Number(rangePart);
      if (!Number.isInteger(v)) throw new Error("Cron value must be an integer: " + part);
      // DOW 7 = Sunday (standard cron extra); normalize to 0.
      if (bounds.max === 6 && v === 7) v = 0;
      min = v;
      max = stepPart !== undefined ? bounds.max : v;
    }
    if (min < bounds.min || max > bounds.max || min > max) {
      throw new Error("Cron field value out of range " + bounds.min + "-" + bounds.max + ": " + part);
    }
    for (let v = min; v <= max; v += step) out.add(v);
  }
  return out;
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0=Sunday..6=Saturday
}

/** en-US weekday short name → cron day-of-week (0=Sunday..6=Saturday).
 * Intl renders weekday as a NAME, not a number. */
const WEEKDAY_NUMBER = new Map([["Sun", 0], ["Mon", 1], ["Tue", 2], ["Wed", 3], ["Thu", 4], ["Fri", 5], ["Sat", 6]]);

function localParts(instant: Date, fmt: Intl.DateTimeFormat): LocalParts {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const p of fmt.formatToParts(instant)) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") weekday = WEEKDAY_NUMBER.get(p.value) ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

function matchesCron(fields: CronFields, p: LocalParts): boolean {
  if (!fields.minutes.has(p.minute) || !fields.hours.has(p.hour) || !fields.months.has(p.month)) return false;
  // Standard cron DOM/DOW semantics: unrestricted fields always pass; when
  // BOTH are restricted, a match on EITHER day field counts (the union).
  // The DOW membership test happens only inside this decision — testing it
  // earlier (as a hard gate) breaks `0 9 15 * 1` (9:00 on the 15th OR
  // Mondays) by requiring the weekday even when the DOM matches.
  const domAll = fields.daysOfMonth.size === 31;
  const dowAll = fields.daysOfWeek.size === 7;
  if (domAll && dowAll) return true;
  if (dowAll) return fields.daysOfMonth.has(p.day);
  if (domAll) return fields.daysOfWeek.has(p.weekday);
  return fields.daysOfMonth.has(p.day) || fields.daysOfWeek.has(p.weekday);
}

/** Next occurrence strictly after `after`, in `timezone`. Null when the
 * expression never fires within the bounded scan. */
export function nextOccurrence(expr: string, timezone: string, after: Date): Date | null {
  const fields = parseCron(expr);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", weekday: "short", hour12: false,
  });
  let cursor = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < MINUTE_SCAN_CAP; i++) {
    const p = localParts(new Date(cursor), fmt);
    if (matchesCron(fields, p) && cursor > after.getTime()) {
      // The cursor IS the answer: it is the exact UTC minute whose local
      // wall-clock matched. instantForLocal(p, fmt) re-derived an instant
      // from wall-clock fields, collapsing a fall-back DST repeated hour
      // (the same wall-clock time occurring at two distinct UTC instants)
      // into one timestamp — duplicating or skipping occurrences.
      // Conventional cron fires at BOTH repeated instants.
      return new Date(cursor);
    }
    cursor += 60_000;
  }
  return null;
}

/** All occurrences in (after, until], capped at `max`. `truncated` reports
 * whether the cap (or the scan cap) stopped enumeration BEFORE the window
 * was exhausted — a caller may not treat a truncated list as complete. */
export interface OccurrenceScan {
  occurrences: Date[];
  truncated: boolean;
}
export function occurrencesBetween(expr: string, timezone: string, after: Date, until: Date, max = 64): OccurrenceScan {
  const fields = parseCron(expr);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", weekday: "short", hour12: false,
  });
  const out: Date[] = [];
  let cursor = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  let i = 0;
  while (cursor <= until.getTime() && out.length < max && i < MINUTE_SCAN_CAP) {
    const p = localParts(new Date(cursor), fmt);
    if (matchesCron(fields, p) && cursor > after.getTime()) {
      // See nextOccurrence: the cursor is the matched UTC instant itself;
      // re-deriving from wall-clock collapsed DST fall-back repeats.
      out.push(new Date(cursor));
    }
    cursor += 60_000;
    i++;
  }
  // Truncated when the loop stopped for a bound OTHER than window
  // exhaustion: either the occurrence cap was hit while instants remained
  // in the window, or the minute-scan cap cut the walk short.
  const windowExhausted = cursor > until.getTime();
  return { occurrences: out, truncated: !windowExhausted };
}

/** Validate cron + timezone at schedule creation: unknown IANA zones throw
 * from Intl, never-firing expressions return null, both are refused. */
export function validateSchedule(expr: string, timezone: string): { ok: true; next: Date } | { ok: false; error: string } {
  let fields: CronFields;
  try {
    fields = parseCron(expr);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  void fields;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    return { ok: false, error: `Unknown IANA timezone: "${timezone}"` };
  }
  const next = nextOccurrence(expr, timezone, new Date());
  if (next == null) {
    return { ok: false, error: `Cron expression never fires within the bounded scan: "${expr}"` };
  }
  return { ok: true, next };
}
