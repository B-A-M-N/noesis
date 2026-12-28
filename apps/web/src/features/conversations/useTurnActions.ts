import { useCallback } from "react";
import type { Message } from "@noesis/contracts";
import { api, ApiError, toConversationError } from "../../api.js";
import type { ConversationError } from "../../shared/types.js";
import type { ConversationNavigation } from "./useConversationNavigation.js";
import type { ComposerSubmitPayload, ComposerSubmitResult } from "../../shared/types.js";
import type { ModelCatalogRow } from "../../hooks/useModelPicker.js";

import type { PendingSelectionItem } from "../../shared/types.js";
export type { PendingSelectionItem };

export interface TurnActionsDeps {
  activeChatId: string | null;
  activeBranchId: string | null;
  activeProjectId: string | null;
  activeRunId: string | null;
  runStateVersion: number;
  messages: Message[];
  /**
   * Authoritative branch head for submissions (§search-send): the branch's
   * real head from the last chat read — NOT the last displayed message,
   * which is the search hit while an anchor view is open. Null on fresh
   * chats where the server resolves the head itself.
   */
  branchHeadMessageId: string | null;
  /** Record the branch's new head after an accepted turn (§search-send). */
  recordBranchHead: (branchId: string | null, headMessageId: string | null) => void;
  hasConnection: boolean;
  selectedModelRow: ModelCatalogRow | null;
  pickedSourceIds: string[];
  pendingImageSelections: PendingSelectionItem[];
  computeEffectiveAttachmentIds: (rawIds: string[]) => string[];
  clearPendingImageSelections: () => void;
  lazyChatRef: React.MutableRefObject<{ chatId: string; branchId: string | null } | null>;
  /** H: set when THIS composer creates a new chat (lazy first send). */
  composerOwnedChatRef: React.MutableRefObject<boolean>;
  getActiveRunId: () => string | null;
  getStreamingMessageId: () => string | null;
  nav: ConversationNavigation;
  syncUrl: (chatId: string | null, branchId: string | null, projectId: string | null) => void;
  loadChat: (chatId: string, branchId?: string, pushUrl?: boolean, token?: number) => Promise<void>;
  refreshChats: () => Promise<void>;
  subscribeToRun: (
    runId: string,
    messageId: string,
    stateVersion?: number,
    scope?: { chatId: string; branchId: string | null },
  ) => void;
  patchState: (updater: (prev: {
    activeChatId: string | null;
    activeBranchId: string | null;
    messages: Message[];
    branches: Array<{ id: string; parent_id: string | null; head_message_id: string | null }>;
    runState: string;
    activeRunId: string | null;
    sidePanel: null | "context" | "documents" | "decisions";
    activeDocId: string | null;
    error: ConversationError | null;
    fallbackNotice: { runId: string; explanation: string } | null;
  }) => Partial<{
    activeChatId: string | null;
    activeBranchId: string | null;
    messages: Message[];
    branches: Array<{ id: string; parent_id: string | null; head_message_id: string | null }>;
    runState: string;
    activeRunId: string | null;
    sidePanel: null | "context" | "documents" | "decisions";
    activeDocId: string | null;
    error: ConversationError | null;
    fallbackNotice: { runId: string; explanation: string } | null;
  }>) => void;
}

/**
 * Owns all turn-level mutations (submit, stop, cancel child, compare, branch,
 * fork, regenerate, continue, edit-resend, save-as-document), guarded by the
 * monotonic navigation generation so delayed acknowledgements cannot corrupt a
 * newer active view.
 */
