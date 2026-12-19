import { useEffect, useState } from "react";
import { api } from "../../api.js";

export function Usage() {
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null);

  useEffect(() => {
    void api.getUsage().then((res) => setUsage(res.usage)).catch(() => {});
  }, []);

  return (
    <div>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>Usage over the last 24 hours.</p>
      {usage ? (
        <div className="field">
          <div>Input tokens: <strong>{String(usage["inputTokens"] ?? 0)}</strong></div>
          <div>Output tokens: <strong>{String(usage["outputTokens"] ?? 0)}</strong></div>
          <div>Cost: <strong>{usage["costAmount"] != null ? `${usage["costAmount"]} subunits` : "unknown (pricing not configured)"}</strong></div>
        </div>
      ) : (
        <p>Loading…</p>
      )}
    </div>
  );
}
