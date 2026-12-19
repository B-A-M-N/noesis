import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import type { Chat, Message } from "@noesis/contracts";
import { useRunStream, type SubagentActivityItem } from "./hooks/useRunStream.js";
import { useModelPicker } from "./hooks/useModelPicker.js";
import { useChatFiles } from "./hooks/useChatFiles.js";
import { useConversationNavigation } from "./features/conversations/useConversationNavigation.js";
import { useTurnActions, type PendingSelectionItem } from "./features/conversations/useTurnActions.js";
import { ConversationView } from "./features/conversations/ConversationView.js";
import { SettingsPanel } from "./features/settings/SettingsPanel.js";
import { Sidebar, type ProjectSummary } from "./components/Sidebar.js";
import { SetupScreen } from "./components/SetupScreen.js";
import { ConnectModelScreen } from "./components/ConnectModelScreen.js";
import { CommandPalette } from "./components/CommandPalette.js";

const LazyImageWorkspace = lazy(() => import("./components/images/ImageWorkspace.js"));

interface BranchRow {
  id: string;
  parent_id: string | null;
  head_message_id: string | null;
}

interface AppState {
  bootstrapped: boolean;
  chats: Chat[];
  projects: ProjectSummary[];
  activeProjectId: string | null;
  activeChatId: string | null;
  activeBranchId: string | null;
  activeBranchModelRefId: string | null;
  branches: BranchRow[];
  messages: Message[];
  streamingMessageId: string | null;
  streamingText: string;
  activeRunId: string | null;
  runState: string;
  runStateVersion: number;
  subagentActivity: SubagentActivityItem[];
  error: string | null;
  showSettings: boolean;
  sidePanel: null | "context" | "documents";
  activeDocId: string | null;
  sidebarOpen: boolean;
  theme: "system" | "light" | "dark";
}

const THEME_KEY = "noesis-theme";

function syncUrl(chatId: string | null, branchId: string | null, projectId: string | null): void {
  try {
    const url = new URL(window.location.href);
    if (chatId) url.searchParams.set("chat", chatId);
    else url.searchParams.delete("chat");
    if (branchId) url.searchParams.set("branch", branchId);
    else url.searchParams.delete("branch");
    if (projectId) url.searchParams.set("project", projectId);
    else url.searchParams.delete("project");
    if (url.toString() !== window.location.href) {
      window.history.pushState({}, "", url.toString());
    }
  } catch {
    // ignore in restricted environments
  }
}

