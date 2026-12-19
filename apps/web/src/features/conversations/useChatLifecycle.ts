import { useCallback } from "react";

export interface UrlLocation {
  project: string | null;
  chat: string | null;
  branch: string | null;
}

/**
 * Owns browser URL ↔ view-state synchronization. Single owner of the
 * `?project=&chat=&branch=` encoding so navigation, popstate, and sidebar
 * actions all produce identical URLs. `push=false` replaces the current
 * history entry (history traversal, delete cleanup) instead of stacking.
 */
export function useUrlSync() {
  const syncUrl = useCallback(
    (chatId: string | null, branchId: string | null, projectId: string | null, push = true): void => {
    try {
      const url = new URL(window.location.href);
      if (chatId) url.searchParams.set("chat", chatId);
      else url.searchParams.delete("chat");
      if (branchId) url.searchParams.set("branch", branchId);
      else url.searchParams.delete("branch");
      if (projectId) url.searchParams.set("project", projectId);
      else url.searchParams.delete("project");
      if (url.toString() !== window.location.href) {
        if (push) window.history.pushState({}, "", url.toString());
        else window.history.replaceState({}, "", url.toString());
      }
    } catch {
      // ignore in restricted environments
    }
  },
  [],
);

  const readUrl = useCallback((): UrlLocation => {
    const params = new URLSearchParams(window.location.search);
    return {
      project: params.get("project"),
      chat: params.get("chat"),
      branch: params.get("branch"),
    };
  }, []);

  return { syncUrl, readUrl };
}
