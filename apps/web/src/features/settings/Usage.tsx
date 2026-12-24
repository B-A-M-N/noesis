import { useEffect, useState } from "react";
import { api, type UsageResponse } from "../../api.js";

function subunits(micros: number | null | undefined, rounded: number): string {
  if (micros == null) return String(rounded);
  return (micros / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 6 });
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

  const usage = data?.usage;
  const pending = data?.unresolvedLiabilities;
  return (
    <div>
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
