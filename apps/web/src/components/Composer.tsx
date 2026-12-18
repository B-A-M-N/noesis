import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";

const EFFORT_OPTIONS = [
  { value: "auto", label: "Auto" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Maximum" },
];

const DETAIL_OPTIONS = [
  { value: "adaptive", label: "Adaptive" },
  { value: "brief", label: "Brief" },
  { value: "standard", label: "Standard" },
  { value: "comprehensive", label: "Comprehensive" },
];

const SCOPE_OPTIONS = [
  { value: "chat", label: "Chat" },
  { value: "investigate", label: "Investigate" },
  { value: "review", label: "Review" },
  { value: "write", label: "Write" },
];

interface AttachedFile {
  /** Monotonic upload generation; invalidated on remove/replace/branch change. */
  generation: number;
  file: File;
  phase: "uploading" | "ready" | "error";
  attachmentId: string | null;
  error?: string;
}

interface ComposerProps {
  onSubmit: (text: string, effort: string, detail: string, workScope: string, attachmentIds: string[]) => void;
  onStop: () => void;
  isStreaming: boolean;
  disabled: boolean;
  chatId?: string | null;
  branchId?: string | null;
  onAttach?: (file: File) => Promise<{ attachmentId?: string } | void>;
}

const draftTimers = new Map<string, number>();

export function Composer({ onSubmit, onStop, isStreaming, disabled, branchId, onAttach }: ComposerProps) {
  const [text, setText] = useState("");
  const [effort, setEffort] = useState("auto");
  const [detail, setDetail] = useState("adaptive");
  const [workScope, setWorkScope] = useState("chat");
  const [showReasoning, setShowReasoning] = useState(false);
  const [showScope, setShowScope] = useState(false);
  // One branch-scoped attachment record. Removal, replacement or branch
  // switching bumps the generation; a late upload completion whose
  // generation no longer matches is discarded, never reinserted.
  const [attachment, setAttachment] = useState<AttachedFile | null>(null);
  const attachGeneration = useRef(0);
  const [attachError, setAttachError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

  // Restore the saved draft when the branch changes. Drafts restore text
  // only — a hidden attachment ID is never reinstated from a draft; the
  // attachment record itself stays branch-scoped in memory.
  useEffect(() => {
    let cancelled = false;
    // Switching branches invalidates any pending upload: bump the generation
    // and drop the record so a late completion can never reinsert it.
    attachGeneration.current += 1;
    setAttachment(null);
    setAttachError(null);
    if (!branchId) return;
    api.listDrafts()
      .then((res) => {
        if (!cancelled) {
          const mine = res.drafts.find((d) => d.branch_id === branchId);
          setText(mine?.text ?? "");
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [branchId]);

  // Debounced draft save per branch (text only).
  const setTextWithDraft = useCallback((value: string) => {
    setText(value);
    if (!branchId) return;
    const timers = draftTimers;
    const prev = timers.get(branchId);
    if (prev) window.clearTimeout(prev);
    timers.set(branchId, window.setTimeout(() => {
      void api.saveDraft(branchId, value).catch(() => {});
    }, 500));
  }, [branchId]);

  const submit = useCallback(() => {
    const trimmed = text.trim();
    // Send is blocked while an upload is pending or failed: the record must
    // be resolved (ready) or removed before the turn goes out.
    if (!trimmed || isStreaming || disabled) return;
    if (attachment && attachment.phase !== "ready") return;
    const attachmentIds = attachment?.phase === "ready" && attachment.attachmentId ? [attachment.attachmentId] : [];
    onSubmit(trimmed, effort, detail, workScope, attachmentIds);
    setText("");
    // Clear only on the send path; a failed send keeps the composer intact
    // because onSubmit throws before clearing here (App clears via state).
    attachGeneration.current += 1;
    setAttachment(null);
    if (branchId) void api.saveDraft(branchId, "").catch(() => {});
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }, [text, effort, detail, workScope, isStreaming, disabled, onSubmit, branchId, attachment]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (composing.current) return; // Respect IME composition.
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
      if (e.key === "Escape") {
        setShowReasoning(false);
        setShowScope(false);
      }
    },
    [submit],
  );

  // Auto-resize textarea.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // Close popovers on outside click.
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".reasoning-popover") && !target.closest(".reasoning-trigger")) setShowReasoning(false);
      if (!target.closest(".scope-popover") && !target.closest(".scope-trigger")) setShowScope(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  return (
    <div className="composer">
      <textarea
        ref={textareaRef}
        value={text}
        onChange={(e) => setTextWithDraft(e.target.value)}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        placeholder={disabled ? "Select or create a chat to begin" : "Ask anything… (Enter to send, Shift+Enter for newline)"}
        disabled={disabled}
        aria-label="Message input"
        rows={1}
      />
      {attachment && (
        <div className="attach-chip" role="status">
          <span>
            📎 {attachment.file.name}
            {attachment.phase === "uploading" ? " (uploading…)" : ""}
          </span>
          <button
            className="icon-btn"
            aria-label="Remove attachment"
            onClick={() => {
              // Invalidate the generation first: a completion landing after
              // this is discarded even if React state lags a frame.
              attachGeneration.current += 1;
              setAttachment(null);
            }}
          >
            ✕
          </button>
        </div>
      )}
      {attachError && <div className="error-banner" role="alert">{attachError}</div>}
      <div className="composer-controls">
        <div style={{ position: "relative" }}>
          <button
            className="selector reasoning-trigger"
            onClick={() => setShowReasoning((v) => !v)}
            aria-label={`Reasoning: ${effort}`}
            aria-expanded={showReasoning}
          >
            Reasoning · {EFFORT_OPTIONS.find((o) => o.value === effort)?.label ?? effort}
          </button>
          {showReasoning && (
            <div className="popover reasoning-popover" role="dialog" aria-label="Reasoning settings">
              <div className="popover-row">
                <span className="popover-label">Effort</span>
                <select value={effort} onChange={(e) => setEffort(e.target.value)} aria-label="Reasoning effort">
                  {EFFORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <div className="popover-row">
                <span className="popover-label">Response detail</span>
                <select value={detail} onChange={(e) => setDetail(e.target.value)} aria-label="Response detail">
                  {DETAIL_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "8px 0 0" }}>
                Higher effort explores more but may cost more. Work scope is independent.
              </p>
            </div>
          )}
        </div>

        <div style={{ position: "relative" }}>
          <button
            className="selector scope-trigger"
            onClick={() => setShowScope((v) => !v)}
            aria-label={`Work scope: ${workScope}`}
            aria-expanded={showScope}
          >
            {SCOPE_OPTIONS.find((o) => o.value === workScope)?.label ?? workScope}
          </button>
          {showScope && (
            <div className="popover scope-popover" role="dialog" aria-label="Work scope">
              {SCOPE_OPTIONS.map((o) => (
                <button
                  key={o.value}
                  className="btn ghost"
                  style={{ width: "100%", justifyContent: "flex-start" }}
                  onClick={() => { setWorkScope(o.value); setShowScope(false); }}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="composer-spacer" />

        {onAttach && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              style={{ display: "none" }}
              aria-label="Attach file"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                setAttachError(null);
                const generation = ++attachGeneration.current;
                setAttachment({ generation, file, phase: "uploading", attachmentId: null });
                try {
                  const result = await onAttach(file);
                  // Late completion guard: only a record whose generation
                  // still matches — same branch, not removed/replaced — may
                  // promote the upload to ready with its persisted ID.
                  if (generation === attachGeneration.current) {
                    setAttachment({
                      generation, file,
                      phase: result?.attachmentId ? "ready" : "error",
                      attachmentId: result?.attachmentId ?? null,
                      error: result?.attachmentId ? undefined : "Upload produced no attachment ID",
                    });
                    if (!result?.attachmentId) setAttachError("Upload failed: no attachment ID returned");
                  }
                } catch (err) {
                  if (generation === attachGeneration.current) {
                    setAttachError(err instanceof Error ? err.message : String(err));
                    setAttachment({ generation, file, phase: "error", attachmentId: null, error: String(err) });
                  }
                } finally {
                  if (fileInputRef.current) fileInputRef.current.value = "";
                }
              }}
            />
            <button
              className="icon-btn"
              aria-label="Attach file"
              title="Attach a file as a source"
              disabled={disabled || isStreaming}
              onClick={() => fileInputRef.current?.click()}
            >
              📎
            </button>
          </>
        )}

        {isStreaming ? (
          <button className="btn danger" onClick={onStop} aria-label="Stop generation">
            ■ Stop
          </button>
        ) : (
          <button
            className="btn primary"
            onClick={submit}
            disabled={disabled || !text.trim() || (attachment != null && attachment.phase !== "ready")}
            title={attachment && attachment.phase !== "ready" ? "Wait for the attachment to finish uploading" : undefined}
            aria-label="Send message"
          >
            ↑ Send
          </button>
        )}
      </div>
    </div>
  );
}
