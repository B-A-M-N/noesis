import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useViewportWidth } from "./hooks/useViewportWidth.js";
import { useCommandPaletteHotkey } from "./hooks/useCommandPaletteHotkey.js";
import { useUrlNavigation } from "./hooks/useUrlNavigation.js";
import { api, ApiError, toConversationError } from "./api.js";
import type { ConversationError } from "./shared/types.js";
import type { Chat, Message } from "@noesis/contracts";
import { useRunStream, type SubagentActivityItem, type ToolActivityItem } from "./hooks/useRunStream.js";
import { useModelPicker } from "./hooks/useModelPicker.js";
import { useChatFiles } from "./hooks/useChatFiles.js";
import { useSession } from "./hooks/useSession.js";
import { useTheme, type ThemePreference } from "./hooks/useTheme.js";
import { useConversationNavigation } from "./features/conversations/useConversationNavigation.js";
import { useUrlSync } from "./features/conversations/useChatLifecycle.js";
import { useTurnActions } from "./features/conversations/useTurnActions.js";
import { useImageWorkspace } from "./features/images/useImageWorkspace.js";
import { ConversationView } from "./features/conversations/ConversationView.js";
import { SettingsPanel } from "./features/settings/SettingsPanel.js";
import { sectionFromLegacyTab, type SettingsSection } from "./features/settings/types.js";
import { Sidebar, type ProjectSummary } from "./components/Sidebar.js";
import { SetupScreen } from "./components/SetupScreen.js";
import { ConnectModelScreen } from "./components/ConnectModelScreen.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { useLayoutPrefs } from "./workspace/useLayoutPrefs.js";
import { WorkspaceDivider } from "./workspace/WorkspaceDivider.js";
import { LayoutMenu } from "./workspace/LayoutMenu.js";
import { HeaderOverflow } from "./workspace/HeaderOverflow.js";
import type { LayoutPrefs } from "./workspace/layoutPrefs.js";

const LazyImageWorkspace = lazy(() => import("./components/images/ImageWorkspace.js"));

interface BranchRow {
  id: string;
  parent_id: string | null;
  head_message_id: string | null;
}

interface AppState {
  bootstrapped: boolean;
  /** P1 §5.1: true only after the authenticated session probe resolved. The
   * workspace never mounts on a pending protected response. */
  sessionResolved: boolean;
  chats: Chat[];
  projects: ProjectSummary[];
  activeProjectId: string | null;
  activeChatId: string | null;
  activeBranchId: string | null;
  activeBranchModelRefId: string | null;
  branches: BranchRow[];
  messages: Message[];
  /** Search-hit anchor: present while viewing an older neighborhood (§search-send). */
  anchorMessageId: string | null;
  /** Bounded-history backfill (§G): more older ancestors exist; fetchable from oldestMessageId. */
  historyTruncated: boolean;
  /** Mirrors loadingOlderRef: a ref mutation does not re-render, so the
   * "Loading older…" indicator never appeared without this. */
  loadingOlder: boolean;
  oldestMessageId: string | null;
  /** §R10: newest fetched row; the forward-fill cursor for Show newer. */
  newestFetchedId: string | null;
  streamingMessageId: string | null;
  streamingText: string;
  activeRunId: string | null;
  /** The most recent run observed on the active chat (subscribe OR terminal);
   * survives run completion so the Context panel's behavioral-policy card
   * stays inspectable after the run finishes. Cleared on chat switch. */
  lastRunId: string | null;
  runState: string;
  runStateVersion: number;
  subagentActivity: SubagentActivityItem[];
  toolActivity: ToolActivityItem[];
  stageInProgress: string | null;
  lastStageFailed: string | null;
  streamDisconnected: boolean;
  error: ConversationError | null;
  fallbackNotice: { runId: string; explanation: string } | null;
  showSettings: boolean;
  /** P1 §3.1 + audit phase 1: section the settings panel opens on (null = overview). */
  settingsInitialTab: SettingsSection | null;
  sidePanel: null | "context" | "documents" | "decisions";
  activeDocId: string | null;
  sidebarOpen: boolean;
}

/**
 * Application composition only. Session/theme/owner-preference state lives in
 * `useSession`/`useTheme`, the image journey in `features/images`,
 * draft/turn behavior in `features/composer` and `features/conversations`,
 * and stream reconciliation in `hooks/useRunStream`. Each feature owns its
 * internal behavior; this shell wires them through narrow callbacks.
 */
