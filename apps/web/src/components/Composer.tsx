import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { FilePicker, type PickerFile } from "./FilePicker";
import { useBranchAttachments } from "../hooks/useBranchAttachments.js";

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

export interface ComposerSubmitPayload {
  text: string;
  effort: string;
  detail: string;
  workScope: string;
  attachmentIds: string[];
  useSubagents: boolean;
  idempotencyKey: string;
}

export interface ComposerDraftSnapshot {
  text: string;
  attachmentIds: string[];
  effort: string;
  detail: string;
  workScope: string;
}

export type ComposerSubmitResult =
  | { outcome: "accepted"; resolvedBranchId?: string | null }
  | { outcome: "rejected"; message: string; resolvedBranchId?: string | null }
  | { outcome: "uncertain"; message: string; resolvedBranchId?: string | null };

interface ComposerProps {
  onSubmit: (payload: ComposerSubmitPayload) => Promise<ComposerSubmitResult>;
  /** Live draft snapshot callback for Context preview (no separate input). */
  onDraftChange?: (draft: ComposerDraftSnapshot) => void;
  /** Whether the Subagents toggle is available in the composer (default Off per turn). */
  subagentsAvailable?: boolean;
  onStop: () => void;
  isStreaming: boolean;
  disabled: boolean;
  chatId?: string | null;
  branchId?: string | null;
  /** Currently targeted model catalog row ID so changing model mints a fresh retry key. */
  modelRefId?: string | null;
  onAttach?: (file: File) => Promise<{ attachmentId?: string; assetId?: string; width?: number; height?: number } | void>;
  /** Open the lazy ImageWorkspace to inspect/select/edit an attached image asset. */
  onOpenImage?: (assetId: string) => void;
  /** Open the lazy ImageWorkspace in Create image mode. */
  onCreateImage?: () => void;
  /** Selected image regions queued via "Ask about selection". */
  imageSelections?: Array<{ selectionId: string; revisionId: string; label: string; delivery: "crop" | "crop_and_overview" | "full" }>;
  onRemoveImageSelection?: (selectionId: string) => void;
  /** Library files offered by the optional picker (already scoped server-side). */
  pickerFiles?: PickerFile[];
  /** Library sources the user explicitly included from the picker. */
  pickedSourceIds?: string[];
  onTogglePickedSource?: (id: string) => void;
  /** Called when the picker dialog opens so scope can load lazily. */
  onOpenPicker?: () => void;
  /** Optional external draft seed (e.g. clicking an example chip fills the draft without auto-sending). */
  draftSeed?: { text: string; seq: number } | null;
}

const draftTimers = new Map<string, number>();
const draftQueues = new Map<string, Promise<void>>();

function cancelDraftTimer(branchId: string | null | undefined): void {
  if (!branchId) return;
  const prev = draftTimers.get(branchId);
  if (prev !== undefined) {
    window.clearTimeout(prev);
    draftTimers.delete(branchId);
  }
}

function enqueueDraftSave(branchId: string, value: string): void {
  const prev = draftQueues.get(branchId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => api.saveDraft(branchId, value).then(() => undefined, () => undefined));
  draftQueues.set(branchId, next);
}

