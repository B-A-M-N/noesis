import { useCallback, useEffect, useState } from "react";
import { api } from "../../api.js";
import type { PendingSelectionItem } from "../conversations/useTurnActions.js";

export interface ImageWorkspaceState {
  mode: "inspect" | "create";
  assetId: string | null;
}

export interface SavedImage {
  id: string;
  title: string;
  head_revision_id: string | null;
}

/**
 * Owns the image journey state that previously lived in App.tsx: the open
 * workspace dialog, saved-image history, and per-draft-scope pending image
 * selections keyed by `(projectId, chatId, branchId)`.
 */
export function useImageWorkspace(params: {
  activeProjectId: string | null;
  activeChatId: string | null;
  activeBranchId: string | null;
  connected: boolean | null;
}) {
  const { activeProjectId, activeChatId, activeBranchId, connected } = params;
  const [imageWorkspace, setImageWorkspace] = useState<ImageWorkspaceState | null>(null);
  const [savedImages, setSavedImages] = useState<SavedImage[]>([]);
  const [selectionsByScope, setSelectionsByScope] = useState<Record<string, PendingSelectionItem[]>>({});

  const draftScopeKey = `${activeProjectId ?? ""}|${activeChatId ?? ""}|${activeBranchId ?? ""}`;
  const pendingImageSelections = selectionsByScope[draftScopeKey] ?? [];

  const setPendingImageSelections = useCallback(
    (updater: PendingSelectionItem[] | ((prev: PendingSelectionItem[]) => PendingSelectionItem[])) => {
      setSelectionsByScope((map) => {
        const cur = map[draftScopeKey] ?? [];
        const next = typeof updater === "function" ? updater(cur) : updater;
        return { ...map, [draftScopeKey]: next };
      });
    },
    [draftScopeKey],
  );

  const clearPendingImageSelections = useCallback(() => {
    setPendingImageSelections([]);
  }, [setPendingImageSelections]);

  const computeEffectiveAttachmentIds = useCallback(
    (rawAttachmentIds: string[]) => {
      const suppressed = new Set(
        pendingImageSelections
          .filter((s) => s.delivery === "crop" && s.parentAttachmentId)
          .map((s) => s.parentAttachmentId!),
      );
      return suppressed.size > 0 ? rawAttachmentIds.filter((id) => !suppressed.has(id)) : rawAttachmentIds;
    },
    [pendingImageSelections],
  );

  const refreshSavedImages = useCallback(async () => {
    try {
      const res = await api.listImages();
      setSavedImages(
        (res.images ?? []).map((img) => ({
          id: String(img["id"]),
          title: String(img["title"] ?? "Image"),
          head_revision_id: (img["head_revision_id"] as string | null) ?? null,
        })),
      );
    } catch {
      // ignore if unauthenticated
    }
  }, []);

  useEffect(() => {
    if (connected) void refreshSavedImages();
  }, [connected, refreshSavedImages]);

  const openImage = useCallback((assetId: string) => {
    setImageWorkspace({ mode: "inspect", assetId });
  }, []);

  const openCreateImage = useCallback(() => {
    setImageWorkspace({ mode: "create", assetId: null });
  }, []);

  const closeImageWorkspace = useCallback(() => {
    setImageWorkspace(null);
  }, []);

  /**
   * Adopt selections produced inside the workspace into the correct draft
   * scope: the originating asset chat when adopting into a new conversation,
   * otherwise the current draft scope.
   */
  const adoptSelections = useCallback(
    (
      selections: PendingSelectionItem[],
      target: { assetChatId: string | null; assetBranchId: string | null },
    ) => {
      if (target.assetChatId && !activeChatId) {
        const adoptedScope = `${activeProjectId ?? ""}|${target.assetChatId}|${target.assetBranchId ?? ""}`;
        setSelectionsByScope((map) => ({ ...map, [adoptedScope]: selections }));
      } else {
        setPendingImageSelections(selections);
      }
    },
    [activeChatId, activeProjectId, setPendingImageSelections],
  );

  return {
    imageWorkspace,
    openImage,
    openCreateImage,
    closeImageWorkspace,
    savedImages,
    refreshSavedImages,
    pendingImageSelections,
    setPendingImageSelections,
    clearPendingImageSelections,
    computeEffectiveAttachmentIds,
    adoptSelections,
  };
}