export default function App() {
  const layout = useLayoutPrefs();
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const [headerOverflowOpen, setHeaderOverflowOpen] = useState(false);
  const [state, setState] = useState<AppState>({
    bootstrapped: false,
    sessionResolved: false,
    chats: [],
    projects: [],
    activeProjectId: null,
    activeChatId: null,
    activeBranchId: null,
    activeBranchModelRefId: null,
    branches: [],
    messages: [],
    anchorMessageId: null,
    historyTruncated: false,
    loadingOlder: false,
    oldestMessageId: null,
    newestFetchedId: null,
    streamingMessageId: null,
    streamingText: "",
    activeRunId: null,
    lastRunId: null,
    runState: "idle",
    runStateVersion: 0,
    subagentActivity: [],
    toolActivity: [],
    stageInProgress: null,
    lastStageFailed: null,
    streamDisconnected: false,
    error: null,
    fallbackNotice: null,
    showSettings: false,
    sidePanel: null,
    activeDocId: null,
    sidebarOpen: false,
    settingsInitialTab: null,
  });

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [draftSeed, setDraftSeed] = useState<{ text: string; seq: number } | null>(null);
  const draftSeedSeq = useRef(0);
  // Workspace shell sizing (§3, §5): drag writes CSS custom properties
  // directly through this ref (no React re-render per pointer move);
  // React preference state commits once at release via layout.update.
  const shellVarsRef = useRef<HTMLDivElement>(null);
  // Transient responsive overrides (NOT persisted): pane clamp + auto rail.
  const availableWidth = useViewportWidth();
  const paneOpen = state.sidePanel !== null;
  const CHAT_MIN = 520;
  const NAV_RAIL_WIDTH = 56;
  // Transient auto-rail: fold navigation when a pane is open and the
  // viewport cannot fit nav + pane + minimum chat (evaluated with the REAL
  // nav width, not the rail).
  const autoRail = paneOpen && !layout.prefs.navCollapsed && availableWidth < layout.prefs.navWidth + 300 + CHAT_MIN;
  // P1 §4 (solver): deduct the ACTUAL effective nav width (rail when
  // collapsed/auto-rail, else the saved navWidth). The divider occupies
  // ZERO net space (12px rule with −6px margins each side), so no extra
  // separator deduction is needed. The old fixed "- NAV_RAIL_WIDTH - 24"
  // always deducted the rail even with a 244–340px nav, leaving chat below
  // the declared 520 minimum at 1280/1100px.
  const effectiveNavWidth = layout.prefs.navCollapsed || autoRail ? NAV_RAIL_WIDTH : layout.prefs.navWidth;
  const paneMax = Math.max(300, Math.min(880, availableWidth - effectiveNavWidth - CHAT_MIN));
  // §2 expand/restore: grow to the maximum safe width, then restore the
  // prior width. Transient state; the preferred width is untouched.
  const [paneExpanded, setPaneExpanded] = useState(false);
  const commitPaneWidth = useCallback(
    (px: number, reset: boolean) => {
      setPaneExpanded(false);
      layout.update(reset ? { paneWidth: 420 } : { paneWidth: px });
    },
    [layout],
  );
  const paneClamp = paneExpanded ? paneMax : Math.min(layout.prefs.paneWidth, paneMax);
  // Publish committed preference changes as CSS custom properties. Drag
  // does NOT go through here (WorkspaceDivider writes vars directly).
  // On fresh boot App may render an early-return screen (Connect/setup)
  // before .app-shell exists; publishShell runs via a callback ref when the
  // shell actually mounts, so prefs always land on the live element.
  const shellLatest = { prefs: layout.prefs, paneClamp, autoRail };
  const publishShell = useCallback((el: HTMLDivElement | null) => {
    shellVarsRef.current = el;
    if (!el) return;
    const { prefs, paneClamp: clamp, autoRail: rail } = shellLatest;
    const nav = prefs.navCollapsed || rail ? NAV_RAIL_WIDTH : prefs.navWidth;
    el.style.setProperty("--ws-nav-width", `${nav}px`);
    el.style.setProperty("--ws-pane-width", `${clamp}px`);
    el.style.setProperty("--reading-max", prefs.readingWidth === 0 ? "100%" : `${prefs.readingWidth}px`);
    el.style.setProperty("--ws-text-size", `${prefs.textSize}px`);
  }, [layout.prefs, paneClamp, autoRail]);
  // Re-publish when committed prefs change while the shell is mounted.
  useEffect(() => {
    publishShell(shellVarsRef.current);
  }, [publishShell]);
  // H: set while App is creating a NEW chat for this composer (+ New chat,
  // temp chat). The composer's unsent draft survives the transition into
  // that chat; opening an EXISTING chat never adopts fresh-screen text.
  const composerOwnedChatRef = useRef(false);

  const stateRef = useRef(state);
  stateRef.current = state;
  const lazyChatRef = useRef<{ chatId: string; branchId: string | null } | null>(null);
  // §search-send: the branch's authoritative head from the most recent read
  // (headMessageId + branch identity), kept in a ref so submissions use the
  // REAL head even when the visible page is an older search-hit anchor.
  // Cleared when the read's branch differs from the active one.
  const headRef = useRef<{ branchId: string | null; headMessageId: string | null }>({ branchId: null, headMessageId: null });
  // Backfill in-flight flag (ref, not state: re-render comes from prepended messages).
  const loadingOlderRef = useRef(false);
  const loadingNewerRef = useRef(false);
  /**
   * §R10: forward fill — fetch the bounded page after newestFetchedId and
   * append. Guarded by navigation identity, exactly like loadOlder, so a
   * branch switch during the fetch cannot mix rows. The forward cursor
   * never crosses the live streaming row (the stream owns the head).
   */
  const loadNewer = useCallback(async () => {
    const s = stateRef.current;
    const chatId = s.activeChatId;
    const branchId = s.activeBranchId;
    const newest = s.newestFetchedId;
    if (!chatId || !branchId || !newest || loadingNewerRef.current) return;
    if (s.streamingMessageId) return; // live stream owns the head
    loadingNewerRef.current = true;
    try {
      const res = await api.getNewerMessages(chatId, branchId, newest);
      if (stateRef.current.activeChatId !== chatId || stateRef.current.activeBranchId !== branchId) return;
      setState((prev) => {
        if (prev.activeChatId !== chatId || prev.activeBranchId !== branchId) return prev;
        const known = new Set(prev.messages.map((m) => m.id));
        const fresh = res.messages.filter((m) => !known.has(m.id));
        return {
          ...prev,
          messages: [...prev.messages, ...fresh],
          newestFetchedId: fresh.length > 0 ? fresh[fresh.length - 1]!.id : res.newestMessageId ?? prev.newestFetchedId,
        };
      });
    } catch (err) {
      setState((prev) => (prev.activeChatId === chatId ? { ...prev, error: toConversationError(err, "load_chat") } : prev));
    } finally {
      loadingNewerRef.current = false;
    }
  }, []);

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

  const session = useSession();
  const { connected, setConnected, bootstrap, resolveSessionState, connectDismissed, dismissConnectScreen, reopenConnectScreen, ownerSubagentsDefault, ownerDefaultEffort, ownerDefaultDetail, ownerDefaultProfile, ownerSendOnEnter, ownerTheme, loadOwnerSettings } = session;
  // Theme: the hook adopts the SERVER value when owner settings load
  // (hydration, no write-back); localStorage stays the offline cache.
  // There is no shadowed `ownerTheme ?? localTheme` — that froze the toggle
  // label because ownerTheme never updates on cycle until reload. Hooks
  // stay in order: useSession resolves before useTheme here.
  const { theme, cycleTheme } = useTheme(ownerTheme as ThemePreference | null, loadOwnerSettings);

  const selectedProject = state.projects.find((p) => p.id === state.activeProjectId) ?? null;
  const activeProjectDefaultModelRefId =
    (selectedProject as (ProjectSummary & { default_model_ref_id?: string | null; defaultModelRefId?: string | null }) | null)
      ?.default_model_ref_id
    ?? (selectedProject as (ProjectSummary & { defaultModelRefId?: string | null }) | null)?.defaultModelRefId
    ?? null;

  const {
    discoveryReady,
    discoveryFailed,
    refreshError,
    hasConnection,
    models,
    selectedModelId,
    selectedModelRow,
    connectionNameById,
    selectModel,
    clearDeliberateModel,
    loadModelPicker,
    getDeliberateModelId,
  } = useModelPicker(activeProjectDefaultModelRefId, state.activeBranchModelRefId, () => setConnected(false));

  const {
    pickerFiles,
    pickedSourceIds,
    loadPickerFiles,
    togglePickedSource,
    clearPickedSources,
    handleAttach,
  } = useChatFiles(state.activeChatId);

  const { syncUrl, readUrl } = useUrlSync();

  const images = useImageWorkspace({
    activeProjectId: state.activeProjectId,
    activeChatId: state.activeChatId,
    activeBranchId: state.activeBranchId,
    connected,
  });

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
          // Keep the authoritative head current after each terminal (§search-send):
          // the branch head advanced with the just-finished reply, and the next
          // submission must expect THAT head, not the one before the run.
          headRef.current = { branchId: resolvedBranch, headMessageId: res.headMessageId ?? null };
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
    async (chatId: string, branchId?: string, pushUrl = true, token = nav.capture(), aroundMessageId?: string) => {
      // H: a load NOT preceded by composer-owned creation is a navigation to
      // an EXISTING chat — the fresh-screen draft must not leak into it.
      if (!composerOwnedChatRef.current) composerOwnedChatRef.current = false;
      // §2: navigation (the caller's `begin()`) and loading are separate. A
      // user-intent load carries the originating token and must re-verify it
      // after every await before touching visible state. A lower-level load
      // never allocates a token on completion.
      try {
        const params = new URLSearchParams();
        if (branchId) params.set("branchId", branchId);
        if (aroundMessageId) params.set("aroundMessageId", aroundMessageId);
        const qs = params.toString();
        const res = await api.getChat(qs ? `${chatId}?${qs}` : chatId);
        if (!nav.isCurrent(token)) return;
        // Only a still-current load may detach streams or touch the lazy draft.
        streamCleanup.current?.();
        streamCleanup.current = null;
        clearPickedSources();
        lazyChatRef.current = null;
        const resolvedBranch = res.activeBranchId ?? res.branches[0]?.id ?? null;
        const resolvedProjectId = res.chat.projectId ?? null;
        const chatChanged = stateRef.current.activeChatId !== chatId;
        const branchChanged = stateRef.current.activeBranchId !== (res.activeBranchId ?? res.branches[0]?.id ?? null);
        // Model-precedence reset (§6.1). The picker is cleared only when a
        // RECORDED branch model exists to take over — clearing without one
        // made the picker fall back to the connection's first enabled model
        // (often a stale catalog row whose provider is gone), silently
        // sending the turn to the wrong destination.
        // 1. Different CHAT with a recorded branch model: the branch's
        //    model is per-branch truth for a conversation opened fresh.
        // 2. Different BRANCH in the same chat: each branch records its
        //    own model; switching branches must follow it.
        // 3. Same chat+branch, or no recorded model (brand-new chat):
        //    keep the user's current selection — there is nothing to
        //    restore it to, and a deliberate pick is still the newest
        //    intent.
        if (res.branchModelRefId && (chatChanged || branchChanged)) {
          clearDeliberateModel();
        }
        // Track the authoritative head for submissions (§search-send): the
        // branch's real head from THIS read, independent of the visible page.
        headRef.current = { branchId: resolvedBranch, headMessageId: res.headMessageId ?? null };
        setState((s) => !nav.isCurrent(token) ? s : ({
          ...s,
          activeProjectId: resolvedProjectId,
          activeChatId: chatId,
          activeBranchId: resolvedBranch,
          activeBranchModelRefId: res.branchModelRefId ?? null,
          branches: res.branches,
          messages: res.messages,
          anchorMessageId: res.anchorMessageId ?? null,
          historyTruncated: res.historyTruncated ?? false,
          oldestMessageId: res.oldestMessageId ?? res.messages[0]?.id ?? null,
          newestFetchedId: res.newestMessageId ?? res.messages[res.messages.length - 1]?.id ?? null,
          streamingMessageId: res.activeRun?.messageId ?? null,
          streamingText: "",
          activeRunId: res.activeRun?.runId ?? null,
          lastRunId: res.lastRunId ?? res.activeRun?.runId ?? null,
          // Honest run state: a paused run keeps its activeRun row (state
          // NOT in the terminal set) — map it through instead of showing a
          // paused run as running/idle.
          runState: res.activeRun ? (res.activeRun.state === "paused" ? "paused" : "running") : "idle",
          runStateVersion: res.activeRun?.stateVersion ?? 0,
          subagentActivity: [],
    toolActivity: [],
    stageInProgress: null,
    lastStageFailed: null,
          error: null,
          fallbackNotice: null,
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
        // Retain the current view if the new GET failed (§2.2): only a current
        // token may surface the error.
        if (!nav.isCurrent(token)) return;
        setState((s) => (nav.isCurrent(token) ? { ...s, error: toConversationError(err, "load_chat") } : s));
      }
    },
    [clearDeliberateModel, clearPickedSources, nav, streamCleanup, subscribeToRun, syncUrl],
  );

  /**
   * User-intent load: begins a foreground navigation, so any earlier
   * in-flight continuation becomes non-current the moment the user acts.
   */
  const loadChatForUser = useCallback(
    (chatId: string, branchId?: string, pushUrl = true, aroundMessageId?: string) => {
      const token = nav.begin();
      void loadChat(chatId, branchId, pushUrl, token, aroundMessageId);
    },
    [loadChat, nav],
  );
  /**
   * Bounded-history backfill (§G): prepend the page ENDING just before the
   * current oldest visible message. In-flight reads are serialized (ref flag)
   * so a double click cannot duplicate rows; the branch-checked read cannot
   * mix rows from another conversation.
   */
  const loadOlder = useCallback(async () => {
    const s = stateRef.current;
    const chatId = s.activeChatId;
    const branchId = s.activeBranchId;
    const oldest = s.oldestMessageId;
    if (!chatId || !branchId || !oldest || loadingOlderRef.current) return;
    loadingOlderRef.current = true;
    setState((prev) => (prev.activeChatId === chatId ? { ...prev, loadingOlder: true } : prev));
    try {
      const res = await api.getOlderMessages(chatId, branchId, oldest);
      if (stateRef.current.activeChatId !== chatId || stateRef.current.activeBranchId !== branchId) return;
      setState((prev) => {
        if (prev.activeChatId !== chatId || prev.activeBranchId !== branchId) return prev;
        const known = new Set(prev.messages.map((m) => m.id));
        const fresh = res.messages.filter((m) => !known.has(m.id));
        return {
          ...prev,
          messages: [...fresh, ...prev.messages],
          historyTruncated: res.historyTruncated ?? false,
          oldestMessageId: fresh.length > 0 ? fresh[0]!.id : res.oldestMessageId ?? prev.oldestMessageId,
        };
      });
    } catch (err) {
      setState((prev) => (prev.activeChatId === chatId ? { ...prev, error: toConversationError(err, "load_chat") } : prev));
    } finally {
      loadingOlderRef.current = false;
      setState((prev) => ({ ...prev, loadingOlder: false }));
    }
  }, []);

  useEffect(() => {
    // P1 §5.1 (session transition): health first (installation status), then
    // the authenticated session probe. Chat loaders and picker/settings
    // loads start ONLY after an authenticated probe — a pending protected
    // response can never render the workspace (or a composer) unauthenticated.
    void bootstrap()
      .then((bootstrapped) => {
        if (!bootstrapped) return "setup" as const;
        setState((s) => ({ ...s, bootstrapped: true }));
        return resolveSessionState();
      })
      .then((sessionState) => {
        if (sessionState !== "authenticated") return;
        setState((s) => ({ ...s, sessionResolved: true }));
        void refreshChats();
        void loadModelPicker();
        void loadOwnerSettings();
        const { project, chat, branch } = readUrl();
        if (project) setState((s) => ({ ...s, activeProjectId: project }));
        if (chat) {
          // Background bootstrap load: capture the current token so a user
          // navigation landing during bootstrap is never clobbered by this
          // late publish (§2.2 — background loads never claim navigation).
          const bootstrapToken = nav.capture();
          void loadChat(chat, branch ?? undefined, false, bootstrapToken);
        }
      });
    // Run once: bootstrap is stable and these loaders are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useUrlNavigation({
    readUrl,
    nav,
    loadChat,
    streamCleanup,
    setActiveProjectId: (project) => setState((s) => ({ ...s, activeProjectId: project })),
    clearActiveChat: () =>
      setState((s) => ({ ...s, activeChatId: null, activeBranchId: null, activeBranchModelRefId: null, branches: [], messages: [] })),
  });

  useEffect(() => {
    // Queued and paused runs still own the stream. Reloading here would
    // resubscribe from sequence zero on every replayed pause event.
    if (!["completed", "partial", "cancelled", "failed"].includes(state.runState)) return;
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

  useCommandPaletteHotkey(setPaletteOpen);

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
    branchHeadMessageId:
      state.activeBranchId != null && headRef.current.branchId === state.activeBranchId
        ? headRef.current.headMessageId
        : null,
    recordBranchHead: useCallback((branchId: string | null, headMessageId: string | null) => {
      headRef.current = { branchId, headMessageId };
    }, []),
    hasConnection,
    selectedModelRow,
    pickedSourceIds,
    pendingImageSelections: images.pendingImageSelections,
    computeEffectiveAttachmentIds: images.computeEffectiveAttachmentIds,
    clearPendingImageSelections: images.clearPendingImageSelections,
    lazyChatRef,
    composerOwnedChatRef,
    getActiveRunId: useCallback(() => stateRef.current.activeRunId, []),
    getStreamingMessageId: useCallback(() => stateRef.current.streamingMessageId, []),
    nav,
    syncUrl,
    loadChat,
    refreshChats,
    subscribeToRun,
    patchState,
  });

  const handleNewChat = useCallback(
    async (temporary = false, projectId: string | null = null) => {
      const token = nav.begin();
      try {
        composerOwnedChatRef.current = true;
        const res = await api.createChat("New chat", temporary, temporary ? null : projectId);
        if (!nav.isCurrent(token)) return;
        await refreshChats();
        if (!nav.isCurrent(token)) return;
        // A NEW chat has no branch history — no branchModelRefId will ever
        // clear a deliberate pick from the previous conversation. But
        // clearing here unconditionally also killed a pick the user made
        // for THIS new conversation (the picker selection in the composer
        // precedes the first send). The project default still applies via
        // precedence when nothing is picked; keep the user's pick.
        await loadChat(res.chat.id, undefined, true, token);
      } catch (err) {
        if (!nav.isCurrent(token)) return;
        setState((s) => ({ ...s, error: toConversationError(err, "new_chat") }));
      }
    },
    [nav, refreshChats, loadChat],
  );

  const handleDeleteChat = useCallback(
    async (chatId: string) => {
      const token = nav.begin();
      try {
        await api.deleteChat(chatId);
        if (!nav.isCurrent(token)) {
          // The deleted chat was not the user's focus anymore; still refresh the list.
          setState((s) => ({ ...s, chats: s.chats.filter((c) => c.id !== chatId) }));
          return;
        }
        // §2.5: no side effects inside the state updater (React may defer or
        // replay it). Read committed identity from stateRef instead.
        const wasActive = stateRef.current.activeChatId === chatId;
        setState((s) => ({
            ...s,
            chats: s.chats.filter((c) => c.id !== chatId),
            // Clear the deleted chat only if still selected; preserve another chat chosen during deletion.
            activeChatId: wasActive ? null : s.activeChatId,
            activeBranchId: wasActive ? null : s.activeBranchId,
            activeBranchModelRefId: wasActive ? null : s.activeBranchModelRefId,
            branches: wasActive ? [] : s.branches,
            messages: wasActive ? [] : s.messages,
            streamingMessageId: wasActive ? null : s.streamingMessageId,
            streamingText: wasActive ? "" : s.streamingText,
            activeRunId: wasActive ? null : s.activeRunId,
            lastRunId: wasActive ? null : s.lastRunId,
            runState: wasActive ? "idle" : s.runState,
            subagentActivity: wasActive ? [] : s.subagentActivity,
        }));
        if (wasActive) {
          // Detach any stream still running for the deleted chat and replace the
          // stale URL with the project (or home) location — no new history entry.
          streamCleanup.current?.();
          streamCleanup.current = null;
          const pid = stateRef.current.activeProjectId;
          syncUrl(null, null, pid, false);
        }
      } catch (err) {
        if (!nav.isCurrent(token)) return;
        setState((s) => ({ ...s, error: toConversationError(err, "delete_chat") }));
      }
    },
    [nav, streamCleanup, syncUrl],
  );

  const clearWorkspaceForViewSwitch = useCallback((nextProjectId: string | null) => {
    nav.begin();
    streamCleanup.current?.();
    streamCleanup.current = null;
    clearPickedSources();
    lazyChatRef.current = null;
    setState((s) => ({
      ...s,
      activeProjectId: nextProjectId,
      activeChatId: null,
      activeBranchId: null,
      activeBranchModelRefId: null,
      branches: [],
      messages: [],
      streamingMessageId: null,
      streamingText: "",
      activeRunId: null,
      lastRunId: null,
      runState: "idle",
      subagentActivity: [],
    toolActivity: [],
    stageInProgress: null,
    lastStageFailed: null,
    }));
  }, [clearPickedSources, nav, streamCleanup]);

  if (connected === null) {
    return (
      <div className="empty-state">
        <p>Connecting…</p>
      </div>
    );
  }
  if (!state.bootstrapped) return <SetupScreen onDone={() => window.location.reload()} />;
  if (connected === false) return <SetupScreen onDone={() => window.location.reload()} loginOnly />;
  // P1 §5.1: the workspace mounts only after the session probe resolved —
  // a pending protected response can never render an unauthenticated composer.
  if (!state.sessionResolved) {
    return (
      <div className="empty-state">
        <p>Connecting…</p>
      </div>
    );
  }
  // Release review P0 (first-run readiness): onboarding must only appear once
  // discovery RESOLVED. A failed discovery is not "zero connections" — show
  // the retry surface instead of a misleading onboarding screen.
  if (discoveryFailed) {
    return (
      <div className="empty-state">
        <p>Could not load models from the server.</p>
        <button className="primary" onClick={() => void loadModelPicker()}>
          Retry
        </button>
      </div>
    );
  }
  // Never render the workspace before the first discovery resolves: a
  // pending catalog is not an empty one, and exposing the composer early is
  // the "Connect a model" flash the browser run captured.
  if (!discoveryReady) {
    return (
      <div className="empty-state">
        <p>Connecting…</p>
      </div>
    );
  }
  if (discoveryReady && !hasConnection && !connectDismissed) {
    return (
      <ConnectModelScreen
        onDone={() => {
          reopenConnectScreen();
          void loadModelPicker();
          void refreshChats();
        }}
        onSkip={dismissConnectScreen}
      />
    );
  }

  const activeChat = state.chats.find((c) => c.id === state.activeChatId);
  const activeProject = state.projects.find((p) => p.id === state.activeProjectId) ?? null;

  const overlayMode = paneOpen && availableWidth < NAV_RAIL_WIDTH + 300 + CHAT_MIN;
  const navDividerMin = 200;
  const navDividerMax = Math.min(340, Math.max(navDividerMin, availableWidth - 640));

  return (
    <div
      ref={publishShell}
      className={`app-shell${autoRail ? " ws-auto-rail" : ""}`}
      data-pane-overlay={overlayMode ? "true" : undefined}
    >
      {/* A failed refresh after the catalog resolved must never unmount the
          workspace the user is working in. Surface it as a dismissible
          notice; the existing catalog stays usable. */}
      {refreshError && (
        <div className="error-banner" role="status">
          {refreshError}{" "}
          <button className="link-btn" onClick={() => void loadModelPicker()}>
            Retry
          </button>
        </div>
      )}
      <Sidebar
        chats={state.chats}
        projects={state.projects}
        activeChatId={state.activeChatId}
        activeProjectId={state.activeProjectId}
        open={state.sidebarOpen}
        onSelect={(chatId, branchId, messageId) => loadChatForUser(chatId, branchId, true, messageId)}
        onSelectProject={(pid) => {
          clearWorkspaceForViewSwitch(pid);
          syncUrl(null, null, pid);
        }}
        onCreateProject={async (input) => {
          // §2.4: project creation navigates only if still current; a user
          // selection made while the POST is in flight keeps the view.
          const token = nav.begin();
          const res = await api.createProject(input);
          if (!nav.isCurrent(token)) return;
          await refreshChats();
          if (!nav.isCurrent(token)) return;
          const pid = String(res.project["id"]);
          clearWorkspaceForViewSwitch(pid);
          syncUrl(null, null, pid);
        }}
        onArchiveProject={async (pid, archived) => {
          await api.updateProject(pid, { archived });
          if (stateRef.current.activeProjectId === pid) {
            setState((s) => ({ ...s, activeProjectId: null }));
            syncUrl(stateRef.current.activeChatId, stateRef.current.activeBranchId, null);
          }
          await refreshChats();
        }}
        onDeleteProject={async (pid) => {
          await api.deleteProject(pid, false);
          if (stateRef.current.activeProjectId === pid) {
            setState((s) => ({ ...s, activeProjectId: null }));
            syncUrl(stateRef.current.activeChatId, stateRef.current.activeBranchId, null);
          }
          await refreshChats();
        }}
        onProjectsChanged={() => void refreshChats()}
        onNew={handleNewChat}
        onRename={async (chatId, title) => { await api.updateChat(chatId, { title }); await refreshChats(); }}
        onPin={async (chatId, pinned) => { await api.updateChat(chatId, { pinned }); await refreshChats(); }}
        onArchive={async (chatId, archived) => { await api.updateChat(chatId, { archived }); await refreshChats(); }}
        onMoveChatToProject={async (chatId, projectId) => {
          const token = nav.capture();
          await api.updateChat(chatId, { projectId });
          await refreshChats();
          const view = stateRef.current;
          if (nav.isCurrent(token) && view.activeChatId === chatId) {
            setState((s) => nav.isCurrent(token) && s.activeChatId === chatId
              ? { ...s, activeProjectId: projectId }
              : s);
            syncUrl(chatId, view.activeBranchId, projectId);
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
        onExportChatMarkdown={async (chatId) => {
          const md = await api.exportChatMarkdown(chatId);
          const blob = new Blob([md as unknown as string], { type: "text/markdown" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = `noesis-chat-${chatId}.md`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
        }}
        onImportChat={async (payload) => {
          // §2.4: do not take a fresh token after import resolves — reuse the
          // one captured at act time so a later selection keeps the view.
          const token = nav.begin();
          composerOwnedChatRef.current = true;
          const res = await api.importChat(payload);
          if (!nav.isCurrent(token)) return;
          await refreshChats();
          if (!nav.isCurrent(token)) return;
          void loadChat(res.chat.id, undefined, true, token);
        }}
        onDelete={handleDeleteChat}
        onOpenSettings={() => setState((s) => ({ ...s, showSettings: true }))}
        onLogout={async () => {
          nav.begin();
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
            lastRunId: null,
            showSettings: false,
            settingsInitialTab: null,
            sidePanel: null,
          }));
        }}
        collapsed={layout.prefs.navCollapsed}
        onCollapsedChange={(collapsed) => layout.update({ navCollapsed: collapsed })}
        onClose={() => setState((s) => ({ ...s, sidebarOpen: false }))}
      />
      {/* P1 §4: the navigation separator sits AFTER Sidebar and BEFORE the
        main area — its center aligns with the sidebar edge. Hidden in rail
        and drawer modes where resizing does not apply. */}
      {!(layout.prefs.navCollapsed || autoRail || state.sidebarOpen) && (
        <WorkspaceDivider
          label="Navigation width"
          value={layout.prefs.navWidth}
          min={navDividerMin}
          max={Math.max(navDividerMin + 20, navDividerMax)}
          ruleSide="left"
          onResize={(px) => {
            const el = shellVarsRef.current;
            if (el) el.style.setProperty("--ws-nav-width", `${px}px`);
          }}
          onCommit={(px) => layout.update({ navWidth: px, navCollapsed: false })}
          onCancel={(startPx) => {
            const el = shellVarsRef.current;
            if (el) el.style.setProperty("--ws-nav-width", `${startPx}px`);
          }}
          onReset={() => layout.update({ navWidth: 244, navCollapsed: false })}
        />
      )}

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
        stageInProgress={state.stageInProgress}
        lastStageFailed={state.lastStageFailed}
        streamDisconnected={state.streamDisconnected}
        subagentActivity={state.subagentActivity}
        toolActivity={state.toolActivity}
        error={state.error}
        fallbackNotice={state.fallbackNotice}
        sidePanel={state.sidePanel}
        activeDocId={state.activeDocId}
        theme={theme}
        hasConnection={hasConnection}
        models={models}
        selectedModelId={selectedModelId}
        selectedModelRow={selectedModelRow}
        connectionNameById={connectionNameById}
        savedImages={images.savedImages}
        ownerSubagentsDefault={ownerSubagentsDefault}
        ownerDefaultEffort={ownerDefaultEffort}
        ownerDefaultDetail={ownerDefaultDetail}
        ownerDefaultProfile={ownerDefaultProfile}
        ownerSendOnEnter={ownerSendOnEnter}
        activeRunId={state.activeRunId}
        inspectRunId={state.activeRunId ?? state.lastRunId}
        pendingImageSelections={images.pendingImageSelections}
        computeEffectiveAttachmentIds={images.computeEffectiveAttachmentIds}
        pickerFiles={pickerFiles}
        pickedSourceIds={pickedSourceIds}
        draftSeed={draftSeed}
        layoutPrefs={layout.prefs}
        onUpdateLayout={layout.update}
        onResetLayout={layout.reset}
        layoutMenuOpen={layoutMenuOpen}
        onLayoutMenuToggle={setLayoutMenuOpen}
        paneExpanded={paneExpanded}
        onPaneExpandToggle={setPaneExpanded}
        paneMaxWidth={paneMax}
        paneWidth={paneClamp}
        paneMinWidth={300}
        onPaneWidthCommit={commitPaneWidth}
        shellVarsRef={shellVarsRef}
        sidebarDrawerOpen={state.sidebarOpen}
        headerOverflowOpen={headerOverflowOpen}
        onHeaderOverflowToggle={setHeaderOverflowOpen}
        onToggleSidebar={() => setState((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }))}
        onSelectModel={selectModel}
        onDismissFallbackNotice={() => setState((s) => (s.fallbackNotice ? { ...s, fallbackNotice: null } : s))}
        onToggleSidePanel={(panel) => setState((s) => ({ ...s, sidePanel: s.sidePanel === panel ? null : panel }))}
        onCloseSidePanel={() => setState((s) => ({ ...s, sidePanel: null, activeDocId: null }))}
        onCycleTheme={cycleTheme}
        onLoadChat={(chatId, branchId) => loadChat(chatId, branchId, true, nav.begin())}
        onRefreshChat={(chatId, branchId) => loadChat(chatId, branchId, false, nav.capture())}
        onOpenImage={images.openImage}
        onCreateImage={images.openCreateImage}
        onRemoveImageSelection={(id) => images.setPendingImageSelections((prev) => prev.filter((s) => s.selectionId !== id))}
        onTogglePickedSource={togglePickedSource}
        onOpenPicker={() => void loadPickerFiles()}
        onAttach={handleAttach}
        onExampleSeed={(t) => setDraftSeed({ text: t, seq: ++draftSeedSeq.current })}
        onOpenMcpSettings={() => setState((s) => ({ ...s, showSettings: true, settingsInitialTab: "mcp" }))}
        onSubmit={actions.handleSubmit}
        adoptNextBranchRef={composerOwnedChatRef}
        onStop={actions.handleStop}
        onPauseRun={() => void actions.handlePauseRun()}
        onResumeRun={() => void actions.handleResumeRun()}
        onSteerRun={(text) => void actions.handleSteerRun(text)}
        onCancelChild={(cid) => void actions.handleCancelChild(cid)}
        onCompare={actions.handleCompare}
        onBranch={actions.handleBranch}
        onFork={actions.handleFork}
        onRegenerate={actions.handleRegenerate}
        onContinue={actions.handleContinue}
        onSaveAsDocument={actions.handleSaveAsDocument}
        onEditResend={actions.handleEditResend}
        onDeleteMessage={(userMessageId) => {
          if (!state.activeChatId || !state.activeBranchId) return;
          if (!window.confirm("Delete this exchange (prompt + reply)? Runs and accounting history are kept.")) return;
          void (async () => {
            try {
              await api.deleteMessage(state.activeChatId!, userMessageId, state.activeBranchId!);
              await loadChat(state.activeChatId!, state.activeBranchId ?? undefined, false);
            } catch (err) {
              setState((s) => ({ ...s, error: toConversationError(err, "delete_message") }));
            }
          })();
        }}
        historyTruncated={state.historyTruncated}
        loadingOlder={state.loadingOlder}
        onLoadOlder={() => loadOlder()}
        newestFetchedId={state.newestFetchedId}
        onLoadNewer={() => loadNewer()}
      />

      {state.showSettings && (
        <SettingsPanel
          onOpenChat={(cid, bid) => {
            setState((s) => ({ ...s, showSettings: false, settingsInitialTab: null }));
            void loadChatForUser(cid, bid);
          }}
          initialTab={sectionFromLegacyTab(state.settingsInitialTab)}
          autoOpenMcpDialog={state.settingsInitialTab === "mcp"}
          onModelsChanged={() => void loadModelPicker()}
          onSettingsChanged={() => void loadOwnerSettings()}
          onClose={() => {
            setState((s) => ({ ...s, showSettings: false, settingsInitialTab: null }));
            void loadModelPicker();
            void loadOwnerSettings();
          }}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onSelectSearchResult={(chatId, branchId, messageId) => loadChatForUser(chatId, branchId, true, messageId)}
        actions={[
          { id: "new-chat", label: "+ New chat", keywords: "create start conversation", run: () => void handleNewChat(false, state.activeProjectId) },
          { id: "temp-chat", label: "⏱ Temp chat", keywords: "temporary private ephemeral", run: () => void handleNewChat(true, null) },
          { id: "context", label: "Toggle Context", keywords: "inspector tokens preview", run: () => setState((s) => ({ ...s, sidePanel: s.sidePanel === "context" ? null : "context" })) },
          { id: "docs", label: "Toggle Docs", keywords: "documents deliverables", run: () => setState((s) => ({ ...s, sidePanel: s.sidePanel === "documents" ? null : "documents" })) },
          { id: "create-image", label: "🖼 Create image", keywords: "generate draw picture", run: images.openCreateImage },
          { id: "settings", label: "Settings", keywords: "connections models preferences", run: () => setState((s) => ({ ...s, showSettings: true, settingsInitialTab: null })) },
          { id: "settings-instructions", label: "Open Instructions & memory", keywords: "instructions pins memories", run: () => setState((s) => ({ ...s, showSettings: true, settingsInitialTab: "instructions" })) },
          { id: "settings-prompts", label: "Open Prompt library", keywords: "presets templates prompts", run: () => setState((s) => ({ ...s, showSettings: true, settingsInitialTab: "instructions" })) },
          { id: "settings-models", label: "Open Models & connections", keywords: "providers api keys models", run: () => setState((s) => ({ ...s, showSettings: true, settingsInitialTab: "connections" })) },
          { id: "settings-usage", label: "Open Usage & limits", keywords: "tokens spend budget", run: () => setState((s) => ({ ...s, showSettings: true, settingsInitialTab: "usage" })) },
        ]}
      />

      {images.imageWorkspace && (
        <Suspense fallback={null}>
          <LazyImageWorkspace
            mode={images.imageWorkspace.mode}
            assetId={images.imageWorkspace.assetId}
            chatId={state.activeChatId}
            branchId={state.activeBranchId}
            projectId={state.activeProjectId}
            models={models}
            onAskAboutSelections={({ selections, promptSeed, assetChatId, assetBranchId }) => {
              images.adoptSelections(selections, { assetChatId, assetBranchId });
              if (assetChatId && !state.activeChatId) {
                loadChatForUser(assetChatId, assetBranchId ?? undefined, true);
              }
              setDraftSeed({ text: promptSeed, seq: ++draftSeedSeq.current });
            }}
            onImageCreated={(info) => {
              void images.refreshSavedImages();
              void refreshChats();
              if (!state.activeChatId && info.chatId) {
                loadChatForUser(info.chatId, info.branchId ?? undefined, true);
              }
            }}
            onOpenChat={(cid, bid) => loadChatForUser(cid, bid ?? undefined)}
            onClose={images.closeImageWorkspace}
          />
        </Suspense>
      )}
    </div>
  );
}
