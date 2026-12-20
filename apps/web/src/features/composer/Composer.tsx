import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { FilePicker, type PickerFile } from "../../components/FilePicker.js";
import { useBranchAttachments } from "../../hooks/useBranchAttachments.js";
import { useBranchDraft } from "./useBranchDraft.js";
import { useSubmitIntent, type ComposerSubmitPayload, type ComposerSubmitResult } from "./useSubmitIntent.js";
import { ComposerControls } from "./ComposerControls.js";

export type { ComposerSubmitPayload, ComposerSubmitResult };

export interface ComposerDraftSnapshot {
  text: string;
  attachmentIds: string[];
  effort: string;
  /** null = untouched: inherits the saved default (§6). */
  detail: string | null;
  workScope: string;
}

export interface ComposerProps {
  onSubmit: (payload: ComposerSubmitPayload) => Promise<ComposerSubmitResult>;
  /** H: set by App when it creates a NEW chat for this composer. */
  adoptNextBranchRef?: MutableRefObject<boolean>;
  onDraftChange?: (draft: ComposerDraftSnapshot) => void;
  subagentsAvailable?: boolean;
  subagentsDefaultEnabled?: boolean;
  /** Owner-wide Default reasoning shown on the Default trigger. */
  ownerDefaultEffort?: string | null;
  /** Saved default detail; "adaptive" stays an explicit choice (§6). */
  ownerDefaultDetail?: string | null;
  /** Saved Enter-submits preference; Enter submits only when true (§6). */
  ownerSendOnEnter?: boolean;
  onStop: () => void;
  isStreaming: boolean;
  disabled: boolean;
  projectId?: string | null;
  chatId?: string | null;
  branchId?: string | null;
  modelRefId?: string | null;
  onAttach?: (file: File) => Promise<{ attachmentId?: string; assetId?: string; width?: number; height?: number } | void>;
  onOpenImage?: (assetId: string) => void;
  onCreateImage?: () => void;
  imageSelections?: Array<{ selectionId: string; revisionId: string; label: string; delivery: "crop" | "crop_and_overview" | "full" }>;
  onRemoveImageSelection?: (selectionId: string) => void;
  pickerFiles?: PickerFile[];
  pickedSourceIds?: string[];
  onTogglePickedSource?: (id: string) => void;
  onOpenPicker?: () => void;
  draftSeed?: { text: string; seq: number } | null;
}

