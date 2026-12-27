import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { BehavioralPolicySection } from "./BehavioralPolicySection.js";
import type { Message } from "@noesis/contracts";

interface ContextPanelProps {
  chatId: string | null;
  branchId: string | null;
  /** The run whose accepted policy should be displayed (review P2: run
   * details expose the effective profile + integrity verdict). */
  activeRunId?: string | null;
  /** The run whose policy is displayed: the ACTIVE run while streaming, or
   * the branch's last finished run after completion (audit Edit 3). */
  inspectRunId?: string | null;
  messages: Message[];
  modelRefId: string | null;
  pickedSourceIds: string[];
  draftText: string;
  draftAttachmentIds: string[];
  imageSelections?: Array<{ selectionId: string; revisionId: string; delivery: "crop" | "crop_and_overview" | "full" }>;
  effort?: string;
  detail?: string | null;
  workScope?: string;
  /** Incremented by parents when context-affecting state changes elsewhere
   * (e.g. a compaction summary applied) — reloads immediately. */
  refreshSignal?: number;
  onClose: () => void;
  onRefreshChat: () => void;
}

interface PreviewData {
  branchId: string;
  headMessageId: string | null;
  messageCount: number;
  modelContextTokens: number | null;
  effectiveOutputReserve: number;
  messages: Array<{ role: string; preview: string }>;
  report?: {
    /** Server field name (routes/context.ts); estimatedInputTokens kept as a legacy fallback. */
    tokenEstimate?: number;
    estimatedInputTokens?: number;
    included?: Array<{ kind: string; label: string; tokens?: number }>;
    omitted?: Array<{ kind: string; label: string; reason: string }>;
  };
  estimatedCost?: { amount: number; currency: string } | null;
  sourceTruncations?: Array<{ sourceId: string; path: string; originalChars: number; keptChars: number }>;
  attachmentWarnings?: Array<{ attachmentId: string; filename: string; reason: string }>;
}

