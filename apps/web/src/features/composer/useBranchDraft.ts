import { useCallback, useEffect, useRef, useState } from "react";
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

/** Latest ready attachment IDs per branch, persisted with every draft save (H). */
const draftAttachmentIds = new Map<string, string[]>();

function enqueueDraftSave(branchId: string, value: string): void {
  const attachmentIds = draftAttachmentIds.get(branchId) ?? [];
  const prev = draftQueues.get(branchId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => api.saveDraft(branchId, value, attachmentIds).then(() => undefined, () => undefined));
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
}: UseBranchDraftOptions) {
  const [text, setTextState] = useState("");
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
      isSameProjectBranchAdopt &&
      (isLazyFirstSendTransition ? isLazyFirstSendTransition(prev.branchId, nextBranch) : false);

    if (prev.branchId && prev.branchId !== nextBranch) {
      flushPendingDraft(prev.branchId);
    }

    let cancelled = false;

    const shouldClearCurrent =
      scopeChanged && !isLazyAdopt;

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
        if (draftVersionRef.current !== loadVersion) return;
        const mine = res.drafts.find((d) => d.branch_id === nextBranch);
        if (mine?.text) {
          setTextState((curr) => (curr.length > 0 && isSameProjectBranchAdopt ? curr : mine.text));
        } else if (shouldClearCurrent) {
          setTextState("");
        }
        // H: restore persisted chips without re-uploading.
        if (mine?.attachmentIds?.length) {
          draftAttachmentIds.set(nextBranch, mine.attachmentIds);
          onHydrateAttachments?.(mine.attachmentIds);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [projectId, chatId, branchId, isLazyFirstSendTransition]);

  const setDraftAttachments = useCallback((attachmentIds: string[]) => {
    const targetBranch = currentScopeRef.current.branchId;
    if (targetBranch) draftAttachmentIds.set(targetBranch, attachmentIds);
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
        if (effectiveBranch) enqueueDraftSave(effectiveBranch, "");
        return true;
      }

      return false;
    },
    [],
  );

  return {
    text,
    updateDraft,
    setDraftAttachments,
    captureForSubmit,
    clearAfterSubmit,
    getDraftVersion: () => draftVersionRef.current,
  };
}