export function Composer({
  onSubmit,
  adoptNextBranchRef,
  onDraftChange,
  onStop,
  isStreaming,
  disabled,
  projectId = null,
  chatId = null,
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
  subagentsDefaultEnabled = false,
  ownerDefaultEffort = null,
  ownerDefaultDetail = null,
  ownerSendOnEnter = false,
  draftSeed = null,
}: ComposerProps) {
  // "default" = inherit the saved preference chain (chat → model → owner
  // default → provider behavior). An explicit Auto or a level is a real
  // one-turn choice, cleared after its accepted send.
  const [effort, setEffort] = useState("default");
  // Untouched selection inherits the saved default (§6): the accepted turn
  // OMITS the detail key so the server resolves the owner preference. A
  // explicit pick (even back to Adaptive) stops inheriting.
  const [detail, setDetail] = useState<string | null>(ownerDefaultDetail ?? null);
  const [workScope, setWorkScope] = useState("chat");
  const [subagentsOverride, setSubagentsOverride] = useState<boolean | null>(null);
  const subagents = subagentsOverride ?? subagentsDefaultEnabled;
  const [closePopoversSeq, setClosePopoversSeq] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);

  const {
    attachments,
    attachError,
    intakeFiles: intake,
    hydrateAttachments,
    removeAttachment,
    retryAttachment,
    snapshotGeneration,
    clearIfUnchanged,
  } = useBranchAttachments(branchId, onAttach);
  // Stable across renders so the draft hook's hydration effect can re-attach
  // persisted chips without re-uploading (H).
  const hydrateAttachmentsRef = useRef(hydrateAttachments);
  hydrateAttachmentsRef.current = hydrateAttachments;

  const { submitPending, setSubmitPending, bindLazyTransition, resolveKey, settleKey, lastBoundBranchRef } = useSubmitIntent(
    branchId,
    projectId,
  );

  const { text, updateDraft, setDraftAttachments, captureForSubmit, clearAfterSubmit } = useBranchDraft({
    projectId,
    chatId,
    branchId,
    isLazyFirstSendTransition: bindLazyTransition,
    adoptNextBranchRef,
    /** H: a transition into the branch the submit bound adopts the draft. */
    pendingSubmitBranchRef: lastBoundBranchRef,
    onHydrateAttachments: (ids) => {
      // Re-attach hydrated chips to their already-uploaded records (no
      // re-upload) via the branch-attachments hook.
      hydrateAttachmentsRef.current(ids);
    },
  });

  const prevScopeBranchRef = useRef<string | null | undefined>(branchId);
  useEffect(() => {
    const prev = prevScopeBranchRef.current;
    prevScopeBranchRef.current = branchId;
    if (prev != null && prev !== branchId) {
      setSubagentsOverride(null);
    }
  }, [branchId, projectId]);

  useEffect(() => {
    const readyIds = attachments
      .filter((a) => a.phase === "ready" && a.attachmentId)
      .map((a) => a.attachmentId!);
    // H: attachment-only edits persist too — the snapshot travels with the
    // draft save, so a reload restores chips without re-uploading.
    setDraftAttachments(readyIds);
    if (!onDraftChange) return;
    onDraftChange({ text, attachmentIds: readyIds, effort, detail, workScope });
  }, [onDraftChange, text, attachments, effort, detail, workScope, setDraftAttachments]);

  useEffect(() => {
    if (!draftSeed) return;
    updateDraft(draftSeed.text);
    textareaRef.current?.focus();
  }, [draftSeed, updateDraft]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const submit = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming || disabled || submitPending) return;
    if (attachments.some((a) => a.phase !== "ready")) return;

    const attachmentIds = attachments
      .filter((a) => a.phase === "ready" && a.attachmentId)
      .map((a) => a.attachmentId!);
    const useSubagents = subagentsAvailable && subagents;
    const submittedText = trimmed;
    const submittedDraft = captureForSubmit();
    const submittedGeneration = snapshotGeneration();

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
    const idempotencyKey = resolveKey(baseSnapshot);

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
        settleKey(result);
        if (result.outcome === "accepted") {
          const cleared = clearAfterSubmit(submittedDraft, result.resolvedBranchId ?? null);
          clearIfUnchanged(submittedGeneration);
          if (cleared && textareaRef.current) textareaRef.current.style.height = "auto";
          // A one-turn reasoning override is consumed by its accepted send:
          // the composer returns to Default so the next message inherits the
          // saved preference chain. Overrides survive rejection or retry
          // (this branch runs only on "accepted"), and only THIS draft's
          // choice is cleared — another chat's composer state is untouched.
          setEffort("default");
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
    modelRefId,
    attachments,
    pickedSourceIds,
    imageSelections,
    subagents,
    subagentsAvailable,
    snapshotGeneration,
    clearIfUnchanged,
    captureForSubmit,
    clearAfterSubmit,
    resolveKey,
    settleKey,
    setSubmitPending,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (composing.current) return;
      if (e.key === "Enter" && !e.shiftKey) {
        // Saved preference gates Enter-submit (§6): when off, plain Enter
        // keeps ordinary newline editing and only the Send button submits.
        if (!ownerSendOnEnter) return;
        e.preventDefault();
        submit();
      }
      if (e.key === "Escape") {
        setClosePopoversSeq((n) => n + 1);
      }
    },
    [submit, ownerSendOnEnter],
  );

  return (
    <div className="composer">
      <textarea
        ref={textareaRef}
        value={text}
        onChange={(e) => updateDraft(e.target.value)}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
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

      <ComposerControls
        effort={effort}
        onEffortChange={setEffort}
        ownerDefaultEffort={ownerDefaultEffort}
        ownerDefaultDetail={ownerDefaultDetail}
        detail={detail}
        onDetailChange={setDetail}
        workScope={workScope}
        onWorkScopeChange={setWorkScope}
        subagentsAvailable={subagentsAvailable}
        subagents={subagents}
        onToggleSubagents={() => setSubagentsOverride(!subagents)}
        onCaptureCaret={() => {
          const el = textareaRef.current;
          if (el) {
            selectionRef.current = {
              start: el.selectionStart ?? text.length,
              end: el.selectionEnd ?? text.length,
            };
          }
        }}
        onInsertPreset={(content) => {
          const { start, end } = selectionRef.current;
          updateDraft((prev) => {
            const s = Math.max(0, Math.min(start, prev.length));
            const e = Math.max(s, Math.min(end, prev.length));
            return prev.slice(0, s) + content + prev.slice(e);
          });
          const nextCaret = start + content.length;
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (el) {
              el.focus();
              el.setSelectionRange(nextCaret, nextCaret);
            }
          });
        }}
        closePopoversSeq={closePopoversSeq}
        trailing={
          <>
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
          </>
        }
      />
    </div>
  );
}