export function ContextPanel({
  chatId,
  branchId,
  activeRunId,
  inspectRunId,
  messages,
  modelRefId,
  pickedSourceIds,
  draftText,
  draftAttachmentIds,
  imageSelections = [],
  effort,
  detail,
  workScope,
  refreshSignal,
  onClose,
  onRefreshChat,
}: ContextPanelProps) {
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [pins, setPins] = useState<Array<{ id: string; text: string }>>([]);
  const [newPin, setNewPin] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!chatId || !branchId) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const [prevRes, pinRes] = await Promise.all([
        api.previewContext(chatId, {
          branchId,
          text: draftText,
          attachmentIds: draftAttachmentIds,
          imageSelections,
          sourceScopeIds: pickedSourceIds,
          modelRefId: modelRefId || undefined,
          // Composer "default" means inherit the saved preference chain —
          // omitted on the wire so the server resolves it; it is not a
          // literal enum value.
          effort: effort === "default" ? undefined : effort || undefined,
          detail: detail || undefined,
          workScope: workScope || undefined,
        }),
        api.listPins("branch", branchId),
      ]);
      // Sequence guard: a stale response (slower request) must never
      // clobber a newer preview — last-issued request wins.
      if (seq !== loadSeq.current) return;
      setPreview(prevRes.preview as unknown as PreviewData);
      setPins(pinRes.pins.map((p) => ({ id: p.id, text: p.text })));
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [chatId, branchId, draftText, draftAttachmentIds, imageSelections, pickedSourceIds, modelRefId, effort, detail, workScope]);

  // A compaction apply (or other parent-side context change) invalidates
  // the preview immediately — no 300 ms wait.
  useEffect(() => {
    if (refreshSignal == null || refreshSignal === 0) return;
    clearTimeout(debounceTimer.current);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);

  // P1-1: keystroke debounce — the composer's draft fires load() on EVERY
  // character (each an unthrottled POST /context/preview). 300ms trailing
  // debounce plus a sequence guard so a stale response can't clobber a
  // newer preview; branch switches still load immediately below.
  const debounceTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    clearTimeout(debounceTimer.current);
    // window.setTimeout returns a number in the browser (the DOM lib type
    // this component compiles against).
    debounceTimer.current = window.setTimeout(() => {
      void load();
    }, 300);
    return () => clearTimeout(debounceTimer.current);
  }, [load]);

  // Branch switches load immediately — waiting 300ms on navigation reads
  // as a dead panel.
  useEffect(() => {
    clearTimeout(debounceTimer.current);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId]);

  const addPin = async () => {
    if (!branchId || !newPin.trim()) return;
    try {
      await api.createPin("branch", branchId, newPin.trim());
      setNewPin("");
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const removePin = async (pinId: string) => {
    try {
      await api.deletePin(pinId);
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const [pendingExcludeId, setPendingExcludeId] = useState<string | null>(null);
  const activeBranchRef = useRef<string | null>(branchId);
  activeBranchRef.current = branchId;

  const toggleExclude = async (msgId: string, currentlyExcluded: boolean) => {
    if (!chatId || !branchId) return;
    const originBranch = branchId;
    setPendingExcludeId(msgId);
    setError(null);
    try {
      await api.setMessageExcluded(msgId, !currentlyExcluded);
      if (activeBranchRef.current !== originBranch) return;
      onRefreshChat();
      await load();
    } catch (err) {
      if (activeBranchRef.current === originBranch) setError(String(err));
    } finally {
      setPendingExcludeId((cur) => (cur === msgId ? null : cur));
    }
  };

  return (
    <aside className="side-panel" aria-label="Context inspector">
      <div className="side-panel-header">
        <strong>Context</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close context panel">
          ✕
        </button>
      </div>

      {!chatId || !branchId ? (
        <p style={{ fontSize: 13, color: "var(--text-muted)", padding: 12 }}>
          Start or select a conversation to inspect its context.
        </p>
      ) : (
        <div className="side-panel-body">
          {error && <div className="error-banner" role="alert">{error}</div>}

          {/* §behavioral (review P2): the effective policy + integrity verdict
              for the active run, so the user can verify what actually went to
              the model. */}
          <BehavioralPolicySection runId={inspectRunId ?? activeRunId ?? null} />

          <div className="field" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Live composer draft
              {draftText.trim() ? ` (${draftText.trim().length} chars)` : " (empty)"}
              {draftAttachmentIds.length > 0 ? ` · ${draftAttachmentIds.length} attachment${draftAttachmentIds.length === 1 ? "" : "s"}` : ""}
            </span>
            <button className="btn ghost" onClick={() => void load()} disabled={loading}>
              Refresh
            </button>
          </div>

          {preview && (
            <div className="panel-card">
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Messages: <strong>{preview.messageCount}</strong> · Output reserve:{" "}
                <strong>{preview.effectiveOutputReserve}</strong>
                <br />
                Window:{" "}
                <strong>
                  {preview.modelContextTokens != null ? `${preview.modelContextTokens} tokens` : "unknown"}
                </strong>
                {(preview.report?.tokenEstimate ?? preview.report?.estimatedInputTokens) != null && (
                  <>
                    {" "}
                    · Est. input: <strong>{preview.report?.tokenEstimate ?? preview.report?.estimatedInputTokens}</strong>
                  </>
                )}
                {preview.estimatedCost != null && (
                  <>
                    {" "}
                    · Est. cost: <strong>{preview.estimatedCost.amount} {preview.estimatedCost.currency} subunits</strong>
                  </>
                )}
              </div>

              {preview.sourceTruncations && preview.sourceTruncations.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 12, color: "var(--danger)" }}>
                  Truncated sources: {preview.sourceTruncations.map((t) => `${t.path} (${t.keptChars}/${t.originalChars} chars)`).join(", ")}
                </div>
              )}
              {preview.attachmentWarnings && preview.attachmentWarnings.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 12, color: "var(--danger)" }}>
                  Warnings: {preview.attachmentWarnings.map((w) => `${w.filename}: ${w.reason}`).join("; ")}
                </div>
              )}

              <details style={{ marginTop: 8 }}>
                <summary style={{ fontSize: 12, cursor: "pointer" }}>
                  Outbound turn order ({preview.messages.length})
                </summary>
                <ol style={{ fontSize: 12, paddingLeft: 18, margin: "6px 0 0" }}>
                  {preview.messages.map((m, i) => (
                    <li key={i} style={{ marginBottom: 4 }}>
                      <strong>{m.role}</strong>: {m.preview}
                    </li>
                  ))}
                </ol>
              </details>
            </div>
          )}

          <div className="panel-section">
            <h3 style={{ fontSize: 13, margin: "12px 0 6px" }}>Branch pins ({pins.length})</h3>
            <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
              <input
                value={newPin}
                onChange={(e) => setNewPin(e.target.value)}
                placeholder="Pin constraint or note…"
                aria-label="New pin text"
              />
              <button className="btn primary" onClick={() => void addPin()} disabled={!newPin.trim()}>
                Pin
              </button>
            </div>
            {pins.map((p) => (
              <div key={p.id} className="panel-list-row">
                <span style={{ fontSize: 12 }}>{p.text}</span>
                <button className="icon-btn" onClick={() => void removePin(p.id)} aria-label="Remove pin">
                  ✕
                </button>
              </div>
            ))}
          </div>

          <div className="panel-section">
            <h3 style={{ fontSize: 13, margin: "12px 0 6px" }}>Transcript inclusion</h3>
            {messages.map((m) => {
              const excluded = Boolean(m.contextExcluded);
              const busy = pendingExcludeId === m.id;
              return (
                <div key={m.id} className="panel-list-row">
                  <span style={{ fontSize: 12, opacity: excluded ? 0.5 : 1 }}>
                    <strong>{m.role}</strong>: {m.content.slice(0, 48)}
                  </span>
                  <button
                    className="btn ghost"
                    style={{ fontSize: 11, padding: "2px 6px" }}
                    disabled={busy}
                    onClick={() => void toggleExclude(m.id, excluded)}
                  >
                    {excluded ? "Include" : "Exclude"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
}