function newIdempotencyKey(): string {
  return `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function Composer({
  onSubmit,
  onDraftChange,
  onStop,
  isStreaming,
  disabled,
  branchId,
  modelRefId = null,
  onAttach,
  onOpenImage,
  onCreateImage,
  imageSelections = [],
  onRemoveImageSelection,
  pickerFiles,
  pickedSourceIds,
  onTogglePickedSource,
  onOpenPicker,
  subagentsAvailable = false,
  draftSeed = null,
}: ComposerProps) {
  const [text, setText] = useState("");
  const [effort, setEffort] = useState("auto");
  const [detail, setDetail] = useState("adaptive");
  const [workScope, setWorkScope] = useState("chat");
  const [subagents, setSubagents] = useState(false);
  const [showReasoning, setShowReasoning] = useState(false);
  const [showScope, setShowScope] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [presets, setPresets] = useState<Array<{ id: string; name: string; content: string }>>([]);
  const [submitPending, setSubmitPending] = useState(false);

  const {
    attachments,
    attachError,
    intakeFiles: intake,
    removeAttachment,
    retryAttachment,
    snapshotGeneration,
    clearIfUnchanged,
  } = useBranchAttachments(branchId, onAttach);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const composing = useRef(false);

  // §1 B / §6.1: Hold ONE idempotency key per submitted draft intent across
  // uncertain network retries, binding null -> real branch transitions cleanly
  // while refusing reuse across genuinely different branches or edited intents.
  const pendingKeyRef = useRef<{ baseSnapshot: string; boundBranchId: string | null; key: string } | null>(null);
  const draftVersionRef = useRef<number>(0);

  // Expose the live draft snapshot (text, ready attachment IDs, settings) to
  // the shell so the Context panel previews the exact unsent turn.
  useEffect(() => {
    if (!onDraftChange) return;
    const readyIds = attachments
      .filter((a) => a.phase === "ready" && a.attachmentId)
      .map((a) => a.attachmentId!);
    onDraftChange({ text, attachmentIds: readyIds, effort, detail, workScope });
  }, [onDraftChange, text, attachments, effort, detail, workScope]);

  // Apply external draft seed (e.g. example chip or prompt preset) for editing without auto-sending.
  useEffect(() => {
    if (!draftSeed) return;
    draftVersionRef.current += 1;
    setText(draftSeed.text);
    textareaRef.current?.focus();
  }, [draftSeed]);

  // Restore the saved draft when switching between real branches.
  // When transitioning from empty state (null) to a newly created branch,
  // preserve any text the user already typed and bind any pending first-send key.
  const prevBranchIdRef = useRef<string | null | undefined>(branchId);
  useEffect(() => {
    const prev = prevBranchIdRef.current;
    prevBranchIdRef.current = branchId;
    let cancelled = false;
    if (prev != null && prev !== branchId) {
      cancelDraftTimer(prev);
      pendingKeyRef.current = null;
      draftVersionRef.current += 1;
    } else if (prev == null && branchId != null && pendingKeyRef.current?.boundBranchId === null) {
      pendingKeyRef.current.boundBranchId = branchId;
    }
    if (!branchId) return;
    const loadVersion = draftVersionRef.current;
    api
      .listDrafts()
      .then((res) => {
        if (!cancelled && draftVersionRef.current === loadVersion) {
          const mine = res.drafts.find((d) => d.branch_id === branchId);
          if (prev != null && prev !== branchId) {
            setText(mine?.text ?? "");
          } else if (mine?.text) {
            setText((curr) => (curr.length > 0 ? curr : mine.text));
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [branchId]);

  const setTextWithDraft = useCallback(
    (value: string) => {
      draftVersionRef.current += 1;
      const versionAtEdit = draftVersionRef.current;
      setText(value);
      if (!branchId) return;
      cancelDraftTimer(branchId);
      const targetBranch = branchId;
      draftTimers.set(
        targetBranch,
        window.setTimeout(() => {
          draftTimers.delete(targetBranch);
          if (draftVersionRef.current !== versionAtEdit) return;
          enqueueDraftSave(targetBranch, value);
        }, 500),
      );
    },
    [branchId],
  );

  const submit = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming || disabled || submitPending) return;
    if (attachments.some((a) => a.phase !== "ready")) return;

    const attachmentIds = attachments
      .filter((a) => a.phase === "ready" && a.attachmentId)
      .map((a) => a.attachmentId!);
    const useSubagents = subagentsAvailable && subagents;
    const submittedText = trimmed;
    const submittedVersion = draftVersionRef.current;
    const submittedGeneration = snapshotGeneration();

    // Cancel any pending debounced draft save immediately so a stale timer
    // cannot fire after submission and restore the sent text.
    cancelDraftTimer(branchId);

    const baseSnapshot = JSON.stringify({
      text: submittedText,
      effort,
      detail,
      workScope,
      attachmentIds,
      pickedSourceIds: pickedSourceIds ?? [],
      imageSelections: imageSelections.map((s) => ({
        selectionId: s.selectionId,
        revisionId: s.revisionId,
        delivery: s.delivery,
      })),
      modelRefId: modelRefId ?? null,
      useSubagents,
    });
    const currentBranch = branchId ?? null;
    const canReusePending = Boolean(
      pendingKeyRef.current
      && pendingKeyRef.current.baseSnapshot === baseSnapshot
      && (pendingKeyRef.current.boundBranchId === null || pendingKeyRef.current.boundBranchId === currentBranch),
    );
    const idempotencyKey = canReusePending ? pendingKeyRef.current!.key : newIdempotencyKey();
    pendingKeyRef.current = {
      baseSnapshot,
      boundBranchId: canReusePending ? (pendingKeyRef.current!.boundBranchId ?? currentBranch) : currentBranch,
      key: idempotencyKey,
    };

    setSubmitPending(true);
    void onSubmit({
      text: submittedText,
      effort,
      detail,
      workScope,
      attachmentIds,
      useSubagents,
      idempotencyKey,
    })
      .then((result) => {
        if (result.outcome === "accepted") {
          pendingKeyRef.current = null;
          const effectiveBranch = result.resolvedBranchId ?? branchId ?? null;
          cancelDraftTimer(branchId);
          if (effectiveBranch && effectiveBranch !== branchId) cancelDraftTimer(effectiveBranch);
          if (draftVersionRef.current === submittedVersion) {
            draftVersionRef.current += 1;
            setText("");
            if (effectiveBranch) enqueueDraftSave(effectiveBranch, "");
          }
          clearIfUnchanged(submittedGeneration);
          if (textareaRef.current) textareaRef.current.style.height = "auto";
        } else if (result.outcome === "rejected") {
          // Definitive server rejection (4xx): clear key so next edited send gets a fresh one.
          pendingKeyRef.current = null;
        } else if (result.outcome === "uncertain" && result.resolvedBranchId && pendingKeyRef.current) {
          // Bind the uncertain first-send key to the lazily created branch so an
          // unchanged retry replays with the exact same idempotency key.
          pendingKeyRef.current.boundBranchId = result.resolvedBranchId;
        }
      })
      .finally(() => setSubmitPending(false));
  }, [
    text,
    effort,
    detail,
    workScope,
    isStreaming,
    disabled,
    submitPending,
    onSubmit,
    branchId,
    modelRefId,
    attachments,
    pickedSourceIds,
    imageSelections,
    subagents,
    subagentsAvailable,
    snapshotGeneration,
    clearIfUnchanged,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (composing.current) return;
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

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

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
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData?.files ?? []);
          if (files.length === 0) return;
          e.preventDefault();
          void intake?.(files);
        }}
        onDrop={(e) => {
          const files = Array.from(e.dataTransfer?.files ?? []);
          if (files.length === 0) return;
          e.preventDefault();
          void intake?.(files);
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
        }}
        placeholder={disabled ? "Select or create a chat to begin" : "Message Noesis…"}
        disabled={disabled}
        aria-label="Message input"
        rows={1}
      />
      {attachments.length > 0 && (
        <div className="attach-chip" role="status">
          {attachments.map((item) => (
            <span key={item.clientId} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {item.previewUrl ? (
                <img
                  src={item.previewUrl}
                  alt={item.file.name}
                  style={{ width: 22, height: 22, objectFit: "cover", borderRadius: 3 }}
                />
              ) : (
                "📎"
              )}
              {item.file.name}
              {item.width && item.height ? ` (${item.width}×${item.height})` : ""}
              {item.phase === "uploading" ? " (uploading…)" : item.phase === "error" ? " (failed)" : ""}
              {item.phase === "ready" && item.assetId && onOpenImage && (
                <button
                  className="btn ghost"
                  style={{ fontSize: 11, padding: "1px 5px" }}
                  onClick={() => onOpenImage(item.assetId!)}
                  aria-label={`Inspect image ${item.file.name}`}
                >
                  Inspect
                </button>
              )}
              {item.phase === "error" && (
                <button className="icon-btn" aria-label={`Retry upload ${item.file.name}`} onClick={() => retryAttachment(item)}>
                  ↻
                </button>
              )}
              <button
                className="icon-btn"
                aria-label={`Remove attachment ${item.file.name}`}
                onClick={() => {
                  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
                  removeAttachment(item.clientId);
                }}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      {imageSelections.length > 0 && (
        <div className="attach-chip" role="status" aria-label="Selected image regions">
          {imageSelections.map((sel) => (
            <span key={sel.selectionId} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              🎯 {sel.label} ({sel.delivery === "crop" ? "crop only" : sel.delivery})
              {onRemoveImageSelection && (
                <button
                  className="icon-btn"
                  aria-label={`Remove selection ${sel.label}`}
                  onClick={() => onRemoveImageSelection(sel.selectionId)}
                >
                  ✕
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {attachError && (
        <div className="error-banner" role="alert">
          {attachError}
        </div>
      )}
      <div className="composer-controls">
        <div style={{ position: "relative" }}>
          <button
            className="selector reasoning-trigger"
            onClick={() => setShowReasoning((v) => !v)}
            aria-label={`Reasoning: ${effort}`}
            aria-expanded={showReasoning}
          >
            <span className="composer-label-full">Reasoning · </span>
            {EFFORT_OPTIONS.find((o) => o.value === effort)?.label ?? effort}
          </button>
          {showReasoning && (
            <div className="popover reasoning-popover" role="dialog" aria-label="Reasoning settings">
              <div className="popover-row">
                <span className="popover-label">Effort</span>
                <select value={effort} onChange={(e) => setEffort(e.target.value)} aria-label="Reasoning effort">
                  {EFFORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="popover-row">
                <span className="popover-label">Response detail</span>
                <select value={detail} onChange={(e) => setDetail(e.target.value)} aria-label="Response detail">
                  {DETAIL_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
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
                  onClick={() => {
                    setWorkScope(o.value);
                    setShowScope(false);
                  }}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {subagentsAvailable && (
          <button
            className={"selector" + (subagents ? " subagents-on" : "")}
            onClick={() => setSubagents((v) => !v)}
            aria-pressed={subagents}
            aria-label={`Subagents: ${subagents ? "on" : "off"}`}
            title="Allow this turn to spawn independent subagent investigations"
          >
            <span className="composer-label-full">Subagents · </span>
            {subagents ? "On" : "Off"}
          </button>
        )}

        <div style={{ position: "relative" }}>
          <button
            className="selector"
            onMouseDown={() => {
              const el = textareaRef.current;
              if (el) {
                selectionRef.current = {
                  start: el.selectionStart ?? text.length,
                  end: el.selectionEnd ?? text.length,
                };
              }
            }}
            onClick={() => {
              const next = !showPresets;
              setShowPresets(next);
              if (next) {
                void api
                  .listPromptPresets()
                  .then((r) =>
                    setPresets(
                      (r.presets ?? []).map((p) => ({
                        id: String(p["id"]),
                        name: String(p["name"]),
                        content: String(p["content"]),
                      })),
                    ),
                  )
                  .catch(() => {});
              }
            }}
            aria-label="Prompt presets"
            aria-expanded={showPresets}
            title="Insert a saved prompt preset without sending"
          >
            Presets
          </button>
          {showPresets && (
            <div className="popover" role="dialog" aria-label="Insert prompt preset" style={{ minWidth: 220 }}>
              {presets.length === 0 ? (
                <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 4 }}>
                  No prompt presets saved yet. Add one in Settings → Memory.
                </p>
              ) : (
                presets.map((p) => (
                  <button
                    key={p.id}
                    className="btn ghost"
                    style={{ width: "100%", justifyContent: "flex-start" }}
                    onClick={() => {
                      const { start, end } = selectionRef.current;
                      setText((prev) => {
                        const s = Math.max(0, Math.min(start, prev.length));
                        const e = Math.max(s, Math.min(end, prev.length));
                        return prev.slice(0, s) + p.content + prev.slice(e);
                      });
                      const nextCaret = start + p.content.length;
                      setShowPresets(false);
                      requestAnimationFrame(() => {
                        const el = textareaRef.current;
                        if (el) {
                          el.focus();
                          el.setSelectionRange(nextCaret, nextCaret);
                        }
                      });
                    }}
                  >
                    {p.name}
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        <div className="composer-spacer" />

        {onCreateImage && (
          <button
            className="icon-btn"
            aria-label="Create image"
            title="Create or edit an image"
            onClick={onCreateImage}
          >
            🖼
          </button>
        )}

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
          <button className="btn danger composer-send-btn" onClick={onStop} aria-label="Stop generation">
            ■<span className="composer-label-full"> Stop</span>
          </button>
        ) : (
          <button
            className="btn primary composer-send-btn"
            onClick={submit}
            disabled={disabled || !text.trim() || submitPending || attachments.some((a) => a.phase !== "ready")}
            title={attachments.some((a) => a.phase !== "ready") ? "Wait for attachments to finish uploading" : undefined}
            aria-label="Send message"
          >
            ↑<span className="composer-label-full"> Send</span>
          </button>
        )}
      </div>
    </div>
  );
}
