import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { api } from "../../api.js";

interface PendingTimer {
  timerId: number;
  value: string;
}

const draftTimers = new Map<string, PendingTimer>();
const draftQueues = new Map<string, Promise<void>>();

function cancelDraftTimer(branchId: string | null | undefined): void {
  if (!branchId) return;
  const prev = draftTimers.get(branchId);
  if (prev !== undefined) {
    window.clearTimeout(prev.timerId);
    draftTimers.delete(branchId);
  }
}

/**
 * Attachment state per branch is tracked SEPARATELY from text edits
 * (check 12): `undefined` = not yet loaded from the server (do not infer an
 * empty list from it), `[]` = loaded-empty, an array = loaded with IDs or
 * deliberately cleared. A text-only edit never writes an empty attachment
 * list over an unloaded one.
 */
const draftAttachmentIds = new Map<string, string[] | undefined>();
// §10: selected MCP chips persist branch-bound. undefined = unresolved.
const draftMcpSelections = new Map<string, unknown | undefined>();

function enqueueDraftSave(branchId: string, value: string): void {
  const attachmentIds = draftAttachmentIds.get(branchId);
  const mcpSelection = draftMcpSelections.get(branchId);
  const prev = draftQueues.get(branchId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() =>
      api
        .saveDraft(branchId, value, attachmentIds, mcpSelection === undefined ? undefined : (mcpSelection as never))
        .then(() => undefined, () => undefined),
    );
  draftQueues.set(branchId, next);
}

function flushPendingDraft(branchId: string | null | undefined): void {
  if (!branchId) return;
  const pending = draftTimers.get(branchId);
  if (pending !== undefined) {
    window.clearTimeout(pending.timerId);
    draftTimers.delete(branchId);
    enqueueDraftSave(branchId, pending.value);
  }
}

export interface UseBranchDraftOptions {
  projectId: string | null | undefined;
  chatId: string | null | undefined;
  branchId: string | null | undefined;
  isLazyFirstSendTransition?: (prevBranchId: string | null | undefined, nextBranchId: string | null | undefined) => boolean;
  /** Restores persisted attachment chips when a branch's draft hydrates. */
  onHydrateAttachments?: (attachmentIds: string[]) => void;
  /** §10: restores persisted MCP mention chips when a branch's draft hydrates. */
  onHydrateMcpSelection?: (selection: unknown) => void;
  /**
   * H: App sets this to true when it creates a NEW chat for this composer
   * (+ New chat / temp chat). A null→branch transition into that chat is a
   * composer-owned continuation — unsent text survives it. Opening an
   * EXISTING chat leaves the flag false and the transition clears the
   * fresh-screen draft, so text never leaks across conversations.
   */
  adoptNextBranchRef?: MutableRefObject<boolean>;
  /**
   * H: the submit-intent pending key. When the current transition's branch is
   * the one an in-flight (or just-settled-uncertain) submit bound, the draft
   * is adopted regardless of the structural guard — the retry must keep its
   * text.
   */
  pendingSubmitBranchRef?: MutableRefObject<string | null>;
}

/**
 * Single owner of versioned, scope-isolated draft text for the Composer.
 */
