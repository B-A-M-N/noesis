import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api.js";
import type { Chat, Message } from "@noesis/contracts";
import { Composer, type ComposerDraftSnapshot, type ComposerSubmitPayload, type ComposerSubmitResult } from "./components/Composer.js";
import { MessageView } from "./components/MessageView.js";
import { RidgeIllustration } from "./components/RidgeIllustration.js";
import { useRunStream, type SubagentActivityItem } from "./hooks/useRunStream.js";
import { useModelPicker } from "./hooks/useModelPicker.js";
import { useChatFiles } from "./hooks/useChatFiles.js";
import { Sidebar, type ProjectSummary } from "./components/Sidebar.js";
import { SetupScreen } from "./components/SetupScreen.js";
import { ConnectModelScreen } from "./components/ConnectModelScreen.js";
import { SettingsPanel } from "./components/SettingsPanel.js";
import { ContextPanel } from "./components/ContextPanel.js";
import { DocumentPanel } from "./components/DocumentPanel.js";
import { CommandPalette } from "./components/CommandPalette.js";

// Lazily loaded only when the user opens an image or clicks Create image so
// ordinary text conversations never fetch or parse the visual workspace bundle.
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
    theme: (localStorage.getItem(THEME_KEY) as AppState["theme"]) ?? "system",
  });

  const stateRef = useRef(state);
  stateRef.current = state;

  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectDismissed, setConnectDismissed] = useState(
    () => localStorage.getItem("noesis-connect-dismissed") === "1",
  );
  const [draftSeed, setDraftSeed] = useState<{ text: string; seq: number } | null>(null);
  const draftSeedSeq = useRef(0);
  const [liveDraft, setLiveDraft] = useState<ComposerDraftSnapshot>({
    text: "",
    attachmentIds: [],
    effort: "auto",
    detail: "adaptive",
    workScope: "chat",
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [imageWorkspace, setImageWorkspace] = useState<{ mode: "inspect" | "create"; assetId: string | null } | null>(null);
  const [savedImages, setSavedImages] = useState<Array<{ id: string; title: string; head_revision_id: string | null }>>([]);
  const [showImageHistory, setShowImageHistory] = useState(false);
  const transcriptRef = useRef<HTMLElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  // Scope-keyed image selections so switching chats, clicking New chat, or changing
  // branch/project immediately detaches the old draft's selections (§1A).
  const draftScopeKey = `${state.activeProjectId ?? ""}|${state.activeChatId ?? ""}|${state.activeBranchId ?? ""}`;
  const [selectionsByScope, setSelectionsByScope] = useState<
    Record<
      string,
      Array<{
        selectionId: string;
        revisionId: string;
        parentAttachmentId: string | null;
        label: string;
        delivery: "crop" | "crop_and_overview" | "full";
      }>
    >
  >({});
  const pendingImageSelections = selectionsByScope[draftScopeKey] ?? [];
  const setPendingImageSelections = useCallback(
    (
      updater:
        | Array<{
            selectionId: string;
            revisionId: string;
            parentAttachmentId: string | null;
            label: string;
            delivery: "crop" | "crop_and_overview" | "full";
          }>
        | ((
            prev: Array<{
              selectionId: string;
              revisionId: string;
              parentAttachmentId: string | null;
              label: string;
              delivery: "crop" | "crop_and_overview" | "full";
            }>,
          ) => Array<{
            selectionId: string;
            revisionId: string;
            parentAttachmentId: string | null;
            label: string;
            delivery: "crop" | "crop_and_overview" | "full";
          }>),
    ) => {
      setSelectionsByScope((map) => {
        const cur = map[draftScopeKey] ?? [];
        const next = typeof updater === "function" ? updater(cur) : updater;
        return { ...map, [draftScopeKey]: next };
      });
    },
    [draftScopeKey],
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

  // Shared delivery plan used by BOTH ContextPanel preview and handleSubmit (§1C):
  // suppresses ONLY the parent image attachment when a crop-only selection references it,
  // while preserving unrelated companion attachments (e.g. notes.txt).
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

  // Lazily created chat ID for an uncreated empty thread; reused across retries so zero empty-chat pileup occurs (§3.1).
  const lazyChatRef = useRef<{ chatId: string; branchId: string | null } | null>(null);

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
  } = useModelPicker(activeProjectDefaultModelRefId);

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

  const loadChat = useCallback(
    async (chatId: string, branchId?: string, pushUrl = true) => {
      try {
        streamCleanup.current?.();
        streamCleanup.current = null;
        clearPickedSources();
        lazyChatRef.current = null;
        const res = await api.getChat(branchId ? `${chatId}?branchId=${encodeURIComponent(branchId)}` : chatId);
        const resolvedBranch = res.activeBranchId ?? res.branches[0]?.id ?? null;
        const resolvedProjectId = res.chat.projectId ?? null;
        setState((s) => ({
          ...s,
          activeProjectId: resolvedProjectId,
          activeChatId: chatId,
          activeBranchId: resolvedBranch,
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
        setState((s) => ({ ...s, error: String(err) }));
      }
    },
    [clearPickedSources, streamCleanup, subscribeToRun],
  );

  // Initial health check + restore URL chat/branch/project on reload.
  useEffect(() => {
    api
      .health()
      .then((h) => {
        setState((s) => ({ ...s, bootstrapped: h.bootstrapped }));
        setConnected(h.bootstrapped);
        if (h.bootstrapped) {
          void refreshChats();
          void loadModelPicker();
          const params = new URLSearchParams(window.location.search);
          const urlProject = params.get("project");
          const urlChat = params.get("chat");
          const urlBranch = params.get("branch") ?? undefined;
          if (urlProject) setState((s) => ({ ...s, activeProjectId: urlProject }));
          if (urlChat) void loadChat(urlChat, urlBranch, false);
        }
      })
      .catch(() => setConnected(false));
  }, [refreshChats, loadModelPicker, loadChat]);

  // Browser back/forward navigation (§3.3).
  useEffect(() => {
    const onPop = () => {
      const params = new URLSearchParams(window.location.search);
      const urlProject = params.get("project");
      const urlChat = params.get("chat");
      const urlBranch = params.get("branch") ?? undefined;
      setState((s) => ({ ...s, activeProjectId: urlProject }));
      if (urlChat) void loadChat(urlChat, urlBranch, false);
      else setState((s) => ({ ...s, activeChatId: null, activeBranchId: null, branches: [], messages: [] }));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [loadChat]);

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
      if (chatId) void loadChat(chatId, branchId ?? undefined, false);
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

      // §3.1: Lazily create a chat on first send when none is active, reusing
      // the same chat ID across retries so no empty-chat pileup occurs.
      let targetChatId = state.activeChatId;
      let targetBranchId = state.activeBranchId;
      if (!targetChatId) {
        if (lazyChatRef.current) {
          targetChatId = lazyChatRef.current.chatId;
          targetBranchId = lazyChatRef.current.branchId;
        } else {
          try {
            const created = await api.createChat("New chat", false, state.activeProjectId);
            targetChatId = created.chat.id;
            const detail = await api.getChat(targetChatId);
            targetBranchId = detail.activeBranchId ?? detail.branches[0]?.id ?? null;
            lazyChatRef.current = { chatId: targetChatId, branchId: targetBranchId };
            setState((s) => ({
              ...s,
              activeChatId: targetChatId,
              activeBranchId: targetBranchId,
              branches: detail.branches,
            }));
            syncUrl(targetChatId, targetBranchId, state.activeProjectId);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setState((s) => ({ ...s, error: message }));
            return { outcome: "rejected", message };
          }
        }
      }

      try {
        const head = state.messages.length > 0 ? state.messages[state.messages.length - 1]!.id : null;
        const hasCropSelections = pendingImageSelections.length > 0;
        const effectiveAttachmentIds = computeEffectiveAttachmentIds(payload.attachmentIds);
        const res = await api.submitTurn(targetChatId, {
          text: payload.text,
          branchId: targetBranchId ?? undefined,
          expectedHeadMessageId: head,
          effort: payload.effort === "auto" ? undefined : payload.effort,
          detail: payload.detail,
          workScope: payload.workScope,
          attachmentIds: effectiveAttachmentIds,
          imageSelections: pendingImageSelections.map((s) => ({
            selectionId: s.selectionId,
            revisionId: s.revisionId,
            delivery: s.delivery,
          })),
          sourceScopeIds: pickedSourceIds,
          subagents: { enabled: payload.useSubagents },
          modelRefId: selectedModelRow.id,
          idempotencyKey: payload.idempotencyKey,
        });
        lazyChatRef.current = null;
        if (hasCropSelections) setPendingImageSelections([]);
        setState((s) => ({
          ...s,
          activeChatId: targetChatId,
          messages: s.messages.some((m) => m.id === res.userMessageId)
            ? s.messages
            : [
                ...s.messages,
                {
                  id: res.userMessageId,
                  chatId: targetChatId!,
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
        subscribeToRun(res.runId, res.messageId, res.stateVersion ?? 0, {
          chatId: targetChatId,
          branchId: res.branchId ?? targetBranchId,
        });
        void refreshChats();
        return { outcome: "accepted", resolvedBranchId: res.branchId ?? targetBranchId };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const uncertain = !(err instanceof ApiError) || err.status >= 500 || /network|failed to fetch|aborted/i.test(message);
        setState((s) => ({ ...s, error: message }));
        return uncertain
          ? { outcome: "uncertain", message, resolvedBranchId: targetBranchId }
          : { outcome: "rejected", message, resolvedBranchId: targetBranchId };
      }
    },
    [
      state.activeChatId,
      state.activeBranchId,
      state.activeProjectId,
      state.messages,
      hasConnection,
      selectedModelRow,
      pickedSourceIds,
      pendingImageSelections,
      computeEffectiveAttachmentIds,
      setPendingImageSelections,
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
      if (chatId) void loadChat(chatId, branchId ?? undefined, false);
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

  const handleSaveAsDocument = useCallback(
    async (assistantMessageId: string, content: string) => {
      if (!state.activeChatId || !state.activeBranchId) return;
      try {
        const title = content.split("\n")[0]?.replace(/^#+\s*/, "").slice(0, 80) || "Saved document";
        const res = await api.createDocument({
          chatId: state.activeChatId,
          branchId: state.activeBranchId,
          title,
          format: "custom",
          author: "model",
          sourceMessageIds: [assistantMessageId],
        });
        setState((s) => ({ ...s, sidePanel: "documents", activeDocId: String(res.document["id"]) }));
      } catch (err) {
        setState((s) => ({ ...s, error: String(err) }));
      }
    },
    [state.activeChatId, state.activeBranchId],
  );

  const handleEditResend = useCallback(
    async (userMessageId: string, newText: string): Promise<boolean> => {
      if (!state.activeChatId || !selectedModelRow) return false;
      try {
        const res = await api.submitTurn(state.activeChatId, {
          text: newText,
          branchId: state.activeBranchId ?? undefined,
          editMessageId: userMessageId,
          modelRefId: selectedModelRow.id,
          idempotencyKey: `edit_turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        });
        await loadChat(state.activeChatId, res.branchId);
        if (stateRef.current.activeRunId !== res.runId) {
          subscribeToRun(res.runId, res.messageId, res.stateVersion ?? 0, {
            chatId: state.activeChatId,
            branchId: res.branchId ?? state.activeBranchId,
          });
        }
        return true;
      } catch (err) {
        setState((s) => ({ ...s, error: String(err) }));
        return false;
      }
    },
    [state.activeChatId, state.activeBranchId, selectedModelRow, loadChat, subscribeToRun],
  );

  useEffect(() => {
    if (stickToBottomRef.current && transcriptRef.current) {
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }
  }, [state.messages.length, state.streamingText]);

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
  const activeProject = state.projects.find((p) => p.id === state.activeProjectId) ?? null;
  const branchIdx = state.branches.findIndex((b) => b.id === state.activeBranchId);

  const cycleTheme = () => {
    setState((s) => ({
      ...s,
      theme: s.theme === "system" ? "dark" : s.theme === "dark" ? "light" : "system",
    }));
  };

  return (
    <div className="app-shell">
      <Sidebar
        chats={state.chats}
        projects={state.projects}
        activeChatId={state.activeChatId}
        activeProjectId={state.activeProjectId}
        open={state.sidebarOpen}
        onSelect={(id, br) => void loadChat(id, br)}
        onSelectProject={(pid) => {
          clearDeliberateModel();
          setState((s) => ({ ...s, activeProjectId: pid, activeChatId: null, activeBranchId: null, messages: [], branches: [] }));
          syncUrl(null, null, pid);
        }}
        onCreateProject={async (input) => {
          const res = await api.createProject(input);
          await refreshChats();
          const pid = String(res.project["id"]);
          setState((s) => ({ ...s, activeProjectId: pid, activeChatId: null, messages: [] }));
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
        onRename={async (chatId, title) => {
          await api.updateChat(chatId, { title });
          await refreshChats();
        }}
        onPin={async (chatId, pinned) => {
          await api.updateChat(chatId, { pinned });
          await refreshChats();
        }}
        onArchive={async (chatId, archived) => {
          await api.updateChat(chatId, { archived });
          await refreshChats();
        }}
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
          stream.cleanupRef.current?.();
          stream.cleanupRef.current = null;
          try {
            await api.logout();
          } catch {
            // ignore network errors on logout
          }
          setConnected(false);
          setState((s) => ({
            ...s,
            chats: [],
            projects: [],
            activeChatId: null,
            activeBranchId: null,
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

      <div className="main-area">
        <header className="topbar" aria-label={activeChat ? `Chat: ${activeChat.title}` : "Noesis header"}>
          <button
            className="icon-btn"
            aria-label="Toggle sidebar"
            onClick={() => setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }))}
          >
            ☰
          </button>
          <span className="topbar-brand">Noesis</span>
          {activeProject && (
            <span className="topbar-project-badge" title={activeProject.name}>
              {activeProject.icon || "📁"} {activeProject.name}
            </span>
          )}
          {activeChat && (
            <span className="topbar-chat-title" title={activeChat.title}>
              {activeChat.title}
            </span>
          )}
          {state.branches.length > 1 && state.activeChatId && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 2, fontSize: 12, flexShrink: 0 }}>
              <button
                className="icon-btn"
                aria-label="Previous branch"
                disabled={branchIdx <= 0}
                onClick={() => void loadChat(state.activeChatId!, state.branches[branchIdx - 1]!.id)}
              >
                ‹
              </button>
              <span>
                {branchIdx + 1}/{state.branches.length}
              </span>
              <button
                className="icon-btn"
                aria-label="Next branch"
                disabled={branchIdx < 0 || branchIdx >= state.branches.length - 1}
                onClick={() => void loadChat(state.activeChatId!, state.branches[branchIdx + 1]!.id)}
              >
                ›
              </button>
            </span>
          )}
          <div className="topbar-spacer" />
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
          <button
            className={`btn ghost ${state.sidePanel === "context" ? "active" : ""}`}
            style={{ fontSize: 12, padding: "4px 8px" }}
            onClick={() => setState((s) => ({ ...s, sidePanel: s.sidePanel === "context" ? null : "context" }))}
            aria-label="Toggle context panel"
          >
            Context
          </button>
          <button
            className={`btn ghost ${state.sidePanel === "documents" ? "active" : ""}`}
            style={{ fontSize: 12, padding: "4px 8px" }}
            onClick={() => setState((s) => ({ ...s, sidePanel: s.sidePanel === "documents" ? null : "documents" }))}
            aria-label="Toggle documents panel"
          >
            Docs
          </button>
          {savedImages.length > 0 && (
            <div style={{ position: "relative" }}>
              <button
                className="btn ghost"
                style={{ fontSize: 12, padding: "4px 8px" }}
                onClick={() => setShowImageHistory((v) => !v)}
                aria-expanded={showImageHistory}
              >
                My images ({savedImages.length})
              </button>
              {showImageHistory && (
                <div
                  className="popover"
                  role="dialog"
                  aria-label="My images"
                  style={{ position: "absolute", right: 0, top: 34, width: 260, maxHeight: 320, overflowY: "auto", zIndex: 80 }}
                >
                  {savedImages.map((img) => (
                    <button
                      key={img.id}
                      className="chat-item"
                      style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, textAlign: "left" }}
                      onClick={() => {
                        setShowImageHistory(false);
                        setImageWorkspace({ mode: "inspect", assetId: img.id });
                      }}
                    >
                      {img.head_revision_id && (
                        <img
                          src={`/api/v1/images/revisions/${encodeURIComponent(img.head_revision_id)}/content`}
                          alt={img.title}
                          style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 4 }}
                        />
                      )}
                      <span className="title">{img.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <button
            className="icon-btn"
            onClick={cycleTheme}
            aria-label={`Theme: ${state.theme}`}
            title={`Theme: ${state.theme} (click to switch)`}
          >
            {state.theme === "dark" ? "🌙" : state.theme === "light" ? "☀" : "◐"}
          </button>
        </header>

        {state.error && (
          <div className="error-banner" role="alert">
            {state.error}
          </div>
        )}

        <div className="workspace-split">
          <div className="workspace-chat">
            <main
              ref={transcriptRef}
              className="transcript"
              aria-label="Conversation"
              onScroll={(e) => {
                const el = e.currentTarget;
                const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
                stickToBottomRef.current = nearBottom;
                setShowJumpLatest(!nearBottom && state.messages.length > 0);
              }}
            >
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
                    projectName={activeProject?.name ?? null}
                    onExample={(t) => setDraftSeed({ text: t, seq: ++draftSeedSeq.current })}
                  />
                ) : (
                  state.messages.map((message, messageIdx) => (
                    <MessageView
                      key={message.id}
                      message={message}
                      isStreaming={message.id === state.streamingMessageId}
                      isTip={messageIdx === state.messages.length - 1}
                      streamingText={state.streamingText}
                      compareModels={models}
                      onCompare={async (userMessageId, left, right) => {
                        if (!state.activeChatId || !state.activeBranchId) return;
                        const targetMsg = state.messages.find((m) => m.id === userMessageId);
                        if (!targetMsg) return;
                        try {
                          const res = await api.compareTurn({
                            branchId: state.activeBranchId,
                            parentMessageId: targetMsg.parentId ?? null,
                            text: targetMsg.content,
                            connectionAId: left.connectionId,
                            modelAId: left.modelId,
                            connectionBId: right.connectionId,
                            modelBId: right.modelId,
                            idempotencyKey: `cmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                          });
                          const firstBranch = res.runs[0]?.branchId;
                          if (firstBranch) {
                            await loadChat(state.activeChatId, firstBranch, false);
                          }
                        } catch (err) {
                          setState((s) => ({ ...s, error: err instanceof Error ? err.message : String(err) }));
                        }
                      }}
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
                          const r = await api.regenerate(state.activeChatId, userMsg.id, `regen_${Date.now()}`, assistantId);
                          await loadChat(state.activeChatId, r.branchId);
                          subscribeToRun(r.runId, r.messageId);
                        } catch (err) {
                          setState((s) => ({ ...s, error: String(err) }));
                        }
                      }}
                      onContinue={async (assistantId) => {
                        if (!state.activeChatId) return;
                        try {
                          const r = await api.continueMessage(state.activeChatId, assistantId, `cont_${Date.now()}`, {
                            branchId: state.activeBranchId,
                            expectedHeadMessageId: assistantId,
                          });
                          await loadChat(state.activeChatId, r.branchId);
                          subscribeToRun(r.runId, r.messageId);
                        } catch (err) {
                          setState((s) => ({ ...s, error: String(err) }));
                        }
                      }}
                      onSaveAsDocument={handleSaveAsDocument}
                      onEditResend={handleEditResend}
                    />
                  ))
                )}
              </div>
              {showJumpLatest && (
                <button
                  type="button"
                  className="jump-latest-btn"
                  onClick={() => {
                    if (transcriptRef.current) {
                      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
                    }
                    stickToBottomRef.current = true;
                    setShowJumpLatest(false);
                  }}
                >
                  ↓ Jump to latest
                </button>
              )}
            </main>

            <div className="composer-bar">
              <div className="composer-inner">
                <Composer
                  onSubmit={handleSubmit}
                  onDraftChange={setLiveDraft}
                  subagentsAvailable
                  onStop={handleStop}
                  isStreaming={state.runState === "running" && state.streamingMessageId != null}
                  disabled={false}
                  chatId={state.activeChatId}
                  branchId={state.activeBranchId}
                  modelRefId={selectedModelRow?.id ?? null}
                  onAttach={handleAttach}
                  onOpenImage={(assetId) => setImageWorkspace({ mode: "inspect", assetId })}
                  onCreateImage={() => setImageWorkspace({ mode: "create", assetId: null })}
                  imageSelections={pendingImageSelections}
                  onRemoveImageSelection={(id) =>
                    setPendingImageSelections((prev) => prev.filter((s) => s.selectionId !== id))
                  }
                  pickerFiles={pickerFiles}
                  pickedSourceIds={pickedSourceIds}
                  onTogglePickedSource={togglePickedSource}
                  onOpenPicker={() => void loadPickerFiles()}
                  draftSeed={draftSeed}
                />
              </div>
            </div>
          </div>

          {state.sidePanel === "context" && (
            <ContextPanel
              chatId={state.activeChatId}
              branchId={state.activeBranchId}
              messages={state.messages}
              modelRefId={selectedModelRow?.id ?? null}
              pickedSourceIds={pickedSourceIds}
              draftText={liveDraft.text}
              draftAttachmentIds={computeEffectiveAttachmentIds(liveDraft.attachmentIds)}
              imageSelections={pendingImageSelections.map((s) => ({
                selectionId: s.selectionId,
                revisionId: s.revisionId,
                delivery: s.delivery,
              }))}
              effort={liveDraft.effort}
              detail={liveDraft.detail}
              workScope={liveDraft.workScope}
              onClose={() => setState((s) => ({ ...s, sidePanel: null }))}
              onRefreshChat={() => {
                if (state.activeChatId) void loadChat(state.activeChatId, state.activeBranchId ?? undefined, false);
              }}
            />
          )}

          {state.sidePanel === "documents" && (
            <DocumentPanel
              chatId={state.activeChatId}
              branchId={state.activeBranchId}
              projectId={state.activeProjectId}
              initialDocId={state.activeDocId}
              onClose={() => setState((s) => ({ ...s, sidePanel: null, activeDocId: null }))}
            />
          )}
        </div>
      </div>

      {state.showSettings && (
        <SettingsPanel
          onModelsChanged={() => void loadModelPicker()}
          onClose={() => {
            setState((s) => ({ ...s, showSettings: false }));
            void loadModelPicker();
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

function EmptyState({ projectName, onExample }: { projectName: string | null; onExample: (text: string) => void }) {
  const examples = [
    "Review this code for edge cases",
    "Help me rewrite this for clarity",
    "Help me plan an implementation",
  ];
  return (
    <div className="empty-state">
      <RidgeIllustration />
      <h1>{projectName ? `Project · ${projectName}` : "What are you working on?"}</h1>
      <div className="examples">
        {examples.map((ex) => (
          <button key={ex} className="example-chip" onClick={() => onExample(ex)}>
            {ex}
          </button>
        ))}
      </div>
    </div>
  );
}