export function useTurnActions(deps: TurnActionsDeps) {
  const {
    activeChatId,
    activeBranchId,
    activeProjectId,
    activeRunId,
    runStateVersion,
    messages,
    branchHeadMessageId,
    recordBranchHead,
    hasConnection,
    selectedModelRow,
    pickedSourceIds,
    pendingImageSelections,
    computeEffectiveAttachmentIds,
    clearPendingImageSelections,
    lazyChatRef,
    composerOwnedChatRef,
    getActiveRunId,
    getStreamingMessageId,
    nav,
    syncUrl,
    loadChat,
    refreshChats,
    subscribeToRun,
    patchState,
  } = deps;

  const handleSubmit = useCallback(
    async (payload: ComposerSubmitPayload): Promise<ComposerSubmitResult> => {
      if (hasConnection && !selectedModelRow) {
        const message = "Choose a model in the header before sending.";
        patchState(() => ({ error: { message, operation: "send_turn" } }));
        return { outcome: "rejected", message };
      }
      if (!selectedModelRow) {
        const message = "Select a configured model before sending.";
        patchState(() => ({ error: { message, operation: "send_turn" } }));
        return { outcome: "rejected", message };
      }
      patchState(() => ({ error: null }));
      // §2.3: capture (do not advance) the foreground token. A later user
      // navigation invalidates this submission; the submission itself never
      // invalidates anything. Every continuation re-checks after each await.
      const submitToken = nav.capture();

      let targetChatId = activeChatId;
      let targetBranchId = activeBranchId;
      if (!targetChatId) {
        if (lazyChatRef.current) {
          targetChatId = lazyChatRef.current.chatId;
          targetBranchId = lazyChatRef.current.branchId;
        } else {
          try {
            // H: this composer is creating its own chat — the unsent draft
            // continues into it (the draft hook's adopt decision).
            composerOwnedChatRef.current = true;
            const created = await api.createChat("New chat", false, activeProjectId);
            targetChatId = created.chat.id;
            const detail = await api.getChat(targetChatId);
            targetBranchId = detail.activeBranchId ?? detail.branches[0]?.id ?? null;
            if (!nav.isCurrent(submitToken)) {
              return { outcome: "rejected", message: "Navigation superseded" };
            }
            lazyChatRef.current = { chatId: targetChatId, branchId: targetBranchId };
            patchState(() => ({
              activeChatId: targetChatId,
              activeBranchId: targetBranchId,
              branches: detail.branches,
            }));
            syncUrl(targetChatId, targetBranchId, activeProjectId);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (nav.isCurrent(submitToken)) patchState(() => ({ error: toConversationError(err, "send_turn") }));
            return { outcome: "rejected", message };
          }
        }
      }

      try {
        // §search-send: submit against the branch's authoritative head, not
        // the last DISPLAYED message (the search hit while an anchor view is
        // open). The server's stale-head check stays strict; this keeps the
        // client's expectation honest about which head it is continuing.
        const head = branchHeadMessageId ?? (messages.length > 0 ? messages[messages.length - 1]!.id : null);
        const hasCropSelections = pendingImageSelections.length > 0;
        const effectiveAttachmentIds = computeEffectiveAttachmentIds(payload.attachmentIds);
        const res = await api.submitTurn(targetChatId, {
          text: payload.text,
          branchId: targetBranchId ?? undefined,
          expectedHeadMessageId: head,
          // Composer "auto" (Auto) and "default" (inherit the owner Default)
          // both omit the field, so the server resolves the preference chain:
          // chat → model → owner default → provider behavior.
          effort: payload.effort === "auto" || payload.effort === "default" ? undefined : payload.effort,
          // null (untouched) omits the key so the server resolves the saved
          // defaultDetail; an explicit pick — even Adaptive — travels as-is.
          detail: payload.detail || undefined,
          workScope: payload.workScope,
          // B1: the Write preset travels only with write scope; other
          // scopes never send the field (server treats it as generic).
          ...(payload.workScope === "write" && payload.writeFormat ? { writeFormat: payload.writeFormat } : {}),
          // §behavioral: null (untouched) omits the key so the server
          // resolves the owner default; an explicit pick — even "default"
          // (core doctrine only) — travels as a real one-turn choice.
          // || (review P1): "" is the inheritance sentinel, never a profile
          // id — normalize to omitted so the server resolves the owner
          // default. The composer also normalizes at selection time; this
          // boundary guard keeps the wire clean regardless of payload origin.
          behavioralProfile: payload.behavioralProfile || undefined,
          attachmentIds: effectiveAttachmentIds,
          imageSelections: pendingImageSelections.map((s) => ({
            selectionId: s.selectionId,
            revisionId: s.revisionId,
            delivery: s.delivery,
          })),
          sourceScopeIds: pickedSourceIds,
          subagents: { enabled: payload.useSubagents },
          modelRefId: selectedModelRow.id,
          idempotencyKey: payload.idempotencyKey,
          // P0 §2: the exact displayed selection AND the explicit one-turn
          // decision travel in the POST body — the provider wire can never
          // show a server the composer did not show, and only an explicit
          // decision can mint a run-bound grant.
          mcpSelection: payload.mcpSelection,
          ...(payload.allowOnce ? { allowOnce: payload.allowOnce } : {}),
        });
        lazyChatRef.current = null;
        // The accepted turn already appended the user message: the branch
        // head is NOW res.headMessageId (§search-send). Recording it here
        // keeps the next submission's expectation current without waiting
        // for the terminal reconcile (which races a quick follow-up send).
        recordBranchHead(res.branchId ?? targetBranchId, res.headMessageId ?? null);
        void refreshChats();
        if (!nav.isCurrent(submitToken)) {
          // §2.3: stale response is harmless — do not patch the current view,
          // consume its draft, or subscribe from a superseded callback. The
          // POST already reached targetChatId, so history stays consistent.
          return { outcome: "accepted", resolvedBranchId: res.branchId ?? targetBranchId };
        }
        if (hasCropSelections) clearPendingImageSelections();
        patchState((s) => ({
          activeChatId: targetChatId,
          messages: s.messages.some((m) => m.id === res.userMessageId)
            ? s.messages
            : [
                ...s.messages,
                {
                  id: res.userMessageId,
                  chatId: targetChatId!,
                  branchId: res.branchId ?? s.activeBranchId ?? "",
                  parentId: null,
                  role: "user",
                  content: payload.text,
                  status: "complete",
                  createdAt: new Date().toISOString(),
                } as Message,
              ],
          activeBranchId: res.branchId ?? s.activeBranchId,
        }));
        subscribeToRun(res.runId, res.messageId, res.stateVersion ?? 0, {
          chatId: targetChatId,
          branchId: res.branchId ?? targetBranchId,
        });
        // Real fallback only: the accepted turn's resolution explains when an
        // inherited default was adapted for this target model. Scope the
        // notice to this accepted turn — a later navigation/reload clears it,
        // and the saved preference itself is unchanged.
        if (res.resolution?.explanation) {
          patchState(() => ({ fallbackNotice: { runId: res.runId, explanation: res.resolution.explanation } }));
        } else {
          patchState(() => ({ fallbackNotice: null }));
        }
        return { outcome: "accepted", resolvedBranchId: res.branchId ?? targetBranchId };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const uncertain = !(err instanceof ApiError) || err.status >= 500 || /network|failed to fetch|aborted/i.test(err?.["cause"] as string ?? message);
        if (nav.isCurrent(submitToken)) patchState(() => ({ error: toConversationError(err, "send_turn") }));
        return uncertain
          ? { outcome: "uncertain", message, resolvedBranchId: targetBranchId }
          : { outcome: "rejected", message, resolvedBranchId: targetBranchId };
      }
    },
    [
      activeChatId,
      activeBranchId,
      activeProjectId,
      messages,
      hasConnection,
      selectedModelRow,
      pickedSourceIds,
      pendingImageSelections,
      computeEffectiveAttachmentIds,
      clearPendingImageSelections,
      lazyChatRef,
      nav,
      syncUrl,
      refreshChats,
      subscribeToRun,
      patchState,
    ],
  );

  const handleStop = useCallback(async () => {
    if (!activeRunId) return;
    try {
      await api.runAction(activeRunId, { action: "cancel", expectedStateVersion: runStateVersion });
      patchState(() => ({ runState: "cancelled", activeRunId: null }));
    } catch (err) {
      patchState(() => ({ runState: "idle", activeRunId: null }));
      if (activeChatId) void loadChat(activeChatId, activeBranchId ?? undefined, false);
      if (!(err instanceof ApiError)) patchState(() => ({ error: toConversationError(err, "cancel_run") }));
    }
  }, [activeRunId, runStateVersion, activeChatId, activeBranchId, loadChat, patchState]);

  const handleCancelChild = useCallback(async (childRunId: string) => {
    try {
      const r = await api.getRun(childRunId);
      await api.runAction(childRunId, { action: "cancel", expectedStateVersion: r.run.stateVersion });
    } catch {
      // Child may already be terminal.
    }
  }, []);

  const handleSaveAsDocument = useCallback(
    async (assistantMessageId: string, content: string) => {
      if (!activeChatId || !activeBranchId) return;
      const token = nav.capture();
      try {
        const title = content.split("\n")[0]?.replace(/^#+\s*/, "").slice(0, 80) || "Saved document";
        const res = await api.createDocument({
          chatId: activeChatId,
          branchId: activeBranchId,
          title,
          format: "custom",
          author: "model",
          sourceMessageIds: [assistantMessageId],
        });
        if (!nav.isCurrent(token)) return;
        patchState((s) => nav.isCurrent(token) && s.activeChatId === activeChatId && s.activeBranchId === activeBranchId
          ? { sidePanel: "documents", activeDocId: String(res.document["id"]) }
          : {});
      } catch (err) {
        if (nav.isCurrent(token)) patchState(() => ({ error: toConversationError(err, "branch") }));
      }
    },
    [activeChatId, activeBranchId, nav, patchState],
  );

  const handleEditResend = useCallback(
    async (userMessageId: string, newText: string): Promise<boolean> => {
      if (!activeChatId || !selectedModelRow) return false;
      // Inherit the original turn's scope: the edited message keeps its
      // attachments, image selections, source scope, work scope and
      // subagent policy unless the user changes something — editing text
      // must never silently drop files (audit P2). Effort/detail inherit
      // too (omitted = inherit the saved preference chain).
      const priorSettings = (messages.find((m) => m.id === userMessageId) as
        | { settings?: Record<string, unknown> | null }
        | undefined)?.settings ?? {};
      const attRefs = priorSettings["attachments"] as Array<{ attachmentId?: string }> | undefined;
      const priorAttachmentIds: string[] = (attRefs ?? []).map((a) => a.attachmentId ?? "").filter(Boolean);
      const priorImageSelections =
        (priorSettings["imageSelections"] as Array<{ selectionId: string; revisionId: string; delivery: "crop" | "crop_and_overview" | "full" }>) ?? [];
      const priorSourceScopeIds = (priorSettings["sourceScopeIds"] as string[]) ?? [];
      const ws = priorSettings["workScope"];
      // Preserve the original scope on edit/resend — including workflow —
      // so editing a workflow turn cannot silently downgrade it to chat.
      const priorWorkScope: "chat" | "workflow" | "investigate" | "review" | "write" =
        ws === "investigate" || ws === "review" || ws === "write" || ws === "workflow" ? ws : "chat";
      // B1: preserve the original Write preset on edit/resend so editing a
      // write turn never silently regresses it to generic.
      const priorWriteFormat = typeof priorSettings["writeFormat"] === "string" ? (priorSettings["writeFormat"] as string) : undefined;
      // §2.3: capture the view's token; scope the edit to the chat it started in.
      const actionToken = nav.capture();
      const targetChatId = activeChatId;
      const targetBranchId = activeBranchId;
      try {
        // Inspection fix (P0 §2): edit/resend previously created a request
        // with NO mcpSelection — the new run silently lost the restriction.
        // The edited turn now carries the same Default restriction semantics
        // as any composer send; per-turn selections need fresh consent.
        const res = await api.submitTurn(targetChatId, {
          text: newText,
          branchId: targetBranchId ?? undefined,
          editMessageId: userMessageId,
          modelRefId: selectedModelRow.id,
          idempotencyKey: `edit_turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          workScope: priorWorkScope,
          ...(priorWorkScope === "write" && priorWriteFormat ? { writeFormat: priorWriteFormat } : {}),
          attachmentIds: priorAttachmentIds,
          imageSelections: priorImageSelections,
          sourceScopeIds: priorSourceScopeIds,
          subagents: { enabled: false },
          mcpSelection: { mode: "default" },
        });
        if (!nav.isCurrent(actionToken)) return true;
        await loadChat(targetChatId, res.branchId, true, actionToken);
        if (!nav.isCurrent(actionToken)) return true;
        if (getActiveRunId() !== res.runId) {
          subscribeToRun(res.runId, res.messageId, res.stateVersion ?? 0, {
            chatId: targetChatId,
            branchId: res.branchId ?? targetBranchId,
          });
        }
        return true;
      } catch (err) {
        if (nav.isCurrent(actionToken)) patchState(() => ({ error: toConversationError(err, "compare") }));
        return false;
      }
    },
    [selectedModelRow, messages, nav, loadChat, getActiveRunId, subscribeToRun, patchState],
  );

  const handleCompare = useCallback(
    async (
      userMessageId: string,
      left: { connectionId: string; modelId: string },
      right: { connectionId: string; modelId: string },
    ) => {
      if (!activeChatId || !activeBranchId) return;
      const targetMsg = messages.find((m) => m.id === userMessageId);
      if (!targetMsg) return;
      // §2.3: compare keeps the view it started in; a later navigation wins.
      const actionToken = nav.capture();
      const targetChatId = activeChatId;
      try {
        const res = await api.compareTurn({
          branchId: activeBranchId,
          parentMessageId: targetMsg.parentId ?? null,
          sourceMessageId: targetMsg.id,
          text: targetMsg.content,
          connectionAId: left.connectionId,
          modelAId: left.modelId,
          connectionBId: right.connectionId,
          modelBId: right.modelId,
          idempotencyKey: `cmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        });
        if (!nav.isCurrent(actionToken)) return;
        const firstBranch = res.runs[0]?.branchId;
        if (firstBranch) {
          // Pass the captured token: a resolved compare must not retake the view
          // if the user navigated while it was in flight (§2.4).
          await loadChat(targetChatId, firstBranch, true, actionToken);
        }
      } catch (err) {
        if (nav.isCurrent(actionToken)) {
          patchState(() => ({ error: toConversationError(err, "compare") }));
        }
      }
    },
    [activeChatId, activeBranchId, messages, nav, loadChat, patchState],
  );

  // §2: foreground actions begin() a token at act time; a later user navigation
  // invalidates the continuation immediately. Background refreshes (sidebar list)
  // run without tokens and never open results.
  const handleBranch = useCallback(
    async (msgId: string) => {
      if (!activeChatId) return;
      const token = nav.begin();
      try {
        const r = await api.branchFrom(activeChatId, msgId, `branch_${Date.now()}`, "branch");
        if (!nav.isCurrent(token)) return;
        await loadChat(activeChatId, r.branchId, true, token);
      } catch (err) {
        if (!nav.isCurrent(token)) return;
        patchState(() => ({ error: toConversationError(err, "branch") }));
      }
    },
    [activeChatId, loadChat, nav, patchState],
  );

  const handleFork = useCallback(
    async (msgId: string) => {
      if (!activeChatId) return;
      const token = nav.begin();
      try {
        const r = await api.branchFrom(activeChatId, msgId, `fork_${Date.now()}`, "fork");
        if (!nav.isCurrent(token)) return;
        await refreshChats();
        if (!nav.isCurrent(token)) return;
        await loadChat(r.chatId, r.branchId, true, token);
      } catch (err) {
        if (!nav.isCurrent(token)) return;
        patchState(() => ({ error: toConversationError(err, "fork") }));
      }
    },
    [activeChatId, nav, refreshChats, loadChat, patchState],
  );

  const handleRegenerate = useCallback(
    async (assistantId: string) => {
      if (!activeChatId) return;
      const idx = messages.findIndex((m) => m.id === assistantId);
      const userMsg = messages.slice(0, idx).reverse().find((m) => m.role === "user");
      if (!userMsg) return;
      const token = nav.begin();
      try {
        // The header picker is the CURRENT authority: regenerating reuses
        // the model you would send the next turn with, so "pick a stronger
        // model and hit ↻" works. Falls back to the original turn's model
        // when the picker has none (server behavior unchanged).
        const destination = selectedModelRow
          ? { connectionId: selectedModelRow.connection_id, modelId: selectedModelRow.model_id }
          : undefined;
        const r = await api.regenerate(activeChatId, userMsg.id, `regen_${Date.now()}`, assistantId, destination);
        if (!nav.isCurrent(token)) return;
        await loadChat(activeChatId, r.branchId, true, token);
        if (!nav.isCurrent(token)) return;
        subscribeToRun(r.runId, r.messageId);
      } catch (err) {
        if (!nav.isCurrent(token)) return;
        patchState(() => ({ error: toConversationError(err, "regenerate") }));
      }
    },
    [activeChatId, messages, loadChat, nav, subscribeToRun, patchState, selectedModelRow],
  );

  const handleContinue = useCallback(
    async (assistantId: string) => {
      if (!activeChatId) return;
      const token = nav.begin();
      try {
        const r = await api.continueMessage(activeChatId, assistantId, `cont_${Date.now()}`, {
          branchId: activeBranchId,
          expectedHeadMessageId: assistantId,
        });
        if (!nav.isCurrent(token)) return;
        await loadChat(activeChatId, r.branchId, true, token);
        if (!nav.isCurrent(token)) return;
        subscribeToRun(r.runId, r.messageId);
      } catch (err) {
        if (!nav.isCurrent(token)) return;
        patchState(() => ({ error: toConversationError(err, "continue") }));
      }
    },
    [activeChatId, activeBranchId, loadChat, nav, subscribeToRun, patchState],
  );

  // §R06 durable run control UI: pause (honored at the next safe stage
  // boundary), resume (re-enqueues the paused run), steer (queued command
  // applied once at the next eligible stage). Backend routes exist; these
  // are the missing controls.
  const handlePauseRun = useCallback(async () => {
    if (!activeRunId) return;
    try {
      await api.runAction(activeRunId, { action: "pause", expectedStateVersion: runStateVersion });
      // Acknowledgement only. The status event owns the transition
      // to paused and its version once the worker has checkpointed.
    } catch (err) {
      // ApiError surfaces too — a swallowed 409/422 reads as success.
      patchState(() => ({ error: toConversationError(err, "pause_run") }));
    }
  }, [activeRunId, runStateVersion, patchState]);

  const handleResumeRun = useCallback(async () => {
    if (!activeRunId) return;
    try {
      // Fresh version + reconnect the event stream: a resumed run that
      // never resubscribes produces no visible output.
      const current = await api.getRun(activeRunId);
      await api.runAction(activeRunId, { action: "resume", expectedStateVersion: current.run?.stateVersion ?? runStateVersion });
      patchState(() => ({ runState: "running", runStateVersion: current.run?.stateVersion ?? runStateVersion }));
      // Reconnect the event stream to the run's assistant message —
      // without this a resumed run produces no visible output.
      const messageId = getStreamingMessageId();
      if (messageId) subscribeToRun(activeRunId, messageId, current.run?.stateVersion);
    } catch (err) {
      patchState(() => ({ error: toConversationError(err, "resume_run") }));
    }
  }, [activeRunId, runStateVersion, patchState, subscribeToRun, getStreamingMessageId]);

  const handleSteerRun = useCallback(async (text: string) => {
    if (!activeRunId || !text.trim()) return;
    try {
      // Contract field is steerText (not `text`); the command ID header
      // deduplicates repeated submissions of the same steering text.
      await api.runAction(
        activeRunId,
        { action: "steer", steerText: text.trim(), expectedStateVersion: runStateVersion },
        { "x-noesis-command-id": `steer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` },
      );
    } catch (err) {
      patchState(() => ({ error: toConversationError(err, "steer_run") }));
    }
  }, [activeRunId, runStateVersion, patchState]);

  return {
    handleSubmit,
    handleStop,
    handlePauseRun,
    handleResumeRun,
    handleSteerRun,
    handleCancelChild,
    handleSaveAsDocument,
    handleEditResend,
    handleCompare,
    handleBranch,
    handleFork,
    handleRegenerate,
    handleContinue,
  };
}
