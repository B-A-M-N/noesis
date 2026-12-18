import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, openRunStream } from "./api.js";
import type { Chat, Message, RunEvent } from "@noesis/contracts";
import { Markdown } from "./components/Markdown.js";
import { Composer } from "./components/Composer.js";
import { Sidebar } from "./components/Sidebar.js";
import { SetupScreen } from "./components/SetupScreen.js";
import { SettingsPanel } from "./components/SettingsPanel.js";

interface AppState {
  bootstrapped: boolean;
  chats: Chat[];
  activeChatId: string | null;
  messages: Message[];
  streamingMessageId: string | null;
  streamingText: string;
  activeRunId: string | null;
  runState: string;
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
    messages: [],
    streamingMessageId: null,
    streamingText: "",
    activeRunId: null,
    runState: "idle",
    error: null,
    showSettings: false,
    sidebarOpen: false,
    theme: (localStorage.getItem(THEME_KEY) as AppState["theme"]) ?? "system",
  });

  const [connected, setConnected] = useState<boolean | null>(null);
  const streamCleanup = useRef<(() => void) | null>(null);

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

  const loadChat = useCallback(async (chatId: string) => {
    try {
      const res = await api.getChat(chatId);
      setState((s) => ({
        ...s,
        activeChatId: chatId,
        messages: res.messages,
        streamingMessageId: null,
        streamingText: "",
        activeRunId: null,
        runState: "idle",
        error: null,
        sidebarOpen: false,
      }));
    } catch (err) {
      setState((s) => ({ ...s, error: String(err) }));
    }
  }, []);

  // Initial health check.
  useEffect(() => {
    api.health()
      .then((h) => {
        setState((s) => ({ ...s, bootstrapped: h.bootstrapped }));
        setConnected(h.bootstrapped);
        if (h.bootstrapped) void refreshChats();
      })
      .catch(() => setConnected(false));
  }, [refreshChats]);

  const subscribeToRun = useCallback((runId: string, messageId: string) => {
    streamCleanup.current?.();
    setState((s) => ({ ...s, activeRunId: runId, streamingMessageId: messageId, streamingText: "", runState: "running" }));

    const cleanup = openRunStream(
      runId,
      (event: RunEvent) => {
        setState((s) => {
          switch (event.type) {
            case "response.delta":
              return { ...s, streamingText: s.streamingText + (event as { text: string }).text };
            case "status":
              return { ...s, runState: (event as { state: string }).state };
            case "terminal": {
              const terminal = event as { state: string };
              return { ...s, runState: terminal.state, activeRunId: null };
            }
            default:
              return s;
          }
        });
      },
      () => {
        // Reconnect handled internally; surface a soft error.
      },
    );
    streamCleanup.current = cleanup;
  }, []);

  // Flush streaming text into the message list when a run ends.
  useEffect(() => {
    if (state.runState === "idle" || state.runState === "running") return;
    if (!state.streamingMessageId || !state.streamingText) return;
    const msgId = state.streamingMessageId;
    const text = state.streamingText;
    const runState = state.runState;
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
  }, [state.runState, state.streamingMessageId, state.streamingText]);

  useEffect(() => () => streamCleanup.current?.(), []);

  const handleSubmit = useCallback(
    async (text: string, effort: string, detail: string, workScope: string) => {
      if (!state.activeChatId) return;
      setState((s) => ({ ...s, error: null }));
      try {
        const res = await api.submitTurn(state.activeChatId, {
          text,
          effort: effort === "auto" ? undefined : effort,
          detail,
          workScope,
          idempotencyKey: `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        });
        setState((s) => ({
          ...s,
          messages: [
            ...s.messages,
            {
              id: `tmp_user_${Date.now()}`,
              chatId: state.activeChatId!,
              branchId: "",
              parentId: null,
              role: "user",
              content: text,
              status: "complete",
              createdAt: new Date().toISOString(),
            } as Message,
          ],
        }));
        subscribeToRun(res.runId, res.messageId);
        void refreshChats();
      } catch (err) {
        setState((s) => ({ ...s, error: err instanceof Error ? err.message : String(err) }));
      }
    },
    [state.activeChatId, refreshChats, subscribeToRun],
  );

  const handleStop = useCallback(async () => {
    if (!state.activeRunId) return;
    try {
      await api.runAction(state.activeRunId, { action: "cancel", expectedStateVersion: 0 });
      setState((s) => ({ ...s, runState: "cancelled", activeRunId: null }));
    } catch (err) {
      setState((s) => ({ ...s, error: String(err) }));
    }
  }, [state.activeRunId]);

  const handleNewChat = useCallback(async () => {
    try {
      const res = await api.createChat("New chat");
      await refreshChats();
      await loadChat(res.chat.id);
    } catch (err) {
      setState((s) => ({ ...s, error: String(err) }));
    }
  }, [refreshChats, loadChat]);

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

  const handleAttach = useCallback(async (file: File) => {
    await api.uploadSource(file, state.activeChatId ?? undefined);
  }, [state.activeChatId]);

  if (connected === null) {
    return <div className="empty-state"><p>Connecting…</p></div>;
  }

  if (!state.bootstrapped) {
    return <SetupScreen onDone={() => window.location.reload()} />;
  }

  if (connected === false) {
    return <SetupScreen onDone={() => window.location.reload()} loginOnly />;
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
          <button className="icon-btn" aria-label="Toggle sidebar" onClick={() => setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }))}>☰</button>
          <span className="brand" style={{ fontWeight: 650 }}>Noesis</span>
          {activeChat && <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{activeChat.title}</span>}
          <div style={{ flex: 1 }} />
          <span className={`status-dot ${state.error ? "err" : "ok"}`} aria-label={state.error ? "Error" : "Connected"} />
        </header>

        {state.error && <div className="error-banner" role="alert">{state.error}</div>}

        <main className="transcript" aria-label="Conversation">
          <div className="reading-column">
            {state.messages.length === 0 && !state.streamingMessageId ? (
              <EmptyState onExample={(t) => handleSubmit(t, "auto", "adaptive", "chat")} />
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
                      await api.branchFrom(state.activeChatId, msgId, `branch_${Date.now()}`);
                      await loadChat(state.activeChatId);
                    } catch (err) {
                      setState((s) => ({ ...s, error: String(err) }));
                    }
                  }}
                  onRetry={async (msgId) => {
                    if (!state.activeChatId) return;
                    const msg = state.messages.find((m) => m.id === msgId);
                    if (msg?.role === "user") {
                      await handleSubmit(msg.content, "auto", "adaptive", "chat");
                    }
                  }}
                />
              ))
            )}
            {state.streamingMessageId && (
              <div className="message" aria-live="polite">
                <span className="message-role">Assistant</span>
                <div className="message-content">
                  <Markdown text={state.streamingText} />
                  {state.runState === "running" && <span className="partial-badge">streaming…</span>}
                </div>
              </div>
            )}
          </div>
        </main>

        <div className="composer-bar">
          <div className="composer-inner">
            <Composer
              onSubmit={handleSubmit}
              onStop={handleStop}
              isStreaming={state.runState === "running"}
              disabled={!state.activeChatId}
              chatId={state.activeChatId}
              onAttach={handleAttach}
            />
          </div>
        </div>
      </div>

      {state.showSettings && (
        <SettingsPanel onClose={() => setState((s) => ({ ...s, showSettings: false }))} />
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

interface MessageViewProps {
  message: Message;
  isStreaming: boolean;
  streamingText: string;
  onBranch: (messageId: string) => void;
  onRetry: (messageId: string) => void;
}

function MessageView({ message, isStreaming, streamingText, onBranch, onRetry }: MessageViewProps) {
  const content = isStreaming ? streamingText : message.content;
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <article className="message" data-role={message.role}>
      <span className="message-role">{message.role === "user" ? "You" : "Assistant"}</span>
      <div className="message-content">
        <Markdown text={content} />
        {message.status === "partial" && <span className="partial-badge">partial</span>}
        {message.status === "cancelled" && <span className="partial-badge">stopped</span>}
      </div>
      <div className="message-actions">
        <button className="icon-btn" aria-label="Copy message" onClick={copy} title={copied ? "Copied" : "Copy"}>
          {copied ? "✓" : "⧉"}
        </button>
        {message.role === "assistant" && (
          <>
            <button className="icon-btn" aria-label="Branch from this message" onClick={() => onBranch(message.id)} title="Branch">
              ⑃
            </button>
            <button className="icon-btn" aria-label="Retry" onClick={() => onRetry(message.id)} title="Retry">
              ↻
            </button>
          </>
        )}
      </div>
    </article>
  );
}
