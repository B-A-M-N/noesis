import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { FilePicker } from "./FilePicker";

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
  /** Stable client-side id; survives re-render and identifies one item. */
  clientId: string;
  /** Monotonic upload generation; invalidated on remove/replace/branch change. */
  generation: number;
  file: File;
  phase: "uploading" | "ready" | "error";
  attachmentId: string | null;
  error?: string;
}

/** Ordered list replaces the single-item record; send uses ready items only. */
type AttachedList = AttachedFile[];

interface ComposerProps {
  onSubmit: (
    text: string,
    effort: string,
    detail: string,
    workScope: string,
    attachmentIds: string[],
    useSubagents: boolean,
  ) => Promise<{ outcome: "accepted" } | { outcome: "rejected"; message: string } | { outcome: "uncertain"; message: string }>;
  /** §7 optional delegation. Default Off; the toggle is the only enablement. */
  subagentsEnabled?: boolean;
  onToggleSubagents?: () => void;
  onStop: () => void;
  isStreaming: boolean;
  disabled: boolean;
  chatId?: string | null;
  branchId?: string | null;
  onAttach?: (file: File) => Promise<{ attachmentId?: string } | void>;
  /** Library files offered by the optional picker (already scoped server-side). */
  pickerFiles?: import("./FilePicker").PickerFile[];
  /** Library sources the user explicitly included from the picker. */
  pickedSourceIds?: string[];
  onTogglePickedSource?: (id: string) => void;
  /** Called when the picker dialog opens so scope can load lazily. */
  onOpenPicker?: () => void;
}

const draftTimers = new Map<string, number>();

