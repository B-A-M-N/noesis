import { useEffect, useState } from "react";
import { api } from "../../api.js";

/** Conversation compaction dialog (§4): previews which oldest messages a
 * summary would replace, then applies an operator-authored summary through
 * the existing backend endpoints. The summary is intentionally authored by
 * the operator (no hidden inference call): the preview shows the candidate
 * prefix and its estimated size; the operator writes the summary that
 * stands in for it. */
export function CompactionDialog({ chatId, branchId, onClose, onApplied }: { chatId: string; branchId: string | null; onClose: () => void; onApplied?: () => void }) {
  const [preview, setPreview] = useState<{ compactionNeeded: boolean; candidateMessageIds: string[]; estimatedTokens: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [summaryText, setSummaryText] = useState("");
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);

  const loadPreview = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.compactPreview(chatId, branchId ? { branchId } : undefined);
      setPreview(res);
    } catch {
      setError("Could not load the compaction preview. Check your connection and retry.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId]);

  const apply = async () => {
    if (!preview || preview.candidateMessageIds.length === 0 || summaryText.trim() === "") return;
    setApplying(true);
    setError(null);
    try {
      await api.compactApply(chatId, {
        summaryText: summaryText.trim(),
        coversThroughMessageId: preview.candidateMessageIds[preview.candidateMessageIds.length - 1]!,
        ...(branchId ? { branchId } : {}),
      });
      setApplied(true);
      onApplied?.();
    } catch {
      setError("Could not apply the summary. Check your connection and retry.");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="popover" role="dialog" aria-label="Compact conversation" style={{ position: "absolute", right: 0, top: 34, width: 320, zIndex: 80, padding: 12 }}>
      <div style={{ display: "flex", alignItems: "center", marginBottom: 8 }}>
        <strong style={{ fontSize: 14 }}>Compact conversation</strong>
        <div style={{ flex: 1 }} />
        <button className="icon-btn" onClick={onClose} aria-label="Close compaction">✕</button>
      </div>
      {loading && <p role="status">Analyzing history…</p>}
      {error && <p role="alert" style={{ fontSize: 13 }}>{error}</p>}
      {preview && !loading && (
        <>
          {!preview.compactionNeeded && (
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              Nothing to compact: the working window currently fits all messages.
            </p>
          )}
          {preview.compactionNeeded && (
            <>
              <p style={{ fontSize: 13 }}>
                A summary would replace <strong>{preview.candidateMessageIds.length}</strong> oldest message
                {preview.candidateMessageIds.length === 1 ? "" : "s"} (~{preview.estimatedTokens.toLocaleString()} tokens).
              </p>
              {!applied ? (
                <>
                  <label htmlFor="compaction-summary" style={{ fontSize: 13 }}>
                    Summary that stands in for them
                  </label>
                  <textarea
                    id="compaction-summary"
                    value={summaryText}
                    onChange={(e) => setSummaryText(e.target.value)}
                    rows={5}
                    maxLength={20_000}
                    placeholder="Write the summary the earlier history should be replaced with…"
                    style={{ width: "100%", marginTop: 4 }}
                  />
                  <div style={{ display: "flex", gap: 8, marginTop: 8, alignItems: "center" }}>
                    <button type="button" className="primary" onClick={() => void apply()} disabled={applying || summaryText.trim() === ""}>
                      {applying ? "Applying…" : "Apply summary"}
                    </button>
                    <button type="button" onClick={() => void loadPreview()}>Re-check</button>
                  </div>
                </>
              ) : (
                <p role="status">Summary applied — the compacted context takes effect on the next turn.</p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
