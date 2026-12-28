/** URL navigation hook (G-5): popstate handling for deep-link history
 * traversal. Extracted verbatim from App.tsx; identical listener lifecycle
 * and navigation-token discipline. */
import { useEffect } from "react";

export interface UseUrlNavigationOptions {
  readUrl: () => { project: string | null; chat: string | null; branch: string | null };
  nav: { begin: () => number };
  loadChat: (chatId: string, branchId: string | undefined, push: boolean, token: number) => void | Promise<void>;
  streamCleanup: { current: (() => void) | null };
  setActiveProjectId: (projectId: string | null) => void;
  clearActiveChat: () => void;
}

export function useUrlNavigation(opts: UseUrlNavigationOptions): void {
  const { readUrl, nav, loadChat, streamCleanup } = opts;
  useEffect(() => {
    const onPop = () => {
      const { project, chat, branch } = readUrl();
      // History traversal restores a prior entry: begin a foreground navigation
      // (invalidating every outstanding token) but never push another history
      // entry. The URL is the source of truth here.
      const token = nav.begin();
      opts.setActiveProjectId(project);
      if (chat) void loadChat(chat, branch ?? undefined, false, token);
      else {
        streamCleanup.current?.();
        streamCleanup.current = null;
        opts.clearActiveChat();
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // Same dependency contract as the original inline effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadChat, nav, streamCleanup, readUrl]);
}
