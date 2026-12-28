import { useRef, useCallback } from "react";
import { api, openRunStream } from "../api.js";
import type { RunEvent, Message } from "@noesis/contracts";

export interface SubagentActivityItem {
  callId: string;
  childRunId?: string;
  objective: string;
  modelId?: string | null;
  status: "running" | "completed" | "declined" | "interrupted" | "timed_out" | "truncated" | "failed" | "cancelled";
  startedAt: number;
  durationMs?: number;
  excerpt?: string | null;
  usage?: { inputTokens: number; outputTokens: number } | null;
}

/** §11 MCP execution activity — from REAL tool.started/tool.finished events. */
export interface ToolActivityItem {
  callId: string;
  alias: string;
  serverId: string | null;
  status: "running" | "ok" | "failed";
  startedAt: number;
  durationMs?: number;
  error?: string | null;
}

export interface RunStreamSlice {
  streamingMessageId: string | null;
  streamingText: string;
  activeRunId: string | null;
  runState: string;
  runStateVersion: number;
  subagentActivity: SubagentActivityItem[];
  toolActivity: ToolActivityItem[];
  /** Stage currently executing (stage.started → stage.completed). */
  stageInProgress: string | null;
  /** Last stage that ended unsuccessfully; cleared on the next stage start. */
  lastStageFailed: string | null;
  /** C3: the SSE transport itself failed after retry exhaustion — distinct
   * from the RUN's state (which the server owns). The displayed partial
   * answer stays; the user gets an explicit reconnect affordance. */
  streamDisconnected: boolean;
}

export interface RunStreamOptions {
  /** Patch the stream-owned slice inside the app's state setter. */
  patch: (updater: (s: RunStreamSlice) => RunStreamSlice) => void;
  /** Replace the message list (placeholder insertion, terminal reconciliation). */
  setMessages: (fn: (messages: Message[]) => Message[]) => void;
  getChatId: () => string | null;
  getBranchId: () => string | null;
  /** Optional durable reconciliation when terminal state wins before deltas arrive. */
  onTerminalReconcile?: (chatId: string, branchId: string | null) => void;
}

/**
 * One owner for the open run stream: placeholder insertion, delta append,
 * subagent activity tracking, status/version reconciliation, terminal close
 * and cleanup. Each subscribeToRun call closes the previous stream first and
 * pins the subscribed chatId, branchId, and runId so late events from an
 * obsolete view can never alter the active conversation.
 */
