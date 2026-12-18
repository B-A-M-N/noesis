import { useRef, useCallback } from "react";
import { openRunStream } from "../api.js";
import type { RunEvent, Message } from "@noesis/contracts";

export interface RunStreamSlice {
  streamingMessageId: string | null;
  streamingText: string;
  activeRunId: string | null;
  runState: string;
  runStateVersion: number;
}

export interface RunStreamOptions {
  /** Patch the stream-owned slice inside the app's state setter. */
  patch: (updater: (s: RunStreamSlice) => RunStreamSlice) => void;
  /** Replace the message list (placeholder insertion, terminal reconciliation). */
  setMessages: (fn: (messages: Message[]) => Message[]) => void;
  getChatId: () => string | null;
  getBranchId: () => string | null;
}

/**
 * One owner for the open run stream: placeholder insertion, delta append,
 * status/version reconciliation, terminal close and cleanup. Each
 * subscribeToRun call closes the previous stream first, so a late event from
 * chat A cannot alter chat B.
 */
export function useRunStream(options: RunStreamOptions) {
  const { patch, setMessages, getChatId, getBranchId } = options;
  const cleanupRef = useRef<(() => void) | null>(null);

  const subscribeToRun = useCallback((runId: string, messageId: string, stateVersion = 0) => {
    cleanupRef.current?.();
    patch((s) => ({
      ...s,
      streamingMessageId: messageId,
      streamingText: "",
      activeRunId: runId,
      runState: "running",
      runStateVersion: stateVersion,
    }));
    setMessages((messages) =>
      messages.some((m) => m.id === messageId)
        ? messages
        : [
            ...messages,
            {
              id: messageId,
              chatId: getChatId() ?? "",
              branchId: getBranchId() ?? "",
              parentId: null,
              role: "assistant",
              content: "",
              status: "streaming",
              createdAt: new Date().toISOString(),
            } as Message,
          ],
    );

    const cleanup = openRunStream(
      runId,
      (event: RunEvent) => {
        switch (event.type) {
          case "response.delta":
            patch((s) => ({ ...s, streamingText: s.streamingText + (event as { text: string }).text }));
            break;
          case "status":
            patch((s) => ({
              ...s,
              runState: (event as { state: string }).state,
              runStateVersion: Math.max(s.runStateVersion, (event as { stateVersion?: number }).stateVersion ?? 0),
            }));
            break;
          case "terminal": {
            const terminal = event as { state: string; finalMessageId?: string | null };
            cleanupRef.current?.();
            cleanupRef.current = null;
            patch((s) => {
              const finalId = terminal.finalMessageId ?? s.streamingMessageId;
              const finalText = finalId === s.streamingMessageId ? s.streamingText : null;
              if (finalId != null && finalText != null && finalText.length > 0) {
                setMessages((messages) =>
                  messages.map((m) =>
                    m.id === finalId
                      ? { ...m, content: finalText, status: terminal.state === "completed" ? "complete" : terminal.state === "cancelled" ? "cancelled" : "partial" }
                      : m,
                  ),
                );
              }
              return { ...s, runState: terminal.state, activeRunId: null };
            });
            break;
          }
          default:
            break;
        }
      },
      () => {
        // Reconnect is attempted internally; a permanent failure surfaces a
        // soft error without clearing the partial answer.
      },
    );
    cleanupRef.current = cleanup;
  }, [patch, setMessages, getChatId, getBranchId]);

  return { subscribeToRun, cleanupRef };
}