export default function App() {
  const [state, setState] = useState<AppState>({
    bootstrapped: false,
    chats: [],
    projects: [],
    activeProjectId: null,
    activeChatId: null,
    activeBranchId: null,
    activeBranchModelRefId: null,
    branches: [],
    messages: [],
    streamingMessageId: null,
    streamingText: "",
    activeRunId: null,
    runState: "idle",
    runStateVersion: 0,
    subagentActivity: [],
    error: null,
    showSettings: false,
    sidePanel: null,
    activeDocId: null,
    sidebarOpen: false,
    theme: (localStorage.getItem(THEME_KEY) as AppState["theme"]) || "system",
  });

  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectDismissed, setConnectDismissed] = useState<boolean>(
    () => localStorage.getItem("noesis-connect-dismissed") === "1",
  );
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [draftSeed, setDraftSeed] = useState<{ text: string; seq: number } | null>(null);
  const draftSeedSeq = useRef(0);
  const [imageWorkspace, setImageWorkspace] = useState<{ mode: "inspect" | "create"; assetId: string | null } | null>(null);
  const [savedImages, setSavedImages] = useState<Array<{ id: string; title: string; head_revision_id: string | null }>>([]);
  const [ownerSubagentsDefault, setOwnerSubagentsDefault] = useState(false);

  const stateRef = useRef(state);
  stateRef.current = state;
  const lazyChatRef = useRef<{ chatId: string; branchId: string | null } | null>(null);

  // Scope pending image selections by `(projectId, chatId, branchId)`.
  const draftScopeKey = `${state.activeProjectId ?? ""}|${state.activeChatId ?? ""}|${state.activeBranchId ?? ""}`;
  const [selectionsByScope, setSelectionsByScope] = useState<Record<string, PendingSelectionItem[]>>({});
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const loadOwnerSettings = useCallback(async () => {
    try {
      const res = await api.getSettings();
      const rawSub = res.settings?.["subagents_json"];
      if (typeof rawSub === "string" && rawSub.length > 0) {
        const parsed = JSON.parse(rawSub) as { enabledByDefault?: boolean };
        setOwnerSubagentsDefault(Boolean(parsed.enabledByDefault));
      } else {
        setOwnerSubagentsDefault(false);
      }
    } catch {
      // ignore if unauthenticated or malformed
    }
  }, []);

  const selectedProject = state.projects.find((p) => p.id === state.activeProjectId) ?? null;
  const activeProjectDefaultModelRefId =
    (selectedProject as (ProjectSummary & { default_model_ref_id?: string | null; defaultModelRefId?: string | null }) | null)
      ?.default_model_ref_id
    ?? (selectedProject as (ProjectSummary & { defaultModelRefId?: string | null }) | null)?.defaultModelRefId
    ?? null;

  const {
    connectionsLoaded,
    hasConnection,
    models,
    selectedModelId,
    selectedModelRow,
    connectionNameById,
    selectModel,
    clearDeliberateModel,
    loadModelPicker,
  } = useModelPicker(activeProjectDefaultModelRefId, state.activeBranchModelRefId);

  const {
    pickerFiles,
    pickedSourceIds,
    loadPickerFiles,
    togglePickedSource,
    clearPickedSources,
    handleAttach,
  } = useChatFiles(state.activeChatId);

  useEffect(() => {
    const root = document.documentElement;
    if (state.theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", state.theme);
    localStorage.setItem(THEME_KEY, state.theme);
  }, [state.theme]);

  const refreshChats = useCallback(async () => {
    try {
      const [chatRes, projRes] = await Promise.all([api.listChats(), api.listProjects()]);
      setState((s) => ({
        ...s,
        chats: chatRes.chats,
        projects: projRes.projects as unknown as ProjectSummary[],
      }));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setConnected(false);
    }
  }, []);

  const stream = useRunStream({
    patch: (updater) => setState((s) => ({ ...s, ...updater(s) })),
    setMessages: (fn) => setState((s) => ({ ...s, messages: fn(s.messages) })),
    getChatId: () => stateRef.current.activeChatId,
    getBranchId: () => stateRef.current.activeBranchId,
    onTerminalReconcile: (cid, bid) => {
      void api
        .getChat(bid ? `${cid}?branchId=${encodeURIComponent(bid)}` : cid)
        .then((res) => {
          if (stateRef.current.activeChatId !== cid) return;
          const resolvedBranch = res.activeBranchId ?? res.branches[0]?.id ?? null;
          if (bid && stateRef.current.activeBranchId !== bid) return;
          setState((s) => ({
            ...s,
            branches: res.branches,
            messages: res.messages,
            activeBranchId: resolvedBranch,
          }));
        })
        .catch(() => {});
    },
  });
  const { subscribeToRun } = stream;
  const streamCleanup = stream.cleanupRef;
  const nav = useConversationNavigation();

  const loadChat = useCallback(
    async (chatId: string, branchId?: string, pushUrl = true) => {
      const gen = nav.nextGeneration();
      try {
        streamCleanup.current?.();
        streamCleanup.current = null;
        clearPickedSources();
        lazyChatRef.current = null;
        const res = await api.getChat(branchId ? `${chatId}?branchId=${encodeURIComponent(branchId)}` : chatId);
        if (!nav.isCurrent(gen)) return;
        const resolvedBranch = res.activeBranchId ?? res.branches[0]?.id ?? null;
        const resolvedProjectId = res.chat.projectId ?? null;
        const branchChanged =
          stateRef.current.activeChatId !== chatId ||
          (resolvedBranch != null && stateRef.current.activeBranchId !== resolvedBranch);
        if (branchChanged && res.branchModelRefId) clearDeliberateModel();
        setState((s) => ({
          ...s,
          activeProjectId: resolvedProjectId,
          activeChatId: chatId,
          activeBranchId: resolvedBranch,
          activeBranchModelRefId: res.branchModelRefId ?? null,
          branches: res.branches,
          messages: res.messages,
          streamingMessageId: res.activeRun?.messageId ?? null,
          streamingText: "",
          activeRunId: res.activeRun?.runId ?? null,
          runState: res.activeRun ? "running" : "idle",
          runStateVersion: res.activeRun?.stateVersion ?? 0,
          subagentActivity: [],
          error: null,
          sidebarOpen: false,
        }));
        if (res.activeRun) {
          subscribeToRun(res.activeRun.runId, res.activeRun.messageId, res.activeRun.stateVersion, {
            chatId,
            branchId: resolvedBranch,
          });
        }
        if (pushUrl) syncUrl(chatId, resolvedBranch, resolvedProjectId);
      } catch (err) {
        if (!nav.isCurrent(gen)) return;
        setState((s) => ({ ...s, error: String(err) }));
      }
    },
    [clearDeliberateModel, clearPickedSources, nav, streamCleanup, subscribeToRun],
  );

  useEffect(() => {
    api
      .health()
      .then((h) => {
        setState((s) => ({ ...s, bootstrapped: h.bootstrapped }));
        setConnected(h.bootstrapped);
        if (h.bootstrapped) {
          void refreshChats();
          void loadModelPicker();
          void loadOwnerSettings();
          const params = new URLSearchParams(window.location.search);
          const urlProject = params.get("project");
          const urlChat = params.get("chat");
          const urlBranch = params.get("branch") ?? undefined;
          if (urlProject) setState((s) => ({ ...s, activeProjectId: urlProject }));
          if (urlChat) void loadChat(urlChat, urlBranch, false);
        }
      })
      .catch(() => setConnected(false));
  }, [refreshChats, loadModelPicker, loadOwnerSettings, loadChat]);

  useEffect(() => {
    const onPop = () => {
      const params = new URLSearchParams(window.location.search);
      const urlProject = params.get("project");
      const urlChat = params.get("chat");
      const urlBranch = params.get("branch") ?? undefined;
      setState((s) => ({ ...s, activeProjectId: urlProject }));
      if (urlChat) void loadChat(urlChat, urlBranch, false);
      else {
        nav.nextGeneration();
        streamCleanup.current?.();
        streamCleanup.current = null;
        setState((s) => ({ ...s, activeChatId: null, activeBranchId: null, activeBranchModelRefId: null, branches: [], messages: [] }));
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [loadChat, nav, streamCleanup]);

  useEffect(() => {
    if (state.runState === "idle" || state.runState === "running") return;
    if (!state.streamingMessageId) return;
    const msgId = state.streamingMessageId;
    const text = state.streamingText;
    const runState = state.runState;
    if (!text) {
      if (state.activeChatId) void loadChat(state.activeChatId, state.activeBranchId ?? undefined, false);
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

  const patchState = useCallback(
    (updater: Parameters<typeof useTurnActions>[0]["patchState"] extends (u: infer U) => void ? U : never) => {
      setState((s) => ({ ...s, ...updater(s) }));
    },
    [],
  );

  const actions = useTurnActions({
    activeChatId: state.activeChatId,
    activeBranchId: state.activeBranchId,
    activeProjectId: state.activeProjectId,
    activeRunId: state.activeRunId,
    runStateVersion: state.runStateVersion,
    messages: state.messages,
    hasConnection,
    selectedModelRow,
    pickedSourceIds,
    pendingImageSelections,
    computeEffectiveAttachmentIds,
    clearPendingImageSelections: useCallback(() => setPendingImageSelections([]), [setPendingImageSelections]),
    lazyChatRef,
    getActiveRunId: useCallback(() => stateRef.current.activeRunId, []),
    nav,
    syncUrl,
    loadChat,
    refreshChats,
    subscribeToRun,
    patchState,
  });

  const handleNewChat = useCallback(
    async (temporary = false, projectId: string | null = null) => {
      try {
        const res = await api.createChat("New chat", temporary, temporary ? null : projectId);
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
        activeBranchId: s.activeChatId === chatId ? null : s.activeBranchId,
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
  if (!state.bootstrapped) return <SetupScreen onDone={() => window.location.reload()} />;
  if (connected === false) return <SetupScreen onDone={() => window.location.reload()} loginOnly />;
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
  const activeProject = state.projects.find((p) => p.id === state.activeProjectId) ?? null;

  return (
    <div className="app-shell">
      <Sidebar
        chats={state.chats}
        projects={state.projects}
        activeChatId={state.activeChatId}
        activeProjectId={state.activeProjectId}
        open={state.sidebarOpen}
        onSelect={(chatId) => void loadChat(chatId)}
        onSelectProject={(pid) => {
          nav.nextGeneration();
          streamCleanup.current?.();
          streamCleanup.current = null;
          clearPickedSources();
          lazyChatRef.current = null;
          setState((s) => ({
            ...s,
            activeProjectId: pid,
            activeChatId: null,
            activeBranchId: null,
            activeBranchModelRefId: null,
            branches: [],
            messages: [],
            streamingMessageId: null,
            streamingText: "",
            activeRunId: null,
            runState: "idle",
            subagentActivity: [],
          }));
          syncUrl(null, null, pid);
        }}
        onCreateProject={async (input) => {
          const res = await api.createProject(input);
          await refreshChats();
          const pid = String(res.project["id"]);
          nav.nextGeneration();
          streamCleanup.current?.();
          streamCleanup.current = null;
          clearPickedSources();
          lazyChatRef.current = null;
          setState((s) => ({
            ...s,
            activeProjectId: pid,
            activeChatId: null,
            activeBranchId: null,
            activeBranchModelRefId: null,
            branches: [],
            messages: [],
            streamingMessageId: null,
            streamingText: "",
            activeRunId: null,
            runState: "idle",
            subagentActivity: [],
          }));
          syncUrl(null, null, pid);
        }}
        onArchiveProject={async (pid, archived) => {
          await api.updateProject(pid, { archived });
          if (state.activeProjectId === pid) {
            setState((s) => ({ ...s, activeProjectId: null }));
            syncUrl(state.activeChatId, state.activeBranchId, null);
          }
          await refreshChats();
        }}
        onDeleteProject={async (pid) => {
          await api.deleteProject(pid, false);
          if (state.activeProjectId === pid) {
            setState((s) => ({ ...s, activeProjectId: null }));
            syncUrl(state.activeChatId, state.activeBranchId, null);
          }
          await refreshChats();
        }}
        onNew={handleNewChat}
        onRename={async (chatId, title) => { await api.updateChat(chatId, { title }); await refreshChats(); }}
        onPin={async (chatId, pinned) => { await api.updateChat(chatId, { pinned }); await refreshChats(); }}
        onArchive={async (chatId, archived) => { await api.updateChat(chatId, { archived }); await refreshChats(); }}
        onMoveChatToProject={async (chatId, projectId) => {
          await api.updateChat(chatId, { projectId });
          await refreshChats();
          if (state.activeChatId === chatId) {
            setState((s) => ({ ...s, activeProjectId: projectId }));
            syncUrl(chatId, state.activeBranchId, projectId);
          }
        }}
        onExportChat={async (chatId) => {
          const data = await api.exportChat(chatId);
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `noesis-chat-${chatId}.json`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        }}
        onImportChat={async (payload) => {
          const res = await api.importChat(payload);
          await refreshChats();
          await loadChat(res.chat.id);
        }}
        onDelete={handleDeleteChat}
        onOpenSettings={() => setState((s) => ({ ...s, showSettings: true }))}
        onLogout={async () => {
          nav.nextGeneration();
          stream.cleanupRef.current?.();
          stream.cleanupRef.current = null;
          try { await api.logout(); } catch { /* ignore */ }
          setConnected(false);
          setState((s) => ({
            ...s,
            chats: [],
            projects: [],
            activeChatId: null,
            activeBranchId: null,
            activeBranchModelRefId: null,
            activeProjectId: null,
            messages: [],
            branches: [],
            activeRunId: null,
            showSettings: false,
            sidePanel: null,
          }));
        }}
        onClose={() => setState((s) => ({ ...s, sidebarOpen: false }))}
      />

      <ConversationView
        activeChat={activeChat}
        activeProject={activeProject}
        activeChatId={state.activeChatId}
        activeBranchId={state.activeBranchId}
        activeProjectId={state.activeProjectId}
        branches={state.branches}
        messages={state.messages}
        streamingMessageId={state.streamingMessageId}
        streamingText={state.streamingText}
        runState={state.runState}
        subagentActivity={state.subagentActivity}
        error={state.error}
        sidePanel={state.sidePanel}
        activeDocId={state.activeDocId}
        theme={state.theme}
        hasConnection={hasConnection}
        models={models}
        selectedModelId={selectedModelId}
        selectedModelRow={selectedModelRow}
        connectionNameById={connectionNameById}
        savedImages={savedImages}
        ownerSubagentsDefault={ownerSubagentsDefault}
        pendingImageSelections={pendingImageSelections}
        computeEffectiveAttachmentIds={computeEffectiveAttachmentIds}
        pickerFiles={pickerFiles}
        pickedSourceIds={pickedSourceIds}
        draftSeed={draftSeed}
        onToggleSidebar={() => setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }))}
        onSelectModel={selectModel}
        onToggleSidePanel={(panel) => setState((s) => ({ ...s, sidePanel: s.sidePanel === panel ? null : panel }))}
        onCloseSidePanel={() => setState((s) => ({ ...s, sidePanel: null, activeDocId: null }))}
        onCycleTheme={() =>
          setState((s) => ({
            ...s,
            theme: s.theme === "system" ? "dark" : s.theme === "dark" ? "light" : "system",
          }))
        }
        onLoadChat={loadChat}
        onOpenImage={(assetId) => setImageWorkspace({ mode: "inspect", assetId })}
        onCreateImage={() => setImageWorkspace({ mode: "create", assetId: null })}
        onRemoveImageSelection={(id) => setPendingImageSelections((prev) => prev.filter((s) => s.selectionId !== id))}
        onTogglePickedSource={togglePickedSource}
        onOpenPicker={() => void loadPickerFiles()}
        onAttach={handleAttach}
        onExampleSeed={(t) => setDraftSeed({ text: t, seq: ++draftSeedSeq.current })}
        onSubmit={actions.handleSubmit}
        onStop={actions.handleStop}
        onCancelChild={(cid) => void actions.handleCancelChild(cid)}
        onCompare={actions.handleCompare}
        onBranch={actions.handleBranch}
        onFork={actions.handleFork}
        onRegenerate={actions.handleRegenerate}
        onContinue={actions.handleContinue}
        onSaveAsDocument={actions.handleSaveAsDocument}
        onEditResend={actions.handleEditResend}
      />

      {state.showSettings && (
        <SettingsPanel
          onModelsChanged={() => void loadModelPicker()}
          onSettingsChanged={() => void loadOwnerSettings()}
          onClose={() => {
            setState((s) => ({ ...s, showSettings: false }));
            void loadModelPicker();
            void loadOwnerSettings();
          }}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onSelectSearchResult={(chatId, branchId) => void loadChat(chatId, branchId)}
        actions={[
          { id: "new-chat", label: "+ New chat", keywords: "create start conversation", run: () => void handleNewChat(false, state.activeProjectId) },
          { id: "temp-chat", label: "⏱ Temp chat", keywords: "temporary private ephemeral", run: () => void handleNewChat(true, null) },
          { id: "context", label: "Toggle Context", keywords: "inspector tokens preview", run: () => setState((s) => ({ ...s, sidePanel: s.sidePanel === "context" ? null : "context" })) },
          { id: "docs", label: "Toggle Docs", keywords: "documents deliverables", run: () => setState((s) => ({ ...s, sidePanel: s.sidePanel === "documents" ? null : "documents" })) },
          { id: "create-image", label: "🖼 Create image", keywords: "generate draw picture", run: () => setImageWorkspace({ mode: "create", assetId: null }) },
          { id: "settings", label: "Settings", keywords: "connections models preferences", run: () => setState((s) => ({ ...s, showSettings: true })) },
        ]}
      />

      {imageWorkspace && (
        <Suspense fallback={null}>
          <LazyImageWorkspace
            mode={imageWorkspace.mode}
            assetId={imageWorkspace.assetId}
            chatId={state.activeChatId}
            branchId={state.activeBranchId}
            projectId={state.activeProjectId}
            models={models}
            onAskAboutSelections={({ selections, promptSeed, assetChatId, assetBranchId }) => {
              if (assetChatId && !state.activeChatId) {
                const adoptedScope = `${state.activeProjectId ?? ""}|${assetChatId}|${assetBranchId ?? ""}`;
                setSelectionsByScope((map) => ({ ...map, [adoptedScope]: selections }));
                void loadChat(assetChatId, assetBranchId ?? undefined, true);
              } else {
                setPendingImageSelections(selections);
              }
              setDraftSeed({ text: promptSeed, seq: ++draftSeedSeq.current });
            }}
            onImageCreated={(info) => {
              void refreshSavedImages();
              void refreshChats();
              if (!state.activeChatId && info.chatId) {
                void loadChat(info.chatId, info.branchId ?? undefined, true);
              }
            }}
            onOpenChat={(cid, bid) => void loadChat(cid, bid ?? undefined)}
            onClose={() => setImageWorkspace(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