export function useBranchDraft({
  projectId,
  chatId,
  branchId,
  isLazyFirstSendTransition,
  onHydrateAttachments,
  onHydrateMcpSelection,
  adoptNextBranchRef,
  pendingSubmitBranchRef,
}: UseBranchDraftOptions) {
  const [text, setTextState] = useState("");
  const textStateRef = useRef("");
  textStateRef.current = text;
  const draftVersionRef = useRef<number>(0);
  const currentScopeRef = useRef<{
    projectId: string | null;
    chatId: string | null;
    branchId: string | null;
  }>({
    projectId: projectId ?? null,
    chatId: chatId ?? null,
    branchId: branchId ?? null,
  });

  useEffect(() => {
    const prev = currentScopeRef.current;
    const nextProject = projectId ?? null;
    const nextChat = chatId ?? null;
    const nextBranch = branchId ?? null;
    currentScopeRef.current = { projectId: nextProject, chatId: nextChat, branchId: nextBranch };

    const scopeChanged =
      prev.branchId !== nextBranch ||
      prev.chatId !== nextChat ||
      prev.projectId !== nextProject;

    if (!scopeChanged && !nextBranch) return;

    // H: a fresh composer's unsent text belongs to NO conversation. It may
    // only be adopted into a new branch when the lazy first-send transition
    // created that branch FROM this composer — never when the user
    // explicitly opens an existing chat.
    const isSameProjectBranchAdopt =
      prev.branchId === null &&
      nextBranch !== null &&
      prev.projectId === nextProject;

    const isLazyAdopt =
      (isSameProjectBranchAdopt &&
        (isLazyFirstSendTransition ? isLazyFirstSendTransition(prev.branchId, nextBranch) : false)) ||
      // H: the pending submit bound THIS branch (created for it during the
      // send). Even after an uncertain settle consumed the bind, the retry
      // keeps its draft.
      (prev.branchId === null &&
        nextBranch !== null &&
        pendingSubmitBranchRef?.current != null &&
        pendingSubmitBranchRef.current === nextBranch);

    if (prev.branchId && prev.branchId !== nextBranch) {
      flushPendingDraft(prev.branchId);
    }

    let cancelled = false;

    // H: a fresh composer's unsent text belongs to NO conversation. A
    // composer-owned NEW chat (+ New chat, temp chat, lazy first send)
    // continues this composer's unsent text; opening an EXISTING chat never
    // adopts it. The flag wins over the structural guard because the new-chat
    // flow arrives as TWO transitions (chatId, then branchId) and the typed
    // text must survive both.
    const composerOwned = adoptNextBranchRef?.current === true;
    if (nextBranch !== null && composerOwned && adoptNextBranchRef) {
      adoptNextBranchRef.current = false;
    }

    const shouldClearCurrent =
      scopeChanged && !isLazyAdopt && !composerOwned;
    // Version at transition start: any updateDraft after this (user typing)
    // invalidates the pending load, so the late listDrafts response can never
    // clobber or clear newer input.
    const transitionVersion = draftVersionRef.current;

    if (shouldClearCurrent) {
      draftVersionRef.current += 1;
      setTextState("");
    }

    if (!nextBranch) {
      return () => {
        cancelled = true;
      };
    }

    const loadVersion = draftVersionRef.current;
    api
      .listDrafts()
      .then((res) => {
        if (cancelled) return;
        if (currentScopeRef.current.branchId !== nextBranch) return;
        const mine = res.drafts.find((d) => d.branch_id === nextBranch);
        // Text obeys the version guard: typing during the load discards the
        // stale response so it can never clobber newer input (check 12).
        if (draftVersionRef.current === loadVersion) {
          if (mine?.text) {
            setTextState((curr) => (curr.length > 0 && isSameProjectBranchAdopt ? curr : mine.text));
          } else if (shouldClearCurrent && draftVersionRef.current === transitionVersion) {
            setTextState("");
          }
        }
        // Attachments hydrate whenever the response belongs to THIS branch
        // and the map is not yet resolved — a text edit during the held GET
        // must not drop the persisted chip (check 12: `saved chip preserved
        // true` also requires the chip on screen). Once resolved, composer
        // state wins and later stale responses never re-add chips.
        if (draftAttachmentIds.get(nextBranch) === undefined) {
          draftAttachmentIds.set(nextBranch, mine?.attachmentIds ?? []);
          if (mine?.attachmentIds?.length) {
            onHydrateAttachments?.(mine.attachmentIds);
          }
        }
        // §10: selection metadata hydrates with the same rules — only when
        // unresolved for THIS branch, and only a real row writes it.
        if (draftMcpSelections.get(nextBranch) === undefined) {
          draftMcpSelections.set(nextBranch, mine?.mcpSelection ?? null);
          if (mine?.mcpSelection) onHydrateMcpSelection?.(mine.mcpSelection);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [projectId, chatId, branchId, isLazyFirstSendTransition]);

  const setDraftAttachments = useCallback((attachmentIds: string[]) => {
    const targetBranch = currentScopeRef.current.branchId;
    if (!targetBranch) return;
    const previous = draftAttachmentIds.get(targetBranch);
    // NEVER infer a removal from an initial render (check 12): before the
    // draft GET resolves, the composer mounts with zero chips; writing []
    // here would wipe stored IDs. Only a hydrated (loaded) state or a real
    // user removal may replace it.
    if (previous === undefined && attachmentIds.length === 0) return;
    // Explicit composer state: ready chips, deliberate removal, or the
    // loaded-empty list. This is the ONLY writer of resolved attachment
    // state; text edits read it verbatim.
    draftAttachmentIds.set(targetBranch, attachmentIds);
    // H: attachment-only and remove-only edits must persist. Text edits have
    // a debounce timer that carries the snapshot; when only the chips
    // changed, schedule the save ourselves so a reload restores (or drops)
    // exactly what the composer shows — the probe saw `upload alone` leave
    // no row at all and a removal resurrect the chip after reload.
    // Unloaded (undefined) -> [] is a real transition: record it so a
    // text-only save carries an explicit empty list rather than nothing.
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(attachmentIds)) return;
    const latest = draftTimers.get(targetBranch);
    const text = latest ? latest.value : textStateRef.current;
    if (latest) {
      window.clearTimeout(latest.timerId);
      draftTimers.delete(targetBranch);
    }
    const versionAtEdit = ++draftVersionRef.current;
    cancelDraftTimer(targetBranch);
    const timerId = window.setTimeout(() => {
      const current = draftTimers.get(targetBranch);
      if (current && current.timerId === timerId) draftTimers.delete(targetBranch);
      if (currentScopeRef.current.branchId !== targetBranch) return;
      if (draftVersionRef.current !== versionAtEdit) return;
      enqueueDraftSave(targetBranch, text);
    }, 500);
    draftTimers.set(targetBranch, { timerId, value: text });
  }, []);

  const updateDraft = useCallback(
    (nextValue: string | ((prev: string) => string)) => {
      draftVersionRef.current += 1;
      const versionAtEdit = draftVersionRef.current;
      const targetBranch = currentScopeRef.current.branchId;

      setTextState((prev) => {
        const value = typeof nextValue === "function" ? nextValue(prev) : nextValue;
        if (targetBranch) {
          cancelDraftTimer(targetBranch);
          const timerId = window.setTimeout(() => {
            const current = draftTimers.get(targetBranch);
            if (current && current.timerId === timerId) {
              draftTimers.delete(targetBranch);
            }
            if (currentScopeRef.current.branchId !== targetBranch) return;
            if (draftVersionRef.current !== versionAtEdit) return;
            enqueueDraftSave(targetBranch, value);
          }, 500);
          draftTimers.set(targetBranch, { timerId, value });
        }
        return value;
      });
    },
    [],
  );

  const captureForSubmit = useCallback(() => {
    const version = draftVersionRef.current;
    const submittedBranch = currentScopeRef.current.branchId;
    cancelDraftTimer(submittedBranch);
    return { version, branchId: submittedBranch };
  }, []);

  const clearAfterSubmit = useCallback(
    (submitted: { version: number; branchId: string | null }, resolvedBranchId: string | null) => {
      const effectiveBranch = resolvedBranchId ?? submitted.branchId;
      const stillOnSubmittedBranch =
        currentScopeRef.current.branchId === effectiveBranch ||
        currentScopeRef.current.branchId === submitted.branchId;

      if (!stillOnSubmittedBranch) {
        if (effectiveBranch && !draftTimers.has(effectiveBranch)) {
          enqueueDraftSave(effectiveBranch, "");
        }
        return false;
      }

      if (draftVersionRef.current === submitted.version) {
        cancelDraftTimer(submitted.branchId);
        if (effectiveBranch && effectiveBranch !== submitted.branchId) {
          cancelDraftTimer(effectiveBranch);
        }
        draftVersionRef.current += 1;
        setTextState("");
        // P0 §2 (draft ownership): the accepted submit clears the stored
        // selection together with the text — the next draft starts from the
        // untouched Default, never a stale chip set. `null` clears the
        // persisted mcp_selection_json.
        if (effectiveBranch) {
          draftMcpSelections.set(effectiveBranch, null);
          enqueueDraftSave(effectiveBranch, "");
        }
        return true;
      }

      return false;
    },
    [],
  );

  // §10: the composer pushes its chip set here on every relevant change; the
  // value rides the same debounced/queued save as the text snapshot.
  const setDraftMcpSelection = useCallback((selection: unknown) => {
    const targetBranch = currentScopeRef.current.branchId;
    if (!targetBranch) return;
    draftMcpSelections.set(targetBranch, selection);
    const latest = draftTimers.get(targetBranch);
    const text = latest ? latest.value : textStateRef.current;
    if (latest) {
      window.clearTimeout(latest.timerId);
      draftTimers.delete(targetBranch);
    }
    enqueueDraftSave(targetBranch, text);
  }, []);

  return {
    text,
    updateDraft,
    setDraftAttachments,
    setDraftMcpSelection,
    captureForSubmit,
    clearAfterSubmit,
    getDraftVersion: () => draftVersionRef.current,
  };
}
