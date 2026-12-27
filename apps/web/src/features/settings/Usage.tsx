import { useEffect, useRef, useState } from "react";
import { api, type UsageResponse } from "../../api.js";

/** Spending-cap editor state: per-window amount (integer subunits, the
 * backend's native accounting unit — no float rounding can drift the stored
 * value) plus ONE shared currency: the backend rejects mixed-currency caps
 * atomically (round-4 P4), so the editor mirrors that contract. Empty
 * amount = no cap for that window. */
type CapsDraft = Record<"daily" | "weekly" | "monthly", string> & { currency: string };

const EMPTY_CAPS: CapsDraft = { daily: "", weekly: "", monthly: "", currency: "USD" };

function capsFromSettings(settings: Record<string, unknown> | null | undefined): CapsDraft {
  const draft: CapsDraft = { daily: "", weekly: "", monthly: "", currency: "USD" };
  let currency: string | null = null;
  for (const window of ["daily", "weekly", "monthly"] as const) {
    const raw = settings?.[`spendCap${window[0]!.toUpperCase()}${window.slice(1)}`];
    if (raw && typeof raw === "object") {
      const cap = raw as { amount?: unknown; currency?: unknown };
      if (typeof cap.amount === "number") draft[window] = subunitsToUnits(cap.amount);
      if (typeof cap.currency === "string" && cap.currency.length === 3) currency = cap.currency;
    }
  }
  if (currency) draft.currency = currency;
  return draft;
}

/** Currency units → integer subunits at the API boundary. Zero stays a
 * meaningful block-all value; blank stays "no cap". */
function unitsToSubunits(units: string): number | null {
  const trimmed = units.trim();
  if (trimmed === "") return null;
  // Reject anything the money format cannot express exactly: non-numeric
  // input, negatives, more than two decimal places (a value like 1.239
  // previously SILENTLY rounded to 124 subunits), and magnitudes beyond
  // the safe-integer range once converted to subunits.
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return NaN;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return NaN;
  const sub = Math.round(value * 100);
  if (!Number.isSafeInteger(sub)) return NaN;
  return sub;
}

/** Integer subunits → familiar currency units for display (cents for USD). */
function subunitsToUnits(sub: number | null | undefined): string {
  if (sub == null) return "";
  return (sub / 100).toFixed(2);
}

function subunits(micros: number | null | undefined, rounded: number): string {
  if (micros == null) return String(rounded);
  return (micros / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 6 });
}

/** Editor for the three spend windows. Zero is meaningful (block-all) and
 * distinct from empty (no cap) — the backend enforces the distinction. */
