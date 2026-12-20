import { useEffect, useState } from "react";
import { api } from "../../api.js";

interface UsageView {
  inputTokens?: number;
  outputTokens?: number;
  costAmount?: number | null;
  costByCurrency?: Array<{ currency: string; amount: number }>;
  unpricedCount?: number;
}

export function Usage() {
  const [usage, setUsage] = useState<UsageView | null>(null);

  useEffect(() => {
    void api.getUsage().then((res) => setUsage(res.usage as UsageView)).catch(() => {});
  }, []);

  // Currency-honest rendering (audit currency): each currency is its own
  // line; a mixed-currency period has no meaningful single total, and
  // unpriced settled calls are counted, not silently folded into a sum.
  const byCurrency = usage?.costByCurrency ?? [];
  const singleKnown = byCurrency.length === 1 && byCurrency[0]!.currency !== "unknown" ? byCurrency[0]! : null;

  return (
    <div>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Usage over the last 24 hours. The daily cap is enforced from UTC midnight.
      </p>
      {usage ? (
        <div className="field">
          <div>Input tokens: <strong>{String(usage.inputTokens ?? 0)}</strong></div>
          <div>Output tokens: <strong>{String(usage.outputTokens ?? 0)}</strong></div>
          {byCurrency.length > 1 ? (
            <>
              <div>Cost by currency:</div>
              {byCurrency.map((c) => (
                <div key={c.currency} style={{ paddingLeft: 14 }}>
                  {c.currency}: <strong>{String(c.amount)} subunits</strong>
                </div>
              ))}
            </>
          ) : (
            <div>
              Cost:{" "}
              <strong>
                {singleKnown
                  ? `${singleKnown.amount} subunits (${singleKnown.currency})`
                  : byCurrency.length === 1
                    ? "unknown currency"
                    : "unknown (pricing not configured)"}
              </strong>
            </div>
          )}
          {(usage.unpricedCount ?? 0) > 0 && (
            <div style={{ color: "var(--text-muted)" }}>
              Unpriced calls: {String(usage.unpricedCount)} (excluded from the totals above)
            </div>
          )}
        </div>
      ) : (
        <p>Loading…</p>
      )}
    </div>
  );
}