export function Composer({ onSubmit, onStop, isStreaming, disabled, branchId, onAttach, pickerFiles, pickedSourceIds, onTogglePickedSource, onOpenPicker, subagentsEnabled = false, onToggleSubagents }: ComposerProps) {
  const [text, setText] = useState("");
  const [effort, setEffort] = useState("auto");
  const [detail, setDetail] = useState("adaptive");
  const [workScope, setWorkScope] = useState("chat");
  const [subagents, setSubagents] = useState(false);
  const [showReasoning, setShowReasoning] = useState(false);
  const [showScope, setShowScope] = useState(false);
  // One branch-scoped attachment record. Removal, replacement or branch
  // switching bumps the generation; a late upload completion whose
  // generation no longer matches is discarded, never reinserted.
  const [attachments, setAttachments] = useState<AttachedList>([]);
  const attachGeneration = useRef(0);
  const [attachError, setAttachError] = useState<string | null>(null);
  // True from submit() until the server acknowledges (or rejects) the turn.
  // Blocks duplicate submits; the composer clears only on acceptance.
  const [submitPending, setSubmitPending] = useState(false);

  // Shared multi-file intake for the file input, paste and drag/drop.
  // Bounded concurrency (2), per-item retry, late completions ignored by
  // branch generation AND client id AND attempt number.
  const intakeFiles = useCallback(
    async (files: File[]) => {
      const baseGeneration = attachGeneration.current;
      const items: AttachedFile[] = files.map((file) => ({
        clientId: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        generation: baseGeneration,
        file,
        phase: "uploading",
        attachmentId: null,
      }));
      setAttachments((list) => [...list, ...items]);
      const attempts = new Map<string, number>();
      const uploadOne = async (item: AttachedFile): Promise<void> => {
        const attempt = (attempts.get(item.clientId) ?? 0) + 1;
        attempts.set(item.clientId, attempt);
        try {
          const result = await onAttach!(item.file);
          // Keep the item only if: same branch generation, still in the list,
          // and this is the latest attempt for it.
          setAttachments((list) => {
            if (attachGeneration.current !== baseGeneration) return list;
            if (!list.some((a) => a.clientId === item.clientId)) return list;
            return list.map((a) =>
              a.clientId === item.clientId && (attempts.get(item.clientId) ?? 0) === attempt
                ? { ...a, phase: result?.attachmentId ? "ready" : "error", attachmentId: result?.attachmentId ?? null, error: result?.attachmentId ? undefined : "Upload produced no attachment ID" }
                : a,
            );
          });
          if (!result?.attachmentId) setAttachError(`Upload failed: ${item.file.name}`);
        } catch (err) {
          setAttachments((list) => {
            if (attachGeneration.current !== baseGeneration) return list;
            if (!list.some((a) => a.clientId === item.clientId)) return list;
            return list.map((a) =>
              a.clientId === item.clientId && (attempts.get(item.clientId) ?? 0) === attempt
                ? { ...a, phase: "error", attachmentId: null, error: String(err) }
                : a,
            );
          });
          setAttachError(`${item.file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      // Bounded concurrency: two uploads at a time.
      const queue = [...items];
      const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length > 0) {
          const item = queue.shift();
          if (!item) break;
          await uploadOne(item);
        }
      });
      await Promise.all(workers);
    },
    [onAttach],
  );
  // The composer only renders upload affordances when onAttach is provided;
  // intake without it is a no-op.
  const intake = onAttach ? intakeFiles : undefined;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const composing = useRef(false);

  // Restore the saved draft when the branch changes. Drafts restore text
  // only — a hidden attachment ID is never reinstated from a draft; the
  // attachment record itself stays branch-scoped in memory.
  useEffect(() => {
    let cancelled = false;
    // Switching branches invalidates any pending upload: bump the generation
    // and drop the record so a late completion can never reinsert it.
    attachGeneration.current += 1;
    setAttachments([]);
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
    // Send is blocked while an upload is pending or failed, while a previous
    // submit is in flight, while streaming, or while disabled.
    if (!trimmed || isStreaming || disabled || submitPending) return;
    // Block send while ANY included item is pending or failed; ready items
    // go out in their displayed order.
    if (attachments.some((a) => a.phase !== "ready")) return;
    const attachmentIds = attachments
      .filter((a) => a.phase === "ready" && a.attachmentId)
      .map((a) => a.attachmentId!) as string[];
    const submittedText = trimmed;
    const submittedGeneration = attachGeneration.current;
    setSubmitPending(true);
    void onSubmit(submittedText, effort, detail, workScope, attachmentIds, subagents && subagentsEnabled)
      .then((result) => {
        if (result.outcome === "accepted") {
          // Clear the composer only for content the server accepted, and only
          // if the user has not typed a new draft since sending.
          setText((current) => (current === submittedText ? "" : current));
          if (attachGeneration.current === submittedGeneration) {
            attachGeneration.current += 1;
            setAttachments([]);
          }
          if (branchId) void api.saveDraft(branchId, "").catch(() => {});
          if (textareaRef.current) textareaRef.current.style.height = "auto";
        }
        // rejected/uncertain: text, attachments and draft stay for retry.
      })
      .finally(() => setSubmitPending(false));
  }, [text, effort, detail, workScope, isStreaming, disabled, submitPending, onSubmit, branchId, attachments]);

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
        onPaste={(e) => {
          // Clipboard attachments (screenshots, files) use the same intake;
          // plain text paste stays native.
          const files = Array.from(e.clipboardData?.files ?? []);
          if (files.length === 0) return;
          e.preventDefault();
          setAttachError(null);
          void intake?.(files);
        }}
        onDrop={(e) => {
          const files = Array.from(e.dataTransfer?.files ?? []);
          if (files.length === 0) return;
          e.preventDefault();
          setAttachError(null);
          void intake?.(files);
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
        }}
        placeholder={disabled ? "Select or create a chat to begin" : "Ask anything… (Enter to send, Shift+Enter for newline)"}
        disabled={disabled}
        aria-label="Message input"
        rows={1}
      />
      {attachments.length > 0 && (
        <div className="attach-chip" role="status">
          {attachments.map((item) => (
            <span key={item.clientId} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              📎 {item.file.name}
              {item.phase === "uploading" ? " (uploading…)" : item.phase === "error" ? " (failed)" : ""}
              <button
                className="icon-btn"
                aria-label={`Remove attachment ${item.file.name}`}
                onClick={() => {
                  // Invalidate the item's generation so a completion landing
                  // after removal is discarded even if state lags a frame.
                  attachGeneration.current += 1;
                  setAttachments((list) => list.filter((a) => a.clientId !== item.clientId));
                }}
              >
                ✕
              </button>
            </span>
          ))}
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

        {onToggleSubagents && (
          <button
            className={"selector" + (subagents ? " subagents-on" : "")}
            onClick={() => { setSubagents((v) => !v); onToggleSubagents(); }}
            aria-pressed={subagents}
            aria-label={`Subagents: ${subagents ? "on" : "off"}`}
            title="Allow this turn to spawn independent subagent investigations"
          >
            Subagents · {subagents ? "On" : "Off"}
          </button>
        )}

        <div className="composer-spacer" />

        {onAttach && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              style={{ display: "none" }}
              aria-label="Attach file"
              multiple
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                if (files.length === 0) return;
                setAttachError(null);
                void intake?.(files);
                if (fileInputRef.current) fileInputRef.current.value = "";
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
            {pickerFiles && pickerFiles.length > 0 && (
              <button
                className="icon-btn"
                aria-label="Browse files"
                title="Include a file from the library"
                disabled={disabled || isStreaming}
                onClick={() => {
                  onOpenPicker?.();
                  setPickerOpen(true);
                }}
              >
                🗂
              </button>
            )}
          </>
        )}
        {pickerOpen && pickerFiles && onTogglePickedSource && (
          <FilePicker
            files={pickerFiles}
            selectedIds={new Set(pickedSourceIds ?? [])}
            onToggle={onTogglePickedSource}
            onClose={() => setPickerOpen(false)}
            scopeLabel="This chat's library"
          />
        )}

        {isStreaming ? (
          <button className="btn danger" onClick={onStop} aria-label="Stop generation">
            ■ Stop
          </button>
        ) : (
          <button
            className="btn primary"
            onClick={submit}
            disabled={disabled || !text.trim() || submitPending || attachments.some((a) => a.phase !== "ready")}
            title={attachments.some((a) => a.phase !== "ready") ? "Wait for attachments to finish uploading" : undefined}
            aria-label="Send message"
          >
            ↑ Send
          </button>
        )}
      </div>
    </div>
  );
}
