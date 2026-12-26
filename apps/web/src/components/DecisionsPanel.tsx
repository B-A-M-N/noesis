import { useEffect, useState } from "react";
import { api } from "../api.js";

interface DecisionRow {
  id: string;
  branchId: string;
  selectedOption: string;
  authorizingTurnId: string;
  rationale: string;
  alternatives: Array<{ option: string; rationale?: string }>;
  constraints: string[];
  affectedClaims: string[];
  reversalConditions: string[];
  supersededBy: string | null;
  createdAt: string;
}

/** §R08 Decisions side panel: branch-scoped durable decision records.
 * Read/reverse surface — creation happens through run structured output
 * ("accepted") or the API; the panel makes the ledger visible and lets the
 * operator reverse the ACTIVE decision explicitly (branch-local). */
export function DecisionsPanel({ branchId, onClose }: { branchId: string | null; onClose: () => void }) {
  const [decisions, setDecisions] = useState<DecisionRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reversing, setReversing] = useState<DecisionRow | null>(null);
  const [reason, setReason] = useState("");

  const load = async () => {
    if (!branchId) return;
    try {
      const res = await api.listDecisions(branchId);
      setDecisions(res.decisions as unknown as DecisionRow[]);
      setError(null);
    } catch {
      setError("Could not load decisions.");
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId]);

  const reverse = async () => {
    if (!reversing || !reason.trim()) return;
    setBusy(true);
    try {
      await api.reverseDecision(reversing.id, { reason: reason.trim(), authorizingTurnId: reversing.authorizingTurnId });
      setReversing(null);
      setReason("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reverse the decision.");
    } finally {
      setBusy(false);
    }
  };

  return (
    // Same work-pane shell as ContextPanel: --ws-pane-width and the
    // narrow-viewport overlay rules key off .side-panel.
    <aside className="side-panel" aria-label="Decisions">
      <div className="side-panel-header">
        <h3 style={{ margin: 0, flex: 1 }}>Decisions</h3>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close decisions panel">✕</button>
      </div>
      <div className="side-panel-body">
      {!branchId && <p>Open a conversation to view its decision ledger.</p>}
      {branchId && decisions === null && <p role="status">Loading…</p>}
      {branchId && decisions?.length === 0 && <p>No decisions recorded on this branch yet.</p>}
      {branchId && decisions?.map((d) => {
        const active = d.supersededBy == null && !d.selectedOption.startsWith("(reversed)");
        const nonBinding = d.rationale.startsWith("(suggestion, non-binding)") || d.rationale.startsWith("(clarification, non-binding)");
        return (
          <div key={d.id} style={{ border: "1px solid var(--border)", borderRadius: 6, padding: 10, marginBottom: 8, opacity: active ? 1 : 0.75 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13 }}>{d.selectedOption}</strong>
              <span style={{ fontSize: 11, color: active ? "var(--success, green)" : "var(--text-muted)" }}>
                {active ? "active" : nonBinding ? "non-binding" : "superseded"}
              </span>
            </div>
            <p style={{ fontSize: 12, margin: "6px 0" }}>{d.rationale}</p>
            {d.constraints.length > 0 && (
              <p style={{ fontSize: 11, color: "var(--text-muted)", margin: "4px 0" }}>Constraints: {d.constraints.join("; ")}</p>
            )}
            {d.reversalConditions.length > 0 && (
              <p style={{ fontSize: 11, color: "var(--text-muted)", margin: "4px 0" }}>Reversal if: {d.reversalConditions.join("; ")}</p>
            )}
            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{new Date(d.createdAt).toLocaleString()}</div>
            {active && (
              <button type="button" style={{ fontSize: 12, marginTop: 6 }} onClick={() => { setReversing(d); setReason(""); }} aria-label={`Reverse ${d.selectedOption}`}>
                Reverse
              </button>
            )}
            {reversing?.id === d.id && (
              <div style={{ marginTop: 6, display: "grid", gap: 6 }}>
                <label style={{ fontSize: 12 }}>
                  Reversal reason
                  <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={8000} style={{ width: "100%" }} />
                </label>
                <div style={{ display: "flex", gap: 6 }}>
                  <button type="button" className="primary" style={{ fontSize: 12 }} onClick={() => void reverse()} disabled={busy || reason.trim() === ""}>
                    {busy ? "Reversing…" : "Confirm reversal"}
                  </button>
                  <button type="button" style={{ fontSize: 12 }} onClick={() => setReversing(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        );
      })}
      {error && <div className="error-banner" role="alert">{error}</div>}
      </div>
    </aside>
  );
}
