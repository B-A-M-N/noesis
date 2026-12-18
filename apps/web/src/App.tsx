import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, openRunStream } from "./api.js";
import type { Chat, Message, RunEvent } from "@noesis/contracts";
import { Markdown } from "./components/Markdown.js";
import { Composer } from "./components/Composer.js";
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
    error: null,
    showSettings: false,
    sidebarOpen: false,
    theme: (localStorage.getItem(THEME_KEY) as AppState["theme"]) ?? "system",
  });

  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  const [hasConnection, setHasConnection] = useState(false);
  const [models, setModels] = useState<Array<Record<string, unknown>>>([]);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [connectDismissed, setConnectDismissed] = useState(
    () => localStorage.getItem("noesis-connect-dismissed") === "1",
  );
  // Connection id → name, for provider-disambiguated model labels.
  const [connectionNameById, setConnectionNameById] = useState<Map<string, string>>(new Map());
  const streamCleanup = useRef<(() => void) | null>(null);

  const loadModelPicker = useCallback(async () => {
    try {
      const [connRes, modelRes] = await Promise.all([api.listConnections(), api.listModels()]);
      const conns = connRes.connections as Array<Record<string, unknown>>;
      setHasConnection(conns.length > 0);
      setConnectionNameById(new Map(conns.map((c) => [String(c["id"]), String(c["name"])])));
      setModels(modelRes.models as Array<Record<string, unknown>>);
      // Effective target: last used (localStorage) if still valid, else the
      // connection's default, else nothing — never an implicit first row.
      const lastUsed = localStorage.getItem("noesis-model");
      const identity = (m: Record<string, unknown>) => `${m["connection_id"]}:${m["model_id"]}`;
      const valid = lastUsed && modelRes.models.some((m) => identity(m) === lastUsed)
        ? lastUsed
        : (() => {
            const conn = conns.find((c) => c["default_model_id"] != null);
            return conn ? `${conn["id"]}:${conn["default_model_id"]}` : "";
          })();
      setSelectedModel(valid ?? "");
      setConnectionsLoaded(true);
    } catch {
      setConnectionsLoaded(true);
    }
  }, []);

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

  const loadChat = useCallback(async (chatId: string, branchId?: string) => {
    try {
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
        if (h.bootstrapped) {
          void refreshChats();
          void loadModelPicker();
        }
      })
      .catch(() => setConnected(false));
  }, [refreshChats, loadModelPicker]);

  const subscribeToRun = useCallback((runId: string, messageId: string, stateVersion = 0) => {
    streamCleanup.current?.();
    setState((s) => ({
      ...s,
      activeRunId: runId,
      streamingMessageId: messageId,
      streamingText: "",
      runState: "running",
      runStateVersion: stateVersion,
      // Show the assistant placeholder immediately; deltas append to it.
      messages: s.messages.some((m) => m.id === messageId)
        ? s.messages
        : [
            ...s.messages,
            {
              id: messageId,
              chatId: s.activeChatId ?? "",
              branchId: s.activeBranchId ?? "",
              parentId: null,
              role: "assistant",
              content: "",
              status: "streaming",
              createdAt: new Date().toISOString(),
            } as Message,
          ],
    }));

    const cleanup = openRunStream(
      runId,
      (event: RunEvent) => {
        setState((s) => {
          switch (event.type) {
            case "response.delta":
              return { ...s, streamingText: s.streamingText + (event as { text: string }).text };
            case "status":
              return { ...s, runState: (event as { state: string }).state, runStateVersion: Math.max(s.runStateVersion, (event as { stateVersion?: number }).stateVersion ?? 0) };
            case "terminal": {
              const terminal = event as { state: string; finalMessageId?: string | null };
              // Reconcile the final content: the persisted message wins even
              // when no or partial deltas arrived. Then close the stream.
              const finalId = terminal.finalMessageId ?? s.streamingMessageId;
              const finalText = finalId === s.streamingMessageId ? s.streamingText : null;
              streamCleanup.current?.();
              streamCleanup.current = null;
              return {
                ...s,
                messages: s.messages.map((m) =>
                  m.id === finalId && finalText != null && finalText.length > 0
                    ? { ...m, content: finalText, status: terminal.state === "completed" ? "complete" : terminal.state === "cancelled" ? "cancelled" : "partial" }
                    : m,
                ),
                runState: terminal.state,
                activeRunId: null,
              };
            }
            default:
              return s;
          }
        });
      },
      () => {
        // Reconnect is attempted internally; a permanent failure surfaces a
        // soft error without clearing the partial answer.
      },
    );
    streamCleanup.current = cleanup;
  }, []);

  // Flush streaming text into the message list when a run ends. When no
  // streamed text arrived (deltas missed, stream closed early), reload the
  // chat so the persisted answer wins over the empty placeholder.
  useEffect(() => {
    if (state.runState === "idle" || state.runState === "running") return;
    if (!state.streamingMessageId) return;
    const msgId = state.streamingMessageId;
    const text = state.streamingText;
    const runState = state.runState;
    if (!text) {
      const chatId = state.activeChatId;
      const branchId = state.activeBranchId;
      if (chatId) {
        void loadChat(chatId, branchId ?? undefined);
      }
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

  useEffect(() => () => streamCleanup.current?.(), []);

  const handleSubmit = useCallback(
    async (text: string, effort: string, detail: string, workScope: string, attachmentIds: string[] = [], pickedSourceIds: string[] = []): Promise<
      { outcome: "accepted" } | { outcome: "rejected"; message: string } | { outcome: "uncertain"; message: string }
    > => {
      if (!state.activeChatId) return { outcome: "rejected", message: "No chat selected." };
      if (hasConnection && !selectedModel) {
        const message = "Choose a model in the header before sending.";
        setState((s) => ({ ...s, error: message }));
        return { outcome: "rejected", message };
      }
      setState((s) => ({ ...s, error: null }));
      const selected = models.find((m) => m["connection_id"] + ":" + m["model_id"] === selectedModel);
      if (!selected) {
        const message = "Select a configured model before sending.";
        setState((s) => ({ ...s, error: message }));
        return { outcome: "rejected", message };
      }
      const connectionId = String(selected["connection_id"]);
      const modelId = String(selected["model_id"]);
      try {
        const head = state.messages.length > 0 ? state.messages[state.messages.length - 1]!.id : null;
        // Opaque catalog row identity when available; structured pair otherwise.
        const modelRefId = selected["id"] != null ? String(selected["id"]) : undefined;
        const res = await api.submitTurn(state.activeChatId, {
          text,
          branchId: state.activeBranchId ?? undefined,
          expectedHeadMessageId: head,
          effort: effort === "auto" ? undefined : effort,
          detail,
          workScope,
          attachmentIds,
          sourceScopeIds: pickedSourceIds,
          connectionId: modelRefId ? undefined : connectionId,
          modelId: modelRefId ? undefined : modelId,
          modelRefId,
          idempotencyKey: `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        });
        // The server acknowledged: only now does the composer clear (the
        // caller clears on the "accepted" result), and the optimistic row lands.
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
              content: text,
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
        // A lost response after the request may have been accepted: the
        // caller keeps the draft and offers a retry with the same key.
        const uncertain = /network|failed to fetch|aborted/i.test(message);
        setState((s) => ({ ...s, error: message }));
        return uncertain ? { outcome: "uncertain", message } : { outcome: "rejected", message };
      }
    },
    [state.activeChatId, state.activeBranchId, state.messages, hasConnection, selectedModel, models, refreshChats, subscribeToRun],
  );

  const handleStop = useCallback(async () => {
    if (!state.activeRunId) return;
    try {
      // Track the version the server last reported; a conflict reloads and
      // reconciles already-terminal runs instead of failing silently.
      await api.runAction(state.activeRunId, { action: "cancel", expectedStateVersion: state.runStateVersion });
      setState((s) => ({ ...s, runState: "cancelled", activeRunId: null }));
    } catch (err) {
      // 409: the run already reached a terminal state. Reload so the
      // persisted answer replaces the streaming placeholder.
      const chatId = state.activeChatId;
      const branchId = state.activeBranchId;
      setState((s) => ({ ...s, runState: "idle", activeRunId: null }));
      if (chatId) void loadChat(chatId, branchId ?? undefined);
      if (!(err instanceof ApiError)) setState((s) => ({ ...s, error: String(err) }));
    }
  }, [state.activeRunId, state.runStateVersion, state.activeChatId, state.activeBranchId, loadChat]);

  const handleNewChat = useCallback(async (temporary = false) => {
    try {
      const res = await api.createChat("New chat", temporary);
      await refreshChats();
      if (!temporary) await loadChat(res.chat.id);
      else {
        // Temporary chats are not in the sidebar list; still load and use it.
        await loadChat(res.chat.id);
      }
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

  // Library files scoped to the active chat, loaded on demand for the picker.
  const [pickerFiles, setPickerFiles] = useState<Array<{ id: string; title: string; kind: string; locator: string; byteSize: number; extractionStatus: string; versionId: string; contentHash: string }>>([]);
  const [pickedSourceIds, setPickedSourceIds] = useState<string[]>([]);
  const loadPickerFiles = useCallback(async () => {
    if (!state.activeChatId) return;
    try {
      const res = await api.listSources(state.activeChatId);
      setPickerFiles(
        (res.sources as Array<Record<string, unknown>>).map((r) => ({
          id: String(r["id"]),
          title: String(r["title"] ?? r["locator"] ?? "Untitled"),
          kind: String(r["kind"] ?? "text"),
          locator: String(r["locator"] ?? ""),
          byteSize: Number(r["byte_size"] ?? 0),
          extractionStatus: String(r["extraction_status"] ?? "unknown"),
          versionId: String(r["version_id"] ?? ""),
          contentHash: String(r["content_hash"] ?? ""),
        })),
      );
    } catch {
      setPickerFiles([]);
    }
  }, [state.activeChatId]);
  const togglePickedSource = useCallback((id: string) => {
    setPickedSourceIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  }, []);

  const handleAttach = useCallback(async (file: File) => {
    const res = await api.uploadSource(file, state.activeChatId ?? undefined);
    return { attachmentId: (res as { attachmentId?: string }).attachmentId };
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

  // After owner setup: offer "Connect a model" before first use. The skip
  // choice persists so a reload does not force the screen again.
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
          <button className="icon-btn" aria-label="Toggle sidebar" onClick={() => setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }))}>☰</button>
          <span className="brand" style={{ fontWeight: 650 }}>Noesis</span>
          {activeChat && <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{activeChat.title}</span>}
          <div style={{ flex: 1 }} />
          {hasConnection && (
            <select
              className="model-picker"
              aria-label="Model"
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value);
                if (e.target.value) localStorage.setItem("noesis-model", e.target.value);
              }}
            >
              {models.length === 0 && <option value="">No models configured</option>}
              {models.map((m) => {
                const identity = `${m["connection_id"]}:${m["model_id"]}`;
                // Equal model IDs across connections stay distinguishable:
                // the label always names the provider.
                const connName = String(connectionNameById.get(String(m["connection_id"])) ?? m["connection_id"]);
                return (
                  <option key={identity} value={identity}>
                    {`${String(m["model_id"])} — ${connName}`}
                  </option>
                );
              })}
            </select>
          )}
          <span className={`status-dot ${state.error ? "err" : "ok"}`} aria-label={state.error ? "Error" : "Connected"} />
        </header>

        {state.error && <div className="error-banner" role="alert">{state.error}</div>}

        <main className="transcript" aria-label="Conversation">
          <div className="reading-column">
            {state.messages.length === 0 && !state.streamingMessageId ? (
              <EmptyState onExample={(t) => handleSubmit(t, "auto", "adaptive", "chat", [])} />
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
                    // The regenerate target is the user turn preceding this answer.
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
  onFork: (messageId: string) => void;
  onRegenerate: (assistantMessageId: string) => void;
  onContinue: (assistantMessageId: string) => void;
}

function MessageView({ message, isStreaming, streamingText, onBranch, onFork, onRegenerate, onContinue }: MessageViewProps) {
  const content = isStreaming ? streamingText : message.content;
  const [copied, setCopied] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  // Derived outcome helper: never infer completeness from loop count; the
  // persisted status and finish reason are the source of truth.
  const outcome =
    message.status === "complete" ? "completed" :
    message.status === "partial" ? "partial" :
    message.status === "cancelled" ? "stopped" :
    message.status === "failed" ? "failed" : message.status;
  const settings = (message as { settings?: { model?: string | null; finishReason?: string | null; effort?: string | null } | null }).settings ?? null;
  const usage = (message as { usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number | null } | null }).usage ?? null;
  const hasDetails = !isStreaming && (settings?.model || settings?.finishReason || usage);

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
        {isStreaming && <span className="partial-badge">streaming…</span>}
        {message.status === "partial" && !isStreaming && <span className="partial-badge">partial</span>}
        {message.status === "cancelled" && <span className="partial-badge">stopped</span>}
        {message.status === "failed" && <span className="partial-badge">failed</span>}
      </div>
      {hasDetails && (
        <div className="message-details">
          <button type="button" className="details-toggle" aria-expanded={showDetails} onClick={() => setShowDetails((v) => !v)}>
            {showDetails ? "Hide details" : "Details"}
          </button>
          {showDetails && (
            <dl className="details-grid">
              {settings?.model && (<><dt>Model</dt><dd>{settings.model}</dd></>)}
              {settings?.effort && (<><dt>Reasoning</dt><dd>{settings.effort}</dd></>)}
              {settings?.finishReason && (<><dt>Finish</dt><dd>{settings.finishReason}</dd></>)}
              <dt>Outcome</dt><dd>{outcome}</dd>
              {usage && (<><dt>Tokens</dt><dd>{`${usage.inputTokens ?? 0} in / ${usage.outputTokens ?? 0} out${usage.reasoningTokens != null ? ` / ${usage.reasoningTokens} reasoning` : ""}`}</dd></>)}
            </dl>
          )}
        </div>
      )}
      <div className="message-actions">
        <button className="icon-btn" aria-label="Copy message" onClick={copy} title={copied ? "Copied" : "Copy"}>
          {copied ? "✓" : "⧉"}
        </button>
        {message.role === "assistant" && (
          <>
            <button className="icon-btn" aria-label="Regenerate this answer" onClick={() => onRegenerate(message.id)} title="Regenerate">
              ↻
            </button>
            <button className="icon-btn" aria-label="Branch from this message" onClick={() => onBranch(message.id)} title="Branch">
              ⑃
            </button>
            <button className="icon-btn" aria-label="Fork into a new chat" onClick={() => onFork(message.id)} title="Fork to new chat">
              ⎇
            </button>
            {(message.status === "partial" || settings?.finishReason === "length") && (
              <button
                className={"icon-btn" + (settings?.finishReason === "length" ? " continue-hint" : "")}
                aria-label="Continue this answer"
                onClick={() => onContinue(message.id)}
                title={settings?.finishReason === "length" ? "Response hit the length limit — continue" : "Continue"}
              >
                ▸
              </button>
            )}
          </>
        )}
      </div>
    </article>
  );
}
