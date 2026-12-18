import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import type { Chat, Message } from "@noesis/contracts";
import { Composer, type ComposerSubmitPayload, type ComposerSubmitResult } from "./components/Composer.js";
import { MessageView } from "./components/MessageView.js";
import { useRunStream, type SubagentActivityItem } from "./hooks/useRunStream.js";
import { useModelPicker } from "./hooks/useModelPicker.js";
import { useChatFiles } from "./hooks/useChatFiles.js";
import { Sidebar } from "./components/Sidebar.js";
import { SetupScreen } from "./components/SetupScreen.js";
import { ConnectModelScreen } from "./components/ConnectModelScreen.js";
import { SettingsPanel } from "./components/SettingsPanel.js";

interface AppState {
  bootstrapped: boolean;
  chats: Chat[];
  activeChatId: string | null;
  activeBranchId: string | null;
  branchCount: number;
  messages: Message[];
  streamingMessageId: string | null;
  streamingText: string;
  activeRunId: string | null;
  runState: string;
  runStateVersion: number;
  subagentActivity: SubagentActivityItem[];
  error: string | null;
  showSettings: boolean;
  sidebarOpen: boolean;
  theme: "system" | "light" | "dark";
}

const THEME_KEY = "noesis-theme";

export default function App() {
  const [state, setState] = useState<AppState>({
    bootstrapped: false,
    chats: [],
    activeChatId: null,
    activeBranchId: null,
    branchCount: 1,
    messages: [],
    streamingMessageId: null,
    streamingText: "",
    activeRunId: null,
    runState: "idle",
    runStateVersion: 0,
    subagentActivity: [],
    error: null,
    showSettings: false,
    sidebarOpen: false,
    theme: (localStorage.getItem(THEME_KEY) as AppState["theme"]) ?? "system",
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectDismissed, setConnectDismissed] = useState(
    () => localStorage.getItem("noesis-connect-dismissed") === "1",
  );

  const {
    connectionsLoaded,
    hasConnection,
    models,
    selectedModelId,
    selectedModelRow,
    connectionNameById,
    selectModel,
    loadModelPicker,
  } = useModelPicker();

  const {
    pickerFiles,
    pickedSourceIds,
    loadPickerFiles,
    togglePickedSource,
    clearPickedSources,
    handleAttach,
  } = useChatFiles(state.activeChatId);

  // Theme application.
  useEffect(() => {
    const root = document.documentElement;
    if (state.theme === "system") {
      root.removeAttribute("data-theme");
    } else {
      root.setAttribute("data-theme", state.theme);
    }
    localStorage.setItem(THEME_KEY, state.theme);
  }, [state.theme]);

  const refreshChats = useCallback(async () => {
    try {
      const res = await api.listChats();
      setState((s) => ({ ...s, chats: res.chats }));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setConnected(false);
      }
    }
  }, []);

  const stream = useRunStream({
    patch: (updater) => setState((s) => ({ ...s, ...updater(s) })),
    setMessages: (fn) => setState((s) => ({ ...s, messages: fn(s.messages) })),
    getChatId: () => stateRef.current.activeChatId,
    getBranchId: () => stateRef.current.activeBranchId,
  });
  const { subscribeToRun } = stream;
  const streamCleanup = stream.cleanupRef;

  const loadChat = useCallback(
    async (chatId: string, branchId?: string) => {
      try {
        streamCleanup.current?.();
        streamCleanup.current = null;
        clearPickedSources();
        const res = await api.getChat(branchId ? `${chatId}?branchId=${encodeURIComponent(branchId)}` : chatId);
        setState((s) => ({
          ...s,
          activeChatId: chatId,
          activeBranchId: res.activeBranchId ?? res.branches[0]?.id ?? null,
          branchCount: res.branches.length,
          messages: res.messages,
          streamingMessageId: null,
          streamingText: "",
          activeRunId: null,
          runState: "idle",
          subagentActivity: [],
          error: null,
          sidebarOpen: false,
        }));
      } catch (err) {
        setState((s) => ({ ...s, error: String(err) }));
      }
    },
    [clearPickedSources, streamCleanup],
  );

  // Initial health check.
  useEffect(() => {
    api
      .health()
      .then((h) => {
        setState((s) => ({ ...s, bootstrapped: h.bootstrapped }));
        setConnected(h.bootstrapped);
        if (h.bootstrapped) {
          void refreshChats();
          void loadModelPicker();
        }
      })
      .catch(() => setConnected(false));
  }, [refreshChats, loadModelPicker]);

  // Flush streaming text into the message list when a run ends.
  useEffect(() => {
    if (state.runState === "idle" || state.runState === "running") return;
    if (!state.streamingMessageId) return;
    const msgId = state.streamingMessageId;
    const text = state.streamingText;
    const runState = state.runState;
    if (!text) {
      const chatId = state.activeChatId;
      const branchId = state.activeBranchId;
      if (chatId) void loadChat(chatId, branchId ?? undefined);
      return;
    }
    setState((s) => ({
      ...s,
      messages: s.messages.map((m) =>
        m.id === msgId
          ? { ...m, content: text, status: runState === "completed" ? "complete" : runState === "cancelled" ? "cancelled" : "partial" }
          : m,
      ),
      streamingMessageId: null,
      streamingText: "",
    }));
  }, [state.runState, state.streamingMessageId, state.streamingText, state.activeChatId, state.activeBranchId, loadChat]);

  useEffect(() => () => streamCleanup.current?.(), [streamCleanup]);

  const handleSubmit = useCallback(
    async (payload: ComposerSubmitPayload): Promise<ComposerSubmitResult> => {
      if (!state.activeChatId) return { outcome: "rejected", message: "No chat selected." };
      if (hasConnection && !selectedModelRow) {
        const message = "Choose a model in the header before sending.";
        setState((s) => ({ ...s, error: message }));
        return { outcome: "rejected", message };
      }
      if (!selectedModelRow) {
        const message = "Select a configured model before sending.";
        setState((s) => ({ ...s, error: message }));
        return { outcome: "rejected", message };
      }
      setState((s) => ({ ...s, error: null }));
      try {
        const head = state.messages.length > 0 ? state.messages[state.messages.length - 1]!.id : null;
        const res = await api.submitTurn(state.activeChatId, {
          text: payload.text,
          branchId: state.activeBranchId ?? undefined,
          expectedHeadMessageId: head,
          effort: payload.effort === "auto" ? undefined : payload.effort,
          detail: payload.detail,
          workScope: payload.workScope,
          attachmentIds: payload.attachmentIds,
          sourceScopeIds: pickedSourceIds,
          subagents: { enabled: payload.useSubagents, maxChildren: 2 },
          modelRefId: selectedModelRow.id,
          idempotencyKey: payload.idempotencyKey,
        });
        setState((s) => ({
          ...s,
          messages: [
            ...s.messages,
            {
              id: res.userMessageId,
              chatId: state.activeChatId!,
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
        subscribeToRun(res.runId, res.messageId, res.stateVersion ?? 0);
        void refreshChats();
        return { outcome: "accepted" };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const uncertain = !(err instanceof ApiError) || err.status >= 500 || /network|failed to fetch|aborted/i.test(message);
        setState((s) => ({ ...s, error: message }));
        return uncertain ? { outcome: "uncertain", message } : { outcome: "rejected", message };
      }
    },
    [
      state.activeChatId,
      state.activeBranchId,
      state.messages,
      hasConnection,
      selectedModelRow,
      pickedSourceIds,
      refreshChats,
      subscribeToRun,
    ],
  );

  const handleStop = useCallback(async () => {
    if (!state.activeRunId) return;
    try {
      await api.runAction(state.activeRunId, { action: "cancel", expectedStateVersion: state.runStateVersion });
      setState((s) => ({ ...s, runState: "cancelled", activeRunId: null }));
    } catch (err) {
      const chatId = state.activeChatId;
      const branchId = state.activeBranchId;
      setState((s) => ({ ...s, runState: "idle", activeRunId: null }));
      if (chatId) void loadChat(chatId, branchId ?? undefined);
      if (!(err instanceof ApiError)) setState((s) => ({ ...s, error: String(err) }));
    }
  }, [state.activeRunId, state.runStateVersion, state.activeChatId, state.activeBranchId, loadChat]);

  const handleCancelChild = useCallback(async (childRunId: string) => {
    try {
      const r = await api.getRun(childRunId);
      await api.runAction(childRunId, { action: "cancel", expectedStateVersion: r.run.stateVersion });
    } catch {
      // Child may already be terminal.
    }
  }, []);

  const handleNewChat = useCallback(
    async (temporary = false) => {
      try {
        const res = await api.createChat("New chat", temporary);
        await refreshChats();
        await loadChat(res.chat.id);
      } catch (err) {
        setState((s) => ({ ...s, error: String(err) }));
      }
    },
    [refreshChats, loadChat],
  );

  const handleDeleteChat = useCallback(async (chatId: string) => {
    try {
      await api.deleteChat(chatId);
      setState((s) => ({
        ...s,
        chats: s.chats.filter((c) => c.id !== chatId),
        activeChatId: s.activeChatId === chatId ? null : s.activeChatId,
        messages: s.activeChatId === chatId ? [] : s.messages,
      }));
    } catch (err) {
      setState((s) => ({ ...s, error: String(err) }));
    }
  }, []);

  if (connected === null) {
    return (
      <div className="empty-state">
        <p>Connecting…</p>
      </div>
    );
  }

  if (!state.bootstrapped) {
    return <SetupScreen onDone={() => window.location.reload()} />;
  }

  if (connected === false) {
    return <SetupScreen onDone={() => window.location.reload()} loginOnly />;
  }

  if (connectionsLoaded && !hasConnection && !connectDismissed) {
    return (
      <ConnectModelScreen
        onDone={() => {
          setConnectDismissed(false);
          void loadModelPicker();
          void refreshChats();
        }}
        onSkip={() => {
          setConnectDismissed(true);
          localStorage.setItem("noesis-connect-dismissed", "1");
        }}
      />
    );
  }

  const activeChat = state.chats.find((c) => c.id === state.activeChatId);

  return (
    <div className="app-shell">
      <Sidebar
        chats={state.chats}
        activeChatId={state.activeChatId}
        open={state.sidebarOpen}
        onSelect={loadChat}
        onNew={handleNewChat}
        onDelete={handleDeleteChat}
        onOpenSettings={() => setState((s) => ({ ...s, showSettings: true }))}
        onClose={() => setState((s) => ({ ...s, sidebarOpen: false }))}
      />
      <div className="main-area">
        <header className="topbar">
          <button
            className="icon-btn"
            aria-label="Toggle sidebar"
            onClick={() => setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }))}
          >
            ☰
          </button>
          <span className="brand" style={{ fontWeight: 650 }}>
            Noesis
          </span>
          {activeChat && <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{activeChat.title}</span>}
          <div style={{ flex: 1 }} />
          {hasConnection && (
            <select
              className="model-picker"
              aria-label="Model"
              value={selectedModelId}
              onChange={(e) => selectModel(e.target.value)}
            >
              {models.length === 0 && <option value="">No models configured</option>}
              {models.map((m) => {
                const connName = connectionNameById.get(m.connection_id) ?? m.connection_id;
                return (
                  <option key={m.id} value={m.id}>
                    {`${m.model_id} — ${connName}`}
                  </option>
                );
              })}
            </select>
          )}
          <span className={`status-dot ${state.error ? "err" : "ok"}`} aria-label={state.error ? "Error" : "Connected"} />
        </header>

        {state.error && (
          <div className="error-banner" role="alert">
            {state.error}
          </div>
        )}

        <main className="transcript" aria-label="Conversation">
          <div className="reading-column">
            {state.subagentActivity.length > 0 && (
              <details className="activity-panel" aria-label="Subagent activity">
                <summary>
                  Subagent activity ({state.subagentActivity.length}) ·{" "}
                  {state.subagentActivity.some((a) => a.status === "running") ? "running" : "settled"}
                </summary>
                <div className="activity-list">
                  {state.subagentActivity.map((item) => (
                    <div key={item.callId} className="activity-item">
                      <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between" }}>
                        <strong>{item.objective}</strong>
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          {item.modelId ?? "inherited"} · {item.status}
                          {item.durationMs != null ? ` · ${item.durationMs}ms` : ""}
                          {item.usage ? ` · ${item.usage.inputTokens}+${item.usage.outputTokens} tok` : ""}
                        </span>
                        {item.status === "running" && item.childRunId && (
                          <button
                            className="btn ghost"
                            onClick={() => void handleCancelChild(item.childRunId!)}
                            aria-label={`Cancel subagent ${item.callId}`}
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                      {item.excerpt && (
                        <pre style={{ fontSize: 12, whiteSpace: "pre-wrap", marginTop: 4 }}>{item.excerpt}</pre>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )}

            {state.messages.length === 0 && !state.streamingMessageId ? (
              <EmptyState
                onExample={(t) =>
                  void handleSubmit({
                    text: t,
                    effort: "auto",
                    detail: "adaptive",
                    workScope: "chat",
                    attachmentIds: [],
                    useSubagents: false,
                    idempotencyKey: `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
                  })
                }
              />
            ) : (
              state.messages.map((message) => (
                <MessageView
                  key={message.id}
                  message={message}
                  isStreaming={message.id === state.streamingMessageId}
                  streamingText={state.streamingText}
                  onBranch={async (msgId) => {
                    if (!state.activeChatId) return;
                    try {
                      const r = await api.branchFrom(state.activeChatId, msgId, `branch_${Date.now()}`, "branch");
                      await loadChat(state.activeChatId, r.branchId);
                    } catch (err) {
                      setState((s) => ({ ...s, error: String(err) }));
                    }
                  }}
                  onFork={async (msgId) => {
                    if (!state.activeChatId) return;
                    try {
                      const r = await api.branchFrom(state.activeChatId, msgId, `fork_${Date.now()}`, "fork");
                      await refreshChats();
                      await loadChat(r.chatId, r.branchId);
                    } catch (err) {
                      setState((s) => ({ ...s, error: String(err) }));
                    }
                  }}
                  onRegenerate={async (assistantId) => {
                    if (!state.activeChatId) return;
                    const idx = state.messages.findIndex((m) => m.id === assistantId);
                    const userMsg = state.messages.slice(0, idx).reverse().find((m) => m.role === "user");
                    if (!userMsg) return;
                    try {
                      const r = await api.regenerate(state.activeChatId, userMsg.id, `regen_${Date.now()}`);
                      await loadChat(state.activeChatId, r.branchId);
                      subscribeToRun(r.runId, r.messageId);
                    } catch (err) {
                      setState((s) => ({ ...s, error: String(err) }));
                    }
                  }}
                  onContinue={async (assistantId) => {
                    if (!state.activeChatId) return;
                    try {
                      const r = await api.continueMessage(state.activeChatId, assistantId, `cont_${Date.now()}`);
                      subscribeToRun(r.runId, r.messageId);
                    } catch (err) {
                      setState((s) => ({ ...s, error: String(err) }));
                    }
                  }}
                />
              ))
            )}
          </div>
        </main>

        <div className="composer-bar">
          <div className="composer-inner">
            <Composer
              onSubmit={handleSubmit}
              subagentsAvailable
              onStop={handleStop}
              isStreaming={state.runState === "running" && state.streamingMessageId != null}
              disabled={!state.activeChatId}
              chatId={state.activeChatId}
              branchId={state.activeBranchId}
              onAttach={handleAttach}
              pickerFiles={pickerFiles}
              pickedSourceIds={pickedSourceIds}
              onTogglePickedSource={togglePickedSource}
              onOpenPicker={() => void loadPickerFiles()}
            />
          </div>
        </div>
      </div>

      {state.showSettings && (
        <SettingsPanel
          onClose={() => {
            setState((s) => ({ ...s, showSettings: false }));
            void loadModelPicker();
          }}
        />
      )}
    </div>
  );
}

function EmptyState({ onExample }: { onExample: (text: string) => void }) {
  const examples = [
    "What are you working on?",
    "Explain this error message",
    "Compare two approaches to caching",
    "Draft an implementation brief",
  ];
  return (
    <div className="empty-state">
      <h1>What are you working on?</h1>
      <div className="examples">
        {examples.slice(1).map((ex) => (
          <button key={ex} className="example-chip" onClick={() => onExample(ex)}>
            {ex}
          </button>
        ))}
      </div>
    </div>
  );
}