function SpendingLimits() {
  const [draft, setDraft] = useState<CapsDraft>(EMPTY_CAPS);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await api.getSettings();
      if (seq !== loadSeq.current) return;
      setDraft(capsFromSettings(res.settings));
      setLoaded(true);
      setMessage(null);
    } catch {
      if (seq !== loadSeq.current) return;
      setMessage("Could not load spending limits. Check your connection and retry.");
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const patch: Record<string, unknown> = {};
      const currency = draft.currency.trim().toUpperCase();
      for (const window of ["daily", "weekly", "monthly"] as const) {
        const key = `spendCap${window[0]!.toUpperCase()}${window.slice(1)}`;
        const trimmed = draft[window].trim();
        if (trimmed === "") {
          patch[key] = null; // explicit "no cap for this window"
          continue;
        }
        const amount = unitsToSubunits(trimmed);
        if (amount === null || !Number.isInteger(amount) || amount < 0) {
          setMessage(`${window[0]!.toUpperCase()}${window.slice(1)} cap must be a non-negative amount in ${currency || "the selected currency"} (e.g. 5.00), or empty for no cap.`);
          setSaving(false);
          return;
        }
        patch[key] = { amount, currency };
      }
      await api.updateSettings(patch);
      setMessage("Spending limits saved.");
      await load();
    } catch {
      setMessage("Could not save spending limits. Check your connection and retry.");
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) {
    return <p role="status">Loading spending limits…</p>;
  }
  return (
    <div>
      <h3>Spending limits</h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Caps are enforced before dispatch: settled charges, in-flight reservations, and a full-price projection of the
        next call all count. 0 blocks all spending for that window; an empty field means no cap. Enter familiar
        currency amounts (e.g. 5.00 for five units); they are stored as integer subunits internally.
      </p>
      <div className="field" style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <label style={{ minWidth: 70 }} htmlFor="cap-currency">Currency</label>
        <input
          id="cap-currency"
          type="text"
          maxLength={3}
          value={draft.currency}
          onChange={(e) => setDraft((d) => ({ ...d, currency: e.target.value.toUpperCase() }))}
          style={{ width: 56, textTransform: "uppercase" }}
        />
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>one shared currency for all caps</span>
      </div>
      {(["daily", "weekly", "monthly"] as const).map((window) => (
        <div className="field" key={window} style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label style={{ minWidth: 70, textTransform: "capitalize" }} htmlFor={`cap-${window}`}>{window}</label>
          <input
            id={`cap-${window}`}
            type="number"
            min={0}
            step="0.01"
            placeholder="no cap"
            value={draft[window]}
            onChange={(e) => setDraft((d) => ({ ...d, [window]: e.target.value }))}
            style={{ width: 140 }}
          />
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>in currency units (e.g. 5.00) — empty means no cap, 0 blocks spending</span>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" onClick={() => void save()} disabled={saving}>
          {saving ? "Saving…" : "Save spending limits"}
        </button>
        {message && <span role={message.includes("saved") ? "status" : "alert"} style={{ fontSize: 13 }}>{message}</span>}
      </div>
    </div>
  );
}

export function Usage() {
  const [data, setData] = useState<UsageResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    void api.getUsage().then(
      (res) => { if (active) setData(res); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [reload]);

  const resolve = async (attemptId: string, resolution: "reconciled" | "written_off") => {
    try {
      await api.resolveLiability(attemptId, { resolution });
      // Successful resolution refreshes the list AND clears any prior load
      // error — a retry that works must not keep the stale failure banner.
      setFailed(false);
      setData(null);
      setReload((n) => n + 1);
    } catch {
      setFailed(true);
    }
  };

  const usage = data?.usage;
  const pending = data?.unresolvedLiabilities;
  return (
    <div>
      <SpendingLimits />
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Usage over the last 24 hours. The daily cap is enforced from UTC midnight.
      </p>
      {failed && <p role="alert">Could not load usage or outstanding reservations.</p>}
      {usage && (
        <div className="field">
          <div>Input tokens: <strong>{usage.inputTokens}</strong></div>
          <div>Output tokens: <strong>{usage.outputTokens}</strong></div>
          {usage.costByCurrency.length === 0 && <div>Cost unavailable</div>}
          {usage.costByCurrency.map((c) => (
            <div key={c.currency}>
              Cost ({c.currency}): <strong>{subunits(c.exact_micros ??
                (usage.costByCurrency.length === 1 ? usage.exactCostMicros : null), c.amount)} subunits</strong>
            </div>
          ))}
          {usage.unpricedCount > 0 && <div>Unpriced calls excluded from totals: {usage.unpricedCount}</div>}
          {data.cache && (
            <div style={{ marginTop: 6, fontSize: 13 }}>
              <div>Cached input tokens: <strong>{data.cache.cachedInputTokens.toLocaleString()}</strong></div>
              <div>Cache write tokens: <strong>{data.cache.cacheWriteInputTokens.toLocaleString()}</strong></div>
              <div>Reasoning tokens: <strong>{data.cache.reasoningTokens.toLocaleString()}</strong></div>
              {data.cache.cacheHitPercent != null && <div>Cache hit rate: <strong>{data.cache.cacheHitPercent}%</strong> ({data.cache.telemetryCoverage.withTelemetry}/{data.cache.telemetryCoverage.total} rows with telemetry)</div>}
            </div>
          )}
          {data.spendCaps && (
            <div style={{ marginTop: 8 }}>
              <h3>Spend caps (enforced windows)</h3>
              {(["daily", "weekly", "monthly"] as const).map((w) => {
                const cap = data.spendCaps?.[w];
                if (!cap) return null;
                const pct = cap.cap > 0 ? Math.min(100, Math.round((cap.used / cap.cap) * 100)) : 100;
                return (
                  <div key={w} style={{ marginBottom: 4 }}>
                    <span style={{ textTransform: "capitalize" }}>{w}</span>: {cap.used.toLocaleString()} / {cap.cap.toLocaleString()} {data.spendCaps?.currency ?? ""} subunits ({pct}%)
                  </div>
                );
              })}
              {!data.spendCaps.daily && !data.spendCaps.weekly && !data.spendCaps.monthly && <div style={{ fontSize: 12, color: "var(--text-muted)" }}>No caps configured.</div>}
            </div>
          )}
          {(data.byModel?.length ?? 0) > 0 && (
            <div style={{ marginTop: 8 }}>
              <h3>By model (24h)</h3>
              {data.byModel!.map((row) => (
                <div key={row.key ?? "unknown"} style={{ fontSize: 13 }}>
                  {row.key ?? "unattributed"}: in {row.inputTokens.toLocaleString()}, out {row.outputTokens.toLocaleString()}, cached {row.cachedInputTokens.toLocaleString()}
                  {row.costAmount != null && <> · {row.costAmount} {row.costCurrency} subunits</>}
                </div>
              ))}
            </div>
          )}
          {(data.byConnection?.length ?? 0) > 0 && (
            <div style={{ marginTop: 8 }}>
              <h3>By connection (24h)</h3>
              {data.byConnection!.map((row) => (
                <div key={row.key ?? "unknown"} style={{ fontSize: 13 }}>
                  {row.key ?? "unattributed"}: in {row.inputTokens.toLocaleString()}, out {row.outputTokens.toLocaleString()}, cached {row.cachedInputTokens.toLocaleString()}
                  {row.costAmount != null && <> · {row.costAmount} {row.costCurrency} subunits</>}
                </div>
              ))}
            </div>
          )}
          <h3>Outstanding reservations · all dates</h3>
          <p>Reservations can affect spending limits. A reservation is not a final charge.</p>
          {!pending && <p>Reservation data unavailable.</p>}
          {pending?.length === 0 && <p>No outstanding reservations.</p>}
          {pending?.map((item) => (
            <details key={item.attemptId} style={{ overflowWrap: "anywhere" }}>
              <summary>
                {item.state} · {item.reservedCostAmount == null ? "Amount unknown" :
                  item.reservedCostAmount + " subunits (" + (item.reservedCostCurrency ?? "unknown currency") + ")"}
                {" · "}{item.recordedAt}
              </summary>
              <div>Attempt: {item.attemptId}</div>
              <div>Reason: {item.reason ?? "Pending"}</div>
              <div>Reserved tokens: {item.reservedTotalTokens ?? "unknown"}</div>
              <div>Price version: {item.reservedPriceVersion ?? "unknown"}</div>
              {/* Audited owner resolution: frees cap headroom; the ledger row
                  keeps its provenance with the decision recorded in reason. */}
              <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                <button type="button" onClick={() => void resolve(item.attemptId, "reconciled")}>Reconcile</button>
                <button type="button" onClick={() => void resolve(item.attemptId, "written_off")}>Write off</button>
              </div>
            </details>
          ))}
        </div>
      )}
      {!failed && !data ? <p role="status">Loading…</p> : (
        <button type="button" onClick={() => {
          setData(null);
          setFailed(false);
          setReload((n) => n + 1);
        }}>{failed ? "Retry" : "Refresh usage"}</button>
      )}
    </div>
  );
}
