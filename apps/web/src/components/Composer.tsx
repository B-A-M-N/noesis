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
  const [attached, setAttached] = useState<File | null>(null);
  const [attachedId, setAttachedId] = useState<string | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

  // Restore the saved draft when the branch changes.
  useEffect(() => {
    let cancelled = false;
    if (!branchId) return;
    api.listDrafts()
      .then((res) => {
        if (!cancelled) {
          const mine = res.drafts.find((d) => d.branch_id === branchId);
          setText(mine?.text ?? "");
          setAttachedId((mine as { attachmentIds?: string[] })?.attachmentIds?.[0] ?? null);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [branchId]);

  // Debounced draft save per branch.
  const setTextWithDraft = useCallback((value: string) => {
    setText(value);
    if (!branchId) return;
    const timers = draftTimers;
    const prev = timers.get(branchId);
    if (prev) window.clearTimeout(prev);
    timers.set(branchId, window.setTimeout(() => {
      void api.saveDraft(branchId, value, attachedId ? [attachedId] : undefined).catch(() => {});
    }, 500));
  }, [branchId, attachedId]);

  const submit = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming || disabled) return;
    onSubmit(trimmed, effort, detail, workScope, attachedId ? [attachedId] : []);
    setText("");
    setAttached(null);
    setAttachedId(null);
    if (branchId) void api.saveDraft(branchId, "").catch(() => {});
    if (textareaRef.current) textareaRef.current.style.height = "auto";
  }, [text, effort, detail, workScope, isStreaming, disabled, onSubmit, branchId, attachedId]);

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
      {attached && (
        <div className="attach-chip" role="status">
          <span>📎 {attached.name}</span>
          <button className="icon-btn" aria-label="Remove attachment" onClick={() => setAttached(null)}>✕</button>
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
                setAttached(file);
                try {
                  const result = await onAttach(file);
                  if (result?.attachmentId) setAttachedId(result.attachmentId);
                } catch (err) {
                  setAttachError(err instanceof Error ? err.message : String(err));
                  setAttached(null);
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
          <button className="btn primary" onClick={submit} disabled={disabled || !text.trim()} aria-label="Send message">
            ↑ Send
          </button>
        )}
      </div>
    </div>
  );
}