export function useRunStream(options: RunStreamOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const cleanupRef = useRef<(() => void) | null>(null);
  const activeSubRef = useRef<{ runId: string; chatId: string | null; branchId: string | null } | null>(null);

  const subscribeToRun = useCallback(
    (
      runId: string,
      messageId: string,
      stateVersion = 0,
      target?: { chatId?: string | null; branchId?: string | null },
    ) => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      const subscribedChatId = target?.chatId !== undefined ? target.chatId : optionsRef.current.getChatId();
      const subscribedBranchId = target?.branchId !== undefined ? target.branchId : optionsRef.current.getBranchId();
      activeSubRef.current = { runId, chatId: subscribedChatId, branchId: subscribedBranchId };

      optionsRef.current.patch((s) => ({
        ...s,
        streamingMessageId: messageId,
        streamingText: "",
        activeRunId: runId,
        lastRunId: runId,
        runState: "running",
        runStateVersion: stateVersion,
        subagentActivity: [],
        toolActivity: [],
        stageInProgress: null,
        lastStageFailed: null,
        streamDisconnected: false,
      }));
      optionsRef.current.setMessages((messages) =>
        messages.some((m) => m.id === messageId)
          ? messages
          : [
              ...messages,
              {
                id: messageId,
                chatId: subscribedChatId ?? "",
                branchId: subscribedBranchId ?? "",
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
          // Reject late events if the user navigated to a different chat/branch or run.
          const currentSub = activeSubRef.current;
          if (!currentSub || currentSub.runId !== runId) return;
          if (subscribedChatId && optionsRef.current.getChatId() !== subscribedChatId) return;
          if (subscribedBranchId && optionsRef.current.getBranchId() !== subscribedBranchId) return;
          const { patch, onTerminalReconcile } = optionsRef.current;

          switch (event.type) {
            case "response.delta":
              // response.delta is the public displayable-answer channel only.
              // Internal stage streaming (investigation synthesis) rides
              // stage.delta — the server no longer emits structured JSON here
              // (reviewer §2.2 contract separation), so no pseudo-ID filter.
              patch((s) => ({ ...s, streamingText: s.streamingText + (event as { text: string }).text }));
              break;
            case "status":
              patch((s) => ({
                ...s,
                runState: (event as { state: string }).state,
                runStateVersion: Math.max(s.runStateVersion, (event as { stateVersion?: number }).stateVersion ?? 0),
              }));
              break;
            case "stage.started": {
              // Contract-registered stage lifecycle (reviewer §2.1/§8): the
              // active answer shows real progress instead of a generic
              // "streaming…" for the whole run. Full activity timeline is a
              // later deliverable; the state field is the honest minimum.
              const ev = event as { stage: string };
              patch((s) => ({ ...s, stageInProgress: ev.stage }));
              break;
            }
            case "stage.completed": {
              const ev = event as { stage: string; ok: boolean };
              patch((s) => ({ ...s, stageInProgress: null, lastStageFailed: !ev.ok ? ev.stage : null }));
              break;
            }
            // stage.delta is internal work-in-progress (may be raw structured
            // JSON); it is intentionally NOT rendered as answer text. The
            // reconciled answer arrives via terminal reconciliation.
            case "stage.delta":
              break;
            case "tool.started": {
              const ev = event as { callId: string; tool: string; serverId?: string | null };
              patch((s) => {
                if (s.toolActivity.some((t) => t.callId === ev.callId)) return s;
                return {
                  ...s,
                  toolActivity: [
                    ...s.toolActivity,
                    { callId: ev.callId, alias: ev.tool, serverId: ev.serverId ?? null, status: "running", startedAt: Date.now() },
                  ],
                };
              });
              break;
            }
            case "tool.finished": {
              const ev = event as { callId: string; ok: boolean; durationMs: number; error?: string | null };
              patch((s) => {
                const idx = s.toolActivity.findIndex((t) => t.callId === ev.callId);
                if (idx === -1) {
                  // Reload/reconnect mid-run: reconstruct from the finished event alone.
                  return {
                    ...s,
                    toolActivity: [
                      ...s.toolActivity,
                      {
                        callId: ev.callId,
                        alias: ev.callId,
                        serverId: null,
                        status: ev.ok ? "ok" : "failed",
                        startedAt: Date.now() - ev.durationMs,
                        durationMs: ev.durationMs,
                        error: ev.error ?? null,
                      },
                    ],
                  };
                }
                const next = [...s.toolActivity];
                next[idx] = { ...next[idx]!, status: ev.ok ? "ok" : "failed", durationMs: ev.durationMs, error: ev.error ?? null };
                return { ...s, toolActivity: next };
              });
              break;
            }
            case "subagent.started": {
              const ev = event as { callId: string; objective: string; modelId?: string | null };
              patch((s) => {
                if (s.subagentActivity.some((a) => a.callId === ev.callId)) return s;
                return {
                  ...s,
                  subagentActivity: [
                    ...s.subagentActivity,
                    {
                      callId: ev.callId,
                      objective: ev.objective,
                      modelId: ev.modelId ?? null,
                      status: "running",
                      startedAt: Date.now(),
                    },
                  ],
                };
              });
              break;
            }
            case "subagent.child_run": {
              const ev = event as { callId?: string; childRunId: string; modelId?: string | null; objective?: string };
              patch((s) => {
                const idx = s.subagentActivity.findIndex(
                  (a) => (ev.callId && a.callId === ev.callId) || (!a.childRunId && a.status === "running"),
                );
                if (idx === -1) {
                  return {
                    ...s,
                    subagentActivity: [
                      ...s.subagentActivity,
                      {
                        callId: ev.callId ?? ev.childRunId,
                        childRunId: ev.childRunId,
                        objective: ev.objective ?? "Subagent task",
                        modelId: ev.modelId ?? null,
                        status: "running",
                        startedAt: Date.now(),
                      },
                    ],
                  };
                }
                const next = [...s.subagentActivity];
                next[idx] = { ...next[idx]!, childRunId: ev.childRunId, modelId: ev.modelId ?? next[idx]!.modelId };
                return { ...s, subagentActivity: next };
              });
              break;
            }
            case "subagent.result": {
              const ev = event as {
                callId?: string;
                childRunId: string;
                ok: boolean;
                outcome?: SubagentActivityItem["status"];
                excerpt?: string | null;
                usage?: { inputTokens: number; outputTokens: number } | null;
              };
              patch((s) => ({
                ...s,
                subagentActivity: s.subagentActivity.map((a) =>
                  a.childRunId === ev.childRunId || (ev.callId && a.callId === ev.callId)
                    ? {
                        ...a,
                        childRunId: ev.childRunId,
                        status: ev.outcome ?? (ev.ok ? "completed" : "failed"),
                        excerpt: ev.excerpt ?? a.excerpt,
                        usage: ev.usage ?? a.usage,
                      }
                    : a,
                ),
              }));
              break;
            }
            case "subagent.finished": {
              const ev = event as {
                callId: string;
                childRunId?: string;
                durationMs: number;
                ok: boolean;
                outcome?: SubagentActivityItem["status"];
              };
              patch((s) => ({
                ...s,
                subagentActivity: s.subagentActivity.map((a) =>
                  a.callId === ev.callId || (ev.childRunId && a.childRunId === ev.childRunId)
                    ? {
                        ...a,
                        status: ev.outcome ?? (ev.ok ? "completed" : "failed"),
                        durationMs: ev.durationMs,
                      }
                    : a,
                ),
              }));
              break;
            }
            case "terminal": {
              const terminal = event as { state: string; finalMessageId?: string | null };
              cleanupRef.current?.();
              cleanupRef.current = null;
              if (activeSubRef.current?.runId === runId) activeSubRef.current = null;
              patch((s) => ({
                ...s,
                runState: terminal.state,
                activeRunId: null,
                // Keep the finished run inspectable: the Context panel's
                // behavioral-policy card reads the LAST run of the branch,
                // not only the currently-active one (audit Edit 3).
                lastRunId: runId,
                streamingMessageId: null,
              }));
              if (subscribedChatId && onTerminalReconcile) {
                onTerminalReconcile(subscribedChatId, subscribedBranchId);
              }
              break;
            }
            default:
              break;
          }
        },
        // C3 (review §C3): retry exhaustion is a TRANSPORT failure, not a
        // run failure. Keep the displayed partial answer, surface an explicit
        // disconnected state, then reconcile ONCE against the authoritative
        // run record: a run that finished while the stream was down is not
        // lost — it just stopped being streamed. Never submit a second turn
        // to reconnect; never fabricate a terminal event.
        () => {
          const currentSub = activeSubRef.current;
          if (!currentSub || currentSub.runId !== runId) return; // stale stream
          if (subscribedChatId && optionsRef.current.getChatId() !== subscribedChatId) return;
          optionsRef.current.patch((s) => ({ ...s, streamDisconnected: true }));
          const { onTerminalReconcile } = optionsRef.current;
          void api
            .getRun(runId)
            .then((res) => {
              if (activeSubRef.current?.runId !== runId) return;
              const state = String((res as unknown as { run?: { state?: string } }).run?.state ?? "");
              if (["completed", "failed", "cancelled", "partial"].includes(state)) {
                cleanupRef.current?.();
                cleanupRef.current = null;
                if (activeSubRef.current?.runId === runId) activeSubRef.current = null;
                optionsRef.current.patch((s) => ({
                  ...s,
                  runState: state,
                  activeRunId: null,
                  lastRunId: runId,
                  streamingMessageId: null,
                  streamDisconnected: false,
                }));
                if (subscribedChatId && onTerminalReconcile) onTerminalReconcile(subscribedChatId, subscribedBranchId);
              }
              // Still running: the disconnected banner stays; the user can
              // reconnect explicitly (reload or the run-detail path).
            })
            .catch(() => {
              // Authoritative status unreachable (e.g. offline): keep the
              // partial answer and the disconnected state; nothing invented.
            });
        },
      );
      cleanupRef.current = cleanup;
    },
    [],
  );

  return { subscribeToRun, cleanupRef };
}
