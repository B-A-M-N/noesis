import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { FilePicker, type PickerFile } from "../../components/FilePicker.js";
import { useBranchAttachments } from "../../hooks/useBranchAttachments.js";
import { useBranchDraft } from "./useBranchDraft.js";
import { useSubmitIntent, type ComposerSubmitPayload, type ComposerSubmitResult } from "./useSubmitIntent.js";
import { ComposerControls } from "./ComposerControls.js";
import { McpMentionPicker, mentionPickerKey, pickerRows, type McpMentionOption } from "./McpMentionPicker.js";
import { McpMentionChip } from "./McpMentionChip.js";
import { McpPermissionDialog } from "./McpPermissionDialog.js";
import { useMcpMentions, detectMentionToken, type SelectedMcp } from "./useMcpMentions.js";
import { api } from "../../api.js";

/**
 * P0 §2 (parser): true when the caret sits inside an inline code span or a
 * fenced code block — the mention picker must NEVER open there. Cheap scan
 * over the text before the caret: fences are lines starting with ``` (odd
 * count = inside a fence), inline spans are unbalanced single backticks on
 * the current line.
 */
function insideCodeContext(text: string, caret: number): boolean {
  const before = text.slice(0, caret);
  const lines = before.split("\n");
  let fenceCount = 0;
  for (const line of lines) fenceCount += line.trim().startsWith("```") ? 1 : 0;
  if (fenceCount % 2 === 1) return true;
  const currentLine = lines[lines.length - 1] ?? "";
  const backticks = (currentLine.match(/`/g) ?? []).length;
  return backticks % 2 === 1;
}

async function api_listGrantsSafe(): Promise<Array<Record<string, unknown>>> {
  try {
    return (await api.listGrants()).grants;
  } catch {
    return [];
  }
}

function api_createGrantSafe(body: { subjectKind: "mcp_server"; subjectId: string; scope: "chat" | "project" | "global"; scopeId: string; note?: string }): Promise<{ grant: { id: string } }> {
  return api.createGrant(body);
}

export type { ComposerSubmitPayload, ComposerSubmitResult };

export interface ComposerDraftSnapshot {
  text: string;
  attachmentIds: string[];
  effort: string;
  /** null = untouched: inherits the saved default (§6). */
  detail: string | null;
  workScope: string;
  /** B1: Write-only deliverable preset; null/undefined outside write scope. */
  writeFormat?: string | null;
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
  /** §behavioral: owner default profile for the inheritance hint. */
  ownerDefaultProfile?: string | null;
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
  /** §4: open Settings → MCP (Add MCP action in the mention picker). */
  onOpenMcpSettings?: () => void;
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
  onOpenMcpSettings,
  subagentsAvailable = false,
  subagentsDefaultEnabled = false,
  ownerDefaultEffort = null,
  ownerDefaultDetail = null,
  ownerDefaultProfile = null,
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
  // B1: Write-only deliverable preset. Meaningful only for workScope=write;
  // cleared when the scope leaves write so a stale format never leaks into
  // another scope's request.
  const [writeFormat, setWriteFormat] = useState<string | null>(null);
  useEffect(() => {
    if (workScope !== "write") setWriteFormat(null);
  }, [workScope]);
  // §behavioral: "" inherits the owner default; an explicit pick (even back
  // to Default) is a real one-turn choice, omitted otherwise.
  const [behavioralProfile, setBehavioralProfile] = useState<string | null>(null);
  const [subagentsOverride, setSubagentsOverride] = useState<boolean | null>(null);
  const subagents = subagentsOverride ?? subagentsDefaultEnabled;
  const [closePopoversSeq, setClosePopoversSeq] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);

  // §4/§6/§7: mention picker, chips and the inline permission dialog.
  const mentions = useMcpMentions(branchId, chatId);
  const mentionActiveIdxRef = useRef(0);
  const onAddMcpClick = useCallback(() => {
    mentions.closePicker();
    onOpenMcpSettings?.();
  }, [mentions, onOpenMcpSettings]);
  const [permissionTarget, setPermissionTarget] = useState<McpMentionOption | null>(null);
  // P0 §1.2: the Allow-once DECISION is captured per selection and sent as
  // `allowOnce` on the NEXT submit only. It is never persisted in the draft
  // and never inferred from selection state; a consumed send clears it.
  /** P0 §1.2 one-turn consent: serverId -> the option the user confirmed
   * (its selectedToolNames narrowing travels with the allow-once grant). */
  const allowOnceRef = useRef<Map<string, McpMentionOption>>(new Map());
  const standingGrantsRef = useRef<Array<Record<string, unknown>>>([]);
  useEffect(() => {
    let cancelled = false;
    api_listGrantsSafe().then((grants) => {
      if (!cancelled) standingGrantsRef.current = grants;
    });
    return () => {
      cancelled = true;
    };
  }, [chatId]);
  // Selecting a server that lacks a standing grant for this chat opens the
  // permission dialog BEFORE the chip appears (§7: no silent authority).
  const mentionSelect = (option: McpMentionOption) => {
    const hasStanding = standingGrantsRef.current.some((g) => {
      if (g["subject_kind"] !== "mcp_server" || g["subject_id"] !== option.serverId || g["revoked_at"] != null) return false;
      const scope = g["scope"];
      return scope === "global" || (scope === "chat" && g["scope_id"] === chatId) || (scope === "project" && projectId && g["scope_id"] === projectId);
    });
    if (!hasStanding) {
      setPermissionTarget(option);
      mentions.closePicker();
      return;
    }
    // A fresh standing grant was granted in another tab/path: the decision
    // ref must not carry a stale allow-once for a now-covered server.
    allowOnceRef.current.delete(option.serverId);
    mentions.select(option);
  };
  // Chip status from the cached sanitized catalog (no live calls).
  const catalogStatus = (serverId: string): "connected" | "disconnected" | "unauthorized" | "disabled" => {
    const c = mentions.catalog.find((m) => m.serverId === serverId);
    if (!c) return "connected";
    if (c.disabled) return "disabled";
    return c.connected ? "connected" : "disconnected";
  };
  // The picker anchors just above the composer box.
  const mentionPickerTop = (): number => -4;
  const mentionAllow = async (scope: "turn" | "chat" | "project" | "global", selectedToolNames?: string[]) => {
    if (!permissionTarget) return;
    // P1-01: the dialog's confirmed subset pins onto the chip — the payload
    // narrows to exactly what was reviewed, for turn consent AND grants.
    const decided: McpMentionOption = {
      ...permissionTarget,
      selectedToolNames: selectedToolNames?.slice(),
    };
    if (scope === "turn") {
      // P0 §1.2: no grant is written here. The DECISION is recorded and
      // travels as `allowOnce` on the next submit; the server (acceptance
      // path) mints the run-bound grant inside its transaction. Selection
      // alone never persists authority, and the decision dies with this
      // composer state — never into the persisted draft.
      // P1-01: the per-tool narrowing the dialog showed travels WITH the
      // decision — one-turn consent covers exactly the confirmed subset.
      allowOnceRef.current.set(permissionTarget.serverId, decided);
      mentions.select(decided);
      setPermissionTarget(null);
      return;
    }
    const scopeId = scope === "chat" ? chatId : scope === "project" ? projectId : permissionTarget.serverId;
    if (!scopeId) throw new Error("No chat or project to attach the permission to");
    await api_createGrantSafe({
      subjectKind: "mcp_server",
      subjectId: permissionTarget.serverId,
      scope: scope === "global" ? "global" : scope,
      scopeId,
      note: `Granted from composer (@${permissionTarget.alias})`,
    });
    allowOnceRef.current.delete(permissionTarget.serverId);
    standingGrantsRef.current = await api_listGrantsSafe();
    mentions.select(decided);
    setPermissionTarget(null);
  };

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  // P0 §2: timestamp of the last text paste; the picker stays closed for a
  // short window after it so pasted "@" never opens the picker.
  const pastedAtRef = useRef(0);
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

  const { text, updateDraft, setDraftAttachments, setDraftMcpSelection, captureForSubmit, clearAfterSubmit } = useBranchDraft({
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
    // §10: restore persisted MCP chips (never authority — just the picker).
    onHydrateMcpSelection: (selection) => {
      const mode = (selection as { mode?: string } | null)?.mode;
      // P0 §2: a persisted `none` restores as the intentional No-MCP state.
      if (mode === "none") {
        mentions.setSelected([]);
        mentions.setExplicitNone(true);
        return;
      }
      const servers = (selection as { servers?: Array<{ serverId: string; selectedToolNames?: string[] }> } | null)?.servers ?? [];
      if (servers.length === 0) return;
      // A2.3: pin the generation captured at hydration start; a branch
      // switch or a later hydration invalidates this response. The captured
      // selection identity also discards a stale response that would
      // otherwise resurrect a selection the user already changed.
      const generation = selectionGenerationRef.current;
      const hydratingSelection = servers;
      void mentions.refreshCatalog().then((catalog) => {
        if (selectionGenerationRef.current !== generation) return; // late response
        const current = mentions.selected;
        if (current.some((cur) => hydratingSelection.some((h) => h.serverId === cur.serverId)) && current.length > hydratingSelection.length) return; // user edited meanwhile
        mentions.setSelected(
          hydratingSelection
            .filter((s) => !current.some((cur) => cur.serverId === s.serverId))
            .map((s) => {
              const c = catalog.find((m) => m.serverId === s.serverId);
              return {
                serverId: s.serverId,
                alias: c?.alias ?? s.serverId,
                name: c?.name ?? s.serverId,
                // P1-01: the exact per-tool narrowing restores with the chip.
                ...(s.selectedToolNames !== undefined ? { selectedToolNames: [...s.selectedToolNames] } : {}),
              };
            }),
        );
      });
    },
  });

  const prevScopeBranchRef = useRef<string | null | undefined>(branchId);
  // Review A2.3: the async catalog refresh inside onHydrateMcpSelection
  // resolves AFTER branch switches. A late `setSelected` from the previous
  // branch's selection must never land on the new branch's composer state.
  const selectionGenerationRef = useRef(0);
  useEffect(() => {
    selectionGenerationRef.current += 1;
  }, [branchId]);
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
    onDraftChange({ text, attachmentIds: readyIds, effort, detail, workScope, writeFormat });
  }, [onDraftChange, text, attachments, effort, detail, workScope, writeFormat, setDraftAttachments]);

  useEffect(() => {
    if (!draftSeed) return;
    updateDraft(draftSeed.text);
    textareaRef.current?.focus();
  }, [draftSeed, updateDraft]);

  // §10: chip edits persist with the draft (add, remove, clear) so a reload
  // or chat switch restores them branch-bound. Only when a branch exists.
  // Skip the transition render: during a branch switch the selection resets
  // to [] BEFORE the new branch's draft hydrates; writing an explicit empty
  // then would race (and can clobber) the queued text snapshot and the
  // incoming selection.
  const prevSelectedLenRef = useRef(0);
  useEffect(() => {
    const prevLen = prevSelectedLenRef.current;
    prevSelectedLenRef.current = mentions.selected.length;
    if (!branchId) return;
    if (prevLen === 0 && mentions.selected.length === 0) return; // mount/reset, nothing changed
    // P0 §2 (draft ownership): a REMOVAL (or an explicit user clear) persists
    // `none` — "No MCP" — so the stale selection cannot return on reload and
    // cannot silently expose every standing server via default. Only the
    // initial hydration state (never non-zero) skips the write.
    if (mentions.selected.length === 0) {
      if (prevLen > 0) setDraftMcpSelection({ mode: "none" });
      return;
    }
    // P1-01: the per-tool narrowing persists with the draft — a reload
    // restores exactly the confirmed subset, never the whole approved set.
    setDraftMcpSelection({
      mode: "selected",
      servers: mentions.selected.map((s) => ({
        serverId: s.serverId,
        ...(s.selectedToolNames !== undefined ? { selectedToolNames: [...s.selectedToolNames] } : {}),
      })),
    });
  }, [branchId, mentions.selected, setDraftMcpSelection]);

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
      // B1: the format joins the retry fingerprint — a retry with a
      // different preset is a different intent.
      writeFormat,
      behavioralProfile,
      attachmentIds,
      pickedSourceIds: pickedSourceIds ?? [],
      imageSelections: imageSelections.map((s) => ({
        selectionId: s.selectionId,
        revisionId: s.revisionId,
        delivery: s.delivery,
      })),
      modelRefId: modelRefId ?? null,
      useSubagents,
      // §10: selected MCP identities join the fingerprint — a retry with a
      // different selection is a genuinely different intent.
      mcpSelection: mentions.toSelectionPayload(),
    });
    const idempotencyKey = resolveKey(baseSnapshot);

    setSubmitPending(true);
    // P0 §1.2: allowOnce carries ONLY the servers the user explicitly
    // approved this turn (dialog decision), restricted to the submitted
    // selection. Recomputed at submit time from the live decision set —
    // cached selections or stale chips can never mint a grant.
    const submittedSelection = mentions.toSelectionPayload();
    const submittedAllowOnce =
      submittedSelection.mode === "selected" && allowOnceRef.current.size > 0
        ? {
            servers: submittedSelection.servers
              .filter((s) => allowOnceRef.current.has(s.serverId))
              .map((s) => {
                const decided = allowOnceRef.current.get(s.serverId)!;
                // P1-01: the consent is exactly what the dialog confirmed —
                // its narrowing, not the chip's current state.
                const narrowed = decided.selectedToolNames;
                return { serverId: s.serverId, ...(narrowed !== undefined ? { selectedToolNames: [...narrowed] } : {}) };
              }),
          }
        : undefined;
    void onSubmit({
      text: submittedText,
      effort,
      detail,
      workScope,
      // B1: sent only for write scope — other scopes never carry it.
      ...(workScope === "write" && writeFormat ? { writeFormat } : {}),
      behavioralProfile,
      attachmentIds,
      useSubagents,
      idempotencyKey,
      // §6: typed per-turn MCP selection travels with the submit (chips).
      mcpSelection: submittedSelection,
      ...(submittedAllowOnce ? { allowOnce: submittedAllowOnce } : {}),
    })
      .then((result) => {
        settleKey(result);
        if (result.outcome === "accepted") {
          const cleared = clearAfterSubmit(submittedDraft, result.resolvedBranchId ?? null);
          clearIfUnchanged(submittedGeneration);
          // §10: chips clear only with an accepted submission of THIS draft.
          mentions.clear();
          // P0 §1.2: a consumed Allow-once decision dies with its accepted
          // send; the next send needs a fresh decision (or a standing grant).
          allowOnceRef.current.clear();
          if (cleared && textareaRef.current) textareaRef.current.style.height = "auto";
          // A one-turn reasoning override is consumed by its accepted send:
          // the composer returns to Default so the next message inherits the
          // saved preference chain. Overrides survive rejection or retry
          // (this branch runs only on "accepted"), and only THIS draft's
          // choice is cleared — another chat's composer state is untouched.
          setEffort("default");
          // §behavioral (review P1): the profile override is consumed the
          // same way — only on ACCEPTED sends. Rejection/validation failure/
          // retry keep the selection available. null = inherit (one-turn
          // override semantics; the draft snapshot intentionally does not
          // persist it).
          setBehavioralProfile(null);
        }
      })
      .finally(() => setSubmitPending(false));
  }, [
    text,
    effort,
    detail,
    workScope,
    writeFormat,
    behavioralProfile,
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
    mentions,
    setSubmitPending,
  ]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (composing.current) return;
      // §4: picker navigation consumes Enter/Tab/arrows — Enter must NEVER
      // submit while a mention is being selected.
      if (mentions.pickerOpen) {
        // P0 §2: the SAME ordered, filtered row array the picker renders —
        // the highlighted row is exactly the row Enter/Tab acts on. The Add
        // row exists only after the catalog resolved.
        const { rows: visible, showAddMcp } = pickerRows(mentions.catalog, mentions.pickerQuery, mentions.selected.map((s) => s.serverId), mentions.catalogReady);
        const rowCount = visible.length + (showAddMcp ? 1 : 0);
        const consumed = mentionPickerKey(
          e,
          rowCount,
          mentionActiveIdxRef.current,
          (n) => { mentionActiveIdxRef.current = n; },
          () => {
            const option = visible[mentionActiveIdxRef.current];
            if (option) {
              mentionSelect(option);
            } else if (showAddMcp) {
              onAddMcpClick();
            }
          },
          () => mentions.closePicker(),
        );
        if (consumed) return;
      }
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
        onChange={(e) => {
          updateDraft(e.target.value);
          // §4 / P0 §2 trigger: "@" at a token boundary OUTSIDE inline and
          // fenced code opens the mention picker; the query updates on every
          // keystroke and a completed token (space terminated) closes it.
          const el = e.currentTarget;
          const caret = el.selectionStart ?? el.value.length;
          const token = detectMentionToken(el.value, caret);
          const justPasted = Date.now() - pastedAtRef.current < 250;
          if (token && !justPasted && !insideCodeContext(el.value, caret)) {
            if (mentions.pickerOpen) {
              mentions.updateQuery(token.query);
            } else {
              mentions.openPicker(token.query);
            }
          } else if (mentions.pickerOpen && (!token || justPasted)) {
            mentions.closePicker();
          }
        }}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData?.files ?? []);
          if (files.length > 0) {
            e.preventDefault();
            void intake?.(files);
            return;
          }
          // P0 §2: text paste must never open the picker, even when the
          // pasted text contains "@alias" — suppress the trigger that the
          // change event would otherwise fire.
          pastedAtRef.current = Date.now();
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

      {/* §4: selected MCP chips — removable, branch-bound, never executing. */}
      {mentions.selected.length > 0 && (
        <div className="attach-chip" role="status" aria-label="Selected MCP servers" data-testid="mcp-chips">
          {mentions.selected.map((s: SelectedMcp) => (
            <McpMentionChip
              key={s.serverId}
              alias={s.alias}
              name={s.name}
              status={catalogStatus(s.serverId)}
              selectedCount={s.selectedToolNames?.length}
              onRemove={() => {
                // Removing the chip also withdraws any pending one-turn
                // decision for it — the decision never outlives its chip.
                allowOnceRef.current.delete(s.serverId);
                mentions.remove(s.serverId);
              }}
              onEdit={
                catalogStatus(s.serverId) === "connected"
                  ? () => {
                      // P1-01: reopen the review dialog over the live
                      // approved set, pre-checked with the current pin.
                      const option = mentions.catalog.find((m) => m.serverId === s.serverId);
                      if (option) setPermissionTarget({ ...option, selectedToolNames: s.selectedToolNames });
                    }
                  : undefined
              }
            />
          ))}
        </div>
      )}

      {permissionTarget && (
        <McpPermissionDialog
          serverName={permissionTarget.name}
          alias={permissionTarget.alias}
          approvedToolNames={mentions.catalog.find((m) => m.serverId === permissionTarget.serverId)?.approvedToolNames ?? []}
          toolCount={mentions.catalog.find((m) => m.serverId === permissionTarget.serverId)?.toolCount}
          approvedCount={mentions.catalog.find((m) => m.serverId === permissionTarget.serverId)?.approvedCount}
          chatId={chatId ?? null}
          projectId={projectId ?? null}
          initialSelectedToolNames={
            mentions.selected.find((s) => s.serverId === permissionTarget.serverId)?.selectedToolNames
          }
          onAllow={mentionAllow}
          onCancel={() => setPermissionTarget(null)}
        />
      )}

      <McpMentionPicker
        open={mentions.pickerOpen && !disabled}
        query={mentions.pickerQuery}
        anchorTop={mentionPickerTop()}
        selectedServerIds={mentions.selected.map((s) => s.serverId)}
        onSelect={mentionSelect}
        onAddMcp={onAddMcpClick}
        items={mentions.catalog}
        itemsReady={mentions.catalogReady}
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
        writeFormat={writeFormat}
        onWriteFormatChange={setWriteFormat}
        behavioralProfile={behavioralProfile}
        onBehavioralProfileChange={(v) => setBehavioralProfile(v === "" ? null : v)}
        ownerDefaultProfile={ownerDefaultProfile}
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
