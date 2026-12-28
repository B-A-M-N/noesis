import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";

// Bounded variable-height viewport (§G): at most this many rows mount at
// once; older/newer material loads through backfill/forward-fill controls.
const MAX_MOUNTED_ROWS = 240;
import { CopyErrorDetails } from "../../components/CopyErrorDetails.js";
import type { Chat, Message } from "@noesis/contracts";
import { Composer, type ComposerDraftSnapshot } from "../composer/Composer.js";
import type { ComposerSubmitPayload, ComposerSubmitResult, ConversationError } from "../../shared/types.js";
import { MessageView } from "../../components/MessageView.js";
import { RidgeIllustration } from "../../components/RidgeIllustration.js";
import { ContextPanel } from "../../components/ContextPanel.js";
import { DocumentPanel } from "../../components/DocumentPanel.js";
import { DecisionsPanel } from "../../components/DecisionsPanel.js";
import { LayoutMenu } from "../../workspace/LayoutMenu.js";
import { CompactionDialog } from "./CompactionDialog.js";
import { WorkspaceDivider } from "../../workspace/WorkspaceDivider.js";
import { HeaderOverflow } from "../../workspace/HeaderOverflow.js";
import type { LayoutPrefs } from "../../workspace/layoutPrefs.js";
import type { PickerFile } from "../../components/FilePicker.js";
import type { ProjectSummary } from "../../components/Sidebar.js";
import type { ModelCatalogRow } from "../../hooks/useModelPicker.js";
import type { SubagentActivityItem, ToolActivityItem } from "../../hooks/useRunStream.js";
import type { PendingSelectionItem } from "./useTurnActions.js";

export interface ConversationViewProps {
  activeChat: Chat | undefined;
  activeProject: ProjectSummary | null;
  activeChatId: string | null;
  activeBranchId: string | null;
  activeProjectId: string | null;
  branches: Array<{ id: string; parent_id: string | null; head_message_id: string | null }>;
  messages: Message[];
  streamingMessageId: string | null;
  streamingText: string;
  runState: string;
  /** Phase 5 (reviewer §8): the stage currently executing, from the
   * contract-registered stage.started/stage.completed events. */
  stageInProgress: string | null;
  lastStageFailed: string | null;
  /** Active/last run ID for actionable failure reporting (Copy details). */
  activeRunId: string | null;
  /** The inspectable run for the Context panel (active OR last finished). */
  inspectRunId?: string | null;
  subagentActivity: SubagentActivityItem[];
  toolActivity: ToolActivityItem[];
  error: ConversationError | null;
  /** Explanation for a real reasoning fallback on the accepted turn (scoped; cleared on navigation). */
  fallbackNotice: { runId: string; explanation: string } | null;
  sidePanel: null | "context" | "documents" | "decisions";
  activeDocId: string | null;
  theme: "system" | "light" | "dark";
  hasConnection: boolean;
  models: ModelCatalogRow[];
  selectedModelId: string;
  selectedModelRow: ModelCatalogRow | null;
  connectionNameById: Map<string, string>;
  savedImages: Array<{ id: string; title: string; head_revision_id: string | null }>;
  ownerSubagentsDefault: boolean;
  /** Canonical owner-wide Default reasoning ("" or unset = Auto). */
  ownerDefaultEffort?: string | null;
  /** Saved default detail; the untouched composer inherits it (§6). */
  ownerDefaultDetail?: string | null;
  /** §behavioral: owner default profile for the composer hint. */
  ownerDefaultProfile?: string | null;
  /** Saved Enter-submits preference; Enter submits only when true (§6). */
  ownerSendOnEnter?: boolean;
  pendingImageSelections: PendingSelectionItem[];
  computeEffectiveAttachmentIds: (rawIds: string[]) => string[];
  pickerFiles: PickerFile[];
  pickedSourceIds: string[];
  draftSeed: { text: string; seq: number } | null;
  /** §4 layout controls (shared state with Settings — one source of truth). */
  layoutPrefs: LayoutPrefs;
  onUpdateLayout: (patch: Partial<Omit<LayoutPrefs, "version">>) => void;
  onResetLayout: () => void;
  layoutMenuOpen: boolean;
  onLayoutMenuToggle: (open: boolean) => void;
  paneExpanded: boolean;
  onPaneExpandToggle: (expanded: boolean) => void;
  paneMaxWidth: number;
  /** Effective pane width (already clamped) for the divider's aria-valuenow. */
  paneWidth: number;
  paneMinWidth: number;
  /** Commit the pane width; reset=true restores the 420 default. */
  onPaneWidthCommit: (px: number, reset: boolean) => void;
  /** Shell element so drag can write --ws-pane-width without re-rendering. */
  shellVarsRef?: MutableRefObject<HTMLDivElement | null>;
  /** Whether the mobile sidebar drawer is currently open (menu label only). */
  sidebarDrawerOpen?: boolean;
  headerOverflowOpen: boolean;
  onHeaderOverflowToggle: (open: boolean) => void;
  onToggleSidebar: () => void;
  onSelectModel: (opaqueId: string) => void;
  onDismissFallbackNotice: () => void;
  onToggleSidePanel: (panel: "context" | "documents" | "decisions") => void;
  onCloseSidePanel: () => void;
  onCycleTheme: () => void;
  onLoadChat: (chatId: string, branchId?: string) => Promise<void>;
  onRefreshChat: (chatId: string, branchId?: string) => Promise<void>;
  onOpenImage: (assetId: string) => void;
  onCreateImage: () => void;
  onRemoveImageSelection: (selectionId: string) => void;
  onTogglePickedSource: (id: string) => void;
  onOpenPicker: () => void;
  onAttach: (file: File) => Promise<{ attachmentId?: string; assetId?: string; width?: number; height?: number } | void>;
  onExampleSeed: (text: string) => void;
  /** P1 §3.1: composer "Add MCP…" routes to a controlled Settings tab. */
  onOpenMcpSettings: () => void;
  onSubmit: (payload: ComposerSubmitPayload) => Promise<ComposerSubmitResult>;
  /** H: composer-owned new-chat adoption flag (see Composer). */
  adoptNextBranchRef?: MutableRefObject<boolean>;
  onStop: () => void;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onSteerRun?: (text: string) => void;
  onCancelChild: (childRunId: string) => void;
  onCompare: (
    userMessageId: string,
    left: { connectionId: string; modelId: string },
    right: { connectionId: string; modelId: string },
  ) => Promise<void>;
  onBranch: (msgId: string) => Promise<void>;
  onFork: (msgId: string) => Promise<void>;
  onRegenerate: (assistantId: string) => Promise<void>;
  onContinue: (assistantId: string) => Promise<void>;
  onSaveAsDocument: (assistantMessageId: string, content: string) => Promise<void>;
  onEditResend: (userMessageId: string, newText: string) => Promise<boolean>;
  onDeleteMessage?: (userMessageId: string) => void;
  /** Bounded-history backfill (§G): true while older ancestors exist. */
  historyTruncated: boolean;
  onLoadOlder: () => Promise<void>;
  loadingOlder: boolean;
  /** §R10: newest fetched row; present → a forward fill is available. */
  newestFetchedId: string | null;
  onLoadNewer: () => Promise<void>;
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

/**
 * Owns the active conversation surface: header bar, auto-scrolling transcript,
 * subagent activity panel, composer, and optional Context / Document side panels.
 */
export function ConversationView({
  activeChat,
  activeProject,
  activeChatId,
  activeBranchId,
  activeProjectId,
  branches,
  messages,
  streamingMessageId,
  streamingText,
  runState,
  stageInProgress,
  lastStageFailed,
  activeRunId,
  inspectRunId,
  subagentActivity,
  toolActivity,
  error,
  fallbackNotice,
  sidePanel,
  activeDocId,
  theme,
  hasConnection,
  models,
  selectedModelId,
  selectedModelRow,
  connectionNameById,
  savedImages,
  ownerSubagentsDefault,
  ownerDefaultEffort,
  ownerDefaultDetail,
  ownerDefaultProfile,
  ownerSendOnEnter,
  pendingImageSelections,
  computeEffectiveAttachmentIds,
  pickerFiles,
  pickedSourceIds,
  draftSeed,
  layoutPrefs,
  onUpdateLayout,
  onResetLayout,
  layoutMenuOpen,
  onLayoutMenuToggle,
  paneExpanded,
  onPaneExpandToggle,
  paneMaxWidth,
  paneWidth,
  paneMinWidth,
  onPaneWidthCommit,
  shellVarsRef,
  sidebarDrawerOpen,
  headerOverflowOpen,
  onHeaderOverflowToggle,
  onToggleSidebar,
  onSelectModel,
  onDismissFallbackNotice,
  onToggleSidePanel,
  onCloseSidePanel,
  onCycleTheme,
  onLoadChat,
  onRefreshChat,
  onOpenImage,
  onCreateImage,
  onRemoveImageSelection,
  onTogglePickedSource,
  onOpenPicker,
  onAttach,
  onExampleSeed,
  onOpenMcpSettings,
  onSubmit,
  adoptNextBranchRef,
  onStop,
  onPauseRun,
  onResumeRun,
  onSteerRun,
  onCancelChild,
  onCompare,
  onBranch,
  onFork,
  onRegenerate,
  onContinue,
  onSaveAsDocument,
  onEditResend,
  onDeleteMessage,
  historyTruncated,
  onLoadOlder,
  loadingOlder,
  newestFetchedId,
  onLoadNewer,
}: ConversationViewProps) {
  // Moving window viewport (§review round 3 item 5): the mounted slice is a
  // range anchored to stable message IDs, NOT a growing trailing count. On
  // older navigation BOTH edges move backward and the far (newer) edge is
  // evicted; on return-to-latest the range re-anchors to the newest rows.
  // The authoritative head, streaming row and draft live outside this range.
  const windowRef = useRef<{ startId: string | null; size: number }>({ startId: null, size: MAX_MOUNTED_ROWS });
  const [, bumpWindowVersion] = useState(0);
  const windowChatKeyRef = useRef<string | null>(null);
  if (activeChat?.id !== windowChatKeyRef.current) {
    windowChatKeyRef.current = activeChat?.id ?? null;
    windowRef.current = { startId: null, size: MAX_MOUNTED_ROWS };
  }
  // Derive the mounted slice from the anchored start: rows from startId
  // forward, but at most size rows. A null start anchors to the newest
  // MAX_MOUNTED_ROWS (the common latest-view case).
  const startIndex = windowRef.current.startId
    ? messages.findIndex((m) => m.id === windowRef.current.startId)
    : Math.max(0, messages.length - windowRef.current.size);
  const windowStart = startIndex >= 0 ? startIndex : Math.max(0, messages.length - windowRef.current.size);
  const windowEnd = Math.min(messages.length, windowStart + windowRef.current.size);
  const visibleMessages = messages.slice(windowStart, windowEnd);
  const hiddenRowCount = Math.max(0, windowStart);
  // Rows beyond the window (when returning from an anchored view with newer
  // rows loaded) show a "Show newer messages" control.
  const hiddenNewerCount = Math.max(0, messages.length - windowEnd);
  // Slide BOTH edges backward on older navigation: the incoming batch length
  // is applied AFTER the backfill merge (the pre-merge list cannot anchor a
  // window into rows that do not exist yet). The effect below consumes it.
  const pendingSlideRef = useRef<{ rows: number; armedAtLen: number } | null>(null);
  const slideWindowOlder = (incomingRows: number) => {
    // §R10: the SAME moving range for cached and fetched pages. When the
    // target rows are already in memory (Show older after Show newer),
    // slide immediately. When the incoming batch will provide them (first
    // backfills), arm the slide so it applies only AFTER the merge lands —
    // the pre-merge list cannot anchor into rows that don't exist yet.
    const target = windowStart - incomingRows;
    if (target >= 0) {
      windowRef.current = { startId: messages[target]?.id ?? null, size: windowRef.current.size };
      bumpWindowVersion((v) => v + 1);
    } else {
      pendingSlideRef.current = { rows: incomingRows, armedAtLen: messages.length };
      bumpWindowVersion((v) => v + 1);
    }
  };
  useEffect(() => {
    const pending = pendingSlideRef.current;
    if (!pending) return;
    if (messages.length <= pending.armedAtLen) return; // merge not landed yet
    pendingSlideRef.current = null;
    // Anchor the window so the NEWEST incoming batch is fully visible while
    // the size stays constant: start slides back by the batch length and the
    // far (newer) edge is evicted by the fixed size. Anchor by stable ID.
    const newStart = Math.max(0, windowStart - pending.rows);
    windowRef.current = { startId: messages[newStart]?.id ?? null, size: windowRef.current.size };
    bumpWindowVersion((v) => v + 1);
  });
  // Slide BOTH edges forward (inverse operation): from an old anchor, move
  // the window toward newer rows by the given count.
  const slideWindowNewer = (rows: number) => {
    const newStart = Math.min(messages.length - 1, windowStart + rows);
    windowRef.current = { startId: messages[newStart]?.id ?? null, size: windowRef.current.size };
    bumpWindowVersion((v) => v + 1);
  };
  // Re-anchor to the newest rows (return to latest).
  const resetWindow = () => {
    windowRef.current = { startId: null, size: MAX_MOUNTED_ROWS };
    bumpWindowVersion((v) => v + 1);
  };
  const [liveDraft, setLiveDraft] = useState<ComposerDraftSnapshot>({
    text: "",
    attachmentIds: [],
    effort: "auto",
    detail: "adaptive",
    workScope: "chat",
  });
  // §4: anchor for the Layout menu popover + outside-click handling.
  const layoutToggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!layoutMenuOpen) return;
    const onDocPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (layoutToggleRef.current?.contains(t)) return;
      if ((t as HTMLElement | null)?.closest?.(".layout-menu")) return;
      onLayoutMenuToggle(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onLayoutMenuToggle(false);
    };
    document.addEventListener("pointerdown", onDocPointer, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocPointer, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [layoutMenuOpen, onLayoutMenuToggle]);
  const spacing = layoutPrefs.spacing;
  const [showImageHistory, setShowImageHistory] = useState(false);
  const [showCompaction, setShowCompaction] = useState(false);
  const [contextRefreshSignal, setContextRefreshSignal] = useState(0);
  // A terminal transition (or any run-state move) re-fetches the Context
  // panel's behavioral-policy verdict even when the run id is unchanged.
  useEffect(() => {
    setContextRefreshSignal((n) => n + 1);
  }, [runState]);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    if (stickToBottomRef.current && transcriptRef.current) {
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }
  }, [messages.length, streamingText]);

  // §5 scroll-anchor preservation across workspace geometry changes (pane
  // open/close/resize, reading-width change): capture the transcript's
  // scroll geometry before the reflow and restore the anchor after. When
  // following the latest answer, stay at the bottom; when deliberately
  // scrolled, restore proportionally so the visible anchor stays within a
  // few pixels where content heights are stable.
  const scrollGeometryRef = useRef<{ height: number; top: number; following: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = transcriptRef.current;
    if (!el) return;
    scrollGeometryRef.current = {
      height: el.scrollHeight,
      top: el.scrollTop,
      following: stickToBottomRef.current,
    };
    // Runs BEFORE the browser paints the geometry change.
  }, [paneWidth, sidePanel, layoutPrefs.readingWidth, layoutPrefs.textSize, layoutPrefs.spacing]);
  useLayoutEffect(() => {
    const el = transcriptRef.current;
    const before = scrollGeometryRef.current;
    scrollGeometryRef.current = null;
    if (!el || !before) return;
    if (before.following) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (before.height <= 0) return;
    // Re-measure AFTER the reflow and scale the offset.
    if (el.scrollHeight !== before.height) {
      el.scrollTop = Math.min(
        Math.max(0, (before.top / before.height) * el.scrollHeight),
        el.scrollHeight - el.clientHeight,
      );
    } else {
      el.scrollTop = before.top;
    }
  });

  const branchIdx = branches.findIndex((b) => b.id === activeBranchId);

  return (
    <div className="main-area">
      <header className="topbar" aria-label={activeChat ? `Chat: ${activeChat.title}` : "Noesis header"}>
        <button className="icon-btn" aria-label="Toggle sidebar" onClick={onToggleSidebar}>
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
        {branches.length > 1 && activeChatId && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 2, fontSize: 12, flexShrink: 0 }}>
            <button
              className="icon-btn"
              aria-label="Previous branch"
              disabled={branchIdx <= 0}
              onClick={() => void onLoadChat(activeChatId, branches[branchIdx - 1]!.id)}
            >
              ‹
            </button>
            <span>
              {branchIdx + 1}/{branches.length}
            </span>
            <button
              className="icon-btn"
              aria-label="Next branch"
              disabled={branchIdx < 0 || branchIdx >= branches.length - 1}
              onClick={() => void onLoadChat(activeChatId, branches[branchIdx + 1]!.id)}
            >
              ›
            </button>
          </span>
        )}
        <div className="topbar-spacer" />
        {/* §2: pane header essentials stay reachable from the chat header too. */}
        {sidePanel !== null && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }} className="topbar-panel-btn">
            <button
              className="icon-btn"
              aria-label={paneExpanded ? "Restore pane width" : "Expand pane"}
              title={paneExpanded ? "Restore pane width" : "Expand pane to maximum safe width"}
              onClick={() => onPaneExpandToggle(!paneExpanded)}
            >
              {paneExpanded ? "⤡" : "⤢"}
            </button>
          </span>
        )}
        {hasConnection && (
          <select
            className="model-picker"
            aria-label="Model"
            value={selectedModelId}
            onChange={(e) => onSelectModel(e.target.value)}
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
          className={`btn ghost ${sidePanel === "context" ? "active" : ""}`}
          style={{ fontSize: 12, padding: "4px 8px" }}
          onClick={() => onToggleSidePanel("context")}
          aria-label="Toggle context panel"
        >
          Context
        </button>
        <button
          className={`btn ghost ${sidePanel === "documents" ? "active" : ""}`}
          style={{ fontSize: 12, padding: "4px 8px" }}
          onClick={() => onToggleSidePanel("documents")}
          aria-label="Toggle documents panel"
        >
          Docs
        </button>
        <button
          className={`btn ghost ${sidePanel === "decisions" ? "active" : ""}`}
          style={{ fontSize: 12, padding: "4px 8px" }}
          onClick={() => onToggleSidePanel("decisions")}
          aria-label="Toggle decisions panel"
        >
          Decisions
        </button>
        {/* Compaction: preview + apply an operator-authored history summary.
            Only meaningful with an active chat — hidden on the empty-state
            screen where there is no history to compact. */}
        <div style={{ position: "relative", display: activeChatId ? undefined : "none" }}>
          <button
            className="btn ghost"
            style={{ fontSize: 12, padding: "4px 8px" }}
            onClick={() => setShowCompaction((v) => !v)}
            aria-expanded={showCompaction}
            aria-haspopup="dialog"
            aria-label="Compact conversation"
          >
            Compact
          </button>
          {showCompaction && activeChatId && (
            <CompactionDialog
              chatId={activeChatId}
              branchId={activeBranchId}
              onClose={() => setShowCompaction(false)}
              onApplied={() => setContextRefreshSignal((n) => n + 1)}
            />
          )}
        </div>
        {/* §4: compact Layout control near Docs/Context in the header. */}
        <button
          className="btn ghost layout-toggle-btn"
          style={{ fontSize: 12, padding: "4px 8px" }}
          onClick={() => onLayoutMenuToggle(!layoutMenuOpen)}
          aria-label="Layout settings"
          aria-expanded={layoutMenuOpen}
          aria-haspopup="dialog"
          ref={layoutToggleRef}
        >
          Layout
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
                      onOpenImage(img.id);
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
          aria-label={`Theme: ${theme}`}
          title={`Theme: ${theme} (click to cycle)`}
          onClick={onCycleTheme}
        >
          {theme === "dark" ? "☾" : theme === "light" ? "☀" : "◐"}
        </button>
        <LayoutMenu
          prefs={layoutPrefs}
          paneMax={paneMaxWidth}
          open={layoutMenuOpen}
          onClose={() => onLayoutMenuToggle(false)}
          update={onUpdateLayout}
          reset={onResetLayout}
        />
        {/* Compact header: Docs/Context move into an overflow menu before
            primary actions become unreachable. */}
        <span style={{ position: "relative", flexShrink: 0 }} className="topbar-overflow-toggle">
          <button
            className="icon-btn"
            aria-label="More header actions"
            aria-expanded={headerOverflowOpen}
            onClick={() => onHeaderOverflowToggle(!headerOverflowOpen)}
          >
            ⋯
          </button>
          <HeaderOverflow
            sidebarOpen={sidebarDrawerOpen ?? false}
            onToggleSidebar={onToggleSidebar}
            sidePanel={sidePanel}
            onToggleSidePanel={onToggleSidePanel}
            open={headerOverflowOpen}
            onClose={() => onHeaderOverflowToggle(false)}
          />
        </span>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          {error.message}
          <CopyErrorDetails error={error} runId={activeRunId ?? undefined} />
        </div>
      )}

      {fallbackNotice && (
        <div className="fallback-notice" role="status" data-testid="fallback-notice">
          <span>{fallbackNotice.explanation}</span>
          <button
            type="button"
            aria-label="Dismiss fallback notice"
            onClick={() => onDismissFallbackNotice()}
          >
            ✕
          </button>
        </div>
      )}

      {/* §2: work pane sits BEFORE chat in DOM and visual order (nav →
          Docs/Context → chat). Keyed siblings keep the chat subtree
          identity stable: inserting/unmounting a panel can never remount
          the composer. */}
      <div className="workspace-split">
        {sidePanel === "context" && (
          <ContextPanel
            chatId={activeChatId}
            branchId={activeBranchId}
            activeRunId={activeRunId}
            inspectRunId={inspectRunId ?? activeRunId}
            refreshSignal={contextRefreshSignal}
            messages={messages}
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
            onClose={onCloseSidePanel}
            onRefreshChat={() => {
              if (activeChatId) void onRefreshChat(activeChatId, activeBranchId ?? undefined);
            }}
          />
        )}

        {sidePanel === "decisions" && (
          <DecisionsPanel branchId={activeBranchId} onClose={onCloseSidePanel} />
        )}

        {sidePanel === "documents" && (
          <DocumentPanel
            chatId={activeChatId}
            branchId={activeBranchId}
            projectId={activeProjectId}
            initialDocId={activeDocId}
            onClose={onCloseSidePanel}
          />
        )}

        {/* §4: divider between the left work pane and chat; the controlled
            pane is .side-panel (width via --ws-pane-width). */}
        {sidePanel !== null && (
          <WorkspaceDivider
            label="Document / context pane width"
            value={paneWidth}
            min={paneMinWidth}
            max={Math.max(paneMinWidth + 20, paneMaxWidth)}
            ruleSide="right"
            onResize={(px) => {
              const el = shellVarsRef?.current;
              if (el) el.style.setProperty("--ws-pane-width", `${px}px`);
            }}
            onCommit={(px) => onPaneWidthCommit(px, false)}
            onCancel={(startPx) => {
              const el = shellVarsRef?.current;
              if (el) el.style.setProperty("--ws-pane-width", `${startPx}px`);
            }}
            onReset={() => onPaneWidthCommit(420, true)}
          />
        )}

        <div className={`chat-column${messages.length === 0 && !streamingMessageId ? " chat-empty" : ""}`} data-spacing={spacing}>
          <main
            className="transcript"
            ref={transcriptRef}
            aria-label="Conversation"
            onScroll={() => {
              const el = transcriptRef.current;
              if (!el) return;
              const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
              const atBottom = distanceFromBottom < 80;
              stickToBottomRef.current = atBottom;
              setShowJumpLatest(!atBottom && messages.length > 0);
            }}
          >
            <div className="reading-column">
              {(hiddenRowCount > 0 || historyTruncated) && messages.length > 0 && (
                <div style={{ display: "flex", justifyContent: "center", gap: 8, padding: "2px 0" }}>
                  {historyTruncated && (
                    <button
                      className="btn ghost"
                      style={{ fontSize: 12 }}
                      disabled={loadingOlder}
                      onClick={() => {
                        // Slide the range backward first (rows already in
                        // memory render immediately); fetching only happens
                        // when the anchored range reaches the page boundary.
                        slideWindowOlder(80);
                        void onLoadOlder();
                      }}
                      aria-label="Load older messages"
                    >
                      {loadingOlder ? "Loading…" : "Load older messages"}
                    </button>
                  )}
                  {!historyTruncated && (
                    <button
                      className="btn ghost"
                      style={{ fontSize: 12 }}
                      onClick={() => {
                        // §R10: cached older rows use the SAME moving range —
                        // slide both edges backward; the far edge evicts. The
                        // window size never grows.
                        slideWindowOlder(80);
                      }}
                      aria-label="Show older messages"
                    >
                      Show {hiddenRowCount} earlier message{hiddenRowCount === 1 ? "" : "s"}
                    </button>
                  )}
                </div>
              )}
              {hiddenNewerCount > 0 && messages.length > 0 && (
                <div style={{ display: "flex", justifyContent: "center", padding: "2px 0" }}>
                  <button
                    className="btn ghost"
                    style={{ fontSize: 12 }}
                    onClick={() => {
                      // §R10: the SAME moving range governs both directions.
                      // The window size NEVER grows: both edges move and the
                      // far edge evicts. Cached rows beyond the far edge slide
                      // immediately; only when the fetched array is exhausted
                      // AND the server still holds newer rows (forward cursor
                      // behind the head) does the ancestry-checked fetch run.
                      if (hiddenNewerCount > 0) {
                        slideWindowNewer(80);
                      } else {
                        void onLoadNewer();
                      }
                    }}
                    onDoubleClick={resetWindow}
                    aria-label="Show newer messages"
                  >
                    Show {hiddenNewerCount} newer message{hiddenNewerCount === 1 ? "" : "s"}
                  </button>
                </div>
              )}
              {/* Phase 5 (reviewer §8): real stage progress from the
                  contract events — replaces the generic "streaming…" for
                  expanded analysis. Real counters only; no invented
                  percentages, no internal reasoning exposure. */}
              {runState === "running" && stageInProgress && (
                <div className="stage-progress" role="status" aria-live="polite">
                  <span className="stage-progress__dot" aria-hidden="true" />
                  <span>Working: {stageInProgress}</span>
                  {lastStageFailed && (
                    <span className="stage-progress__failed">previous stage ({lastStageFailed}) did not complete</span>
                  )}
                </div>
              )}
              {/* §11 MCP execution activity — real tool events only, never
                  fabricated progress. Grouped, expandable, safe summary. */}
              {toolActivity.length > 0 && (
                <details className="activity-panel" open aria-label="MCP tool activity" data-testid="mcp-activity">
                  <summary>
                    {toolActivity.some((t) => t.status === "running")
                      ? `Using MCP tools… (${toolActivity.filter((t) => t.status !== "running").length}/${toolActivity.length} done)`
                      : `Completed ${toolActivity.length} MCP tool call${toolActivity.length === 1 ? "" : "s"}`}
                  </summary>
                  <div className="activity-list">
                    {toolActivity.map((item) => (
                      <div key={item.callId} className="activity-item">
                        <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between" }}>
                          <strong style={{ fontFamily: "var(--mono)" }}>{item.alias}</strong>
                          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            {item.status === "running" ? "running…" : item.status === "ok" ? `ok · ${item.durationMs ?? 0}ms` : `failed${item.error ? `: ${item.error.slice(0, 120)}` : ""}`}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {subagentActivity.length > 0 && (
                <details className="activity-panel" open aria-label="Subagent activity">
                  <summary>
                    Subagents ({subagentActivity.filter((a) => a.status === "completed").length}/{subagentActivity.length} completed)
                  </summary>
                  <div className="activity-list">
                    {subagentActivity.map((item) => (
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
                              onClick={() => onCancelChild(item.childRunId!)}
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

              {messages.length === 0 && !streamingMessageId ? (
                <EmptyState projectName={activeProject?.name ?? null} onExample={onExampleSeed} />
              ) : (
                (() => {
                  // Bounded mounting (§review round 3 item 5): the moving
                  // range renders at most size rows; evicted rows reload
                  // through Load older / Show newer controls.
                  const hiddenCount = windowStart;
                  return visibleMessages.map((message, visibleIdx) => (
                    <MessageView
                      key={message.id}
                      message={message}
                      isStreaming={message.id === streamingMessageId}
                      isTip={hiddenCount + visibleIdx === messages.length - 1}
                      streamingText={streamingText}
                      compareModels={models}
                      onCompare={onCompare}
                      onBranch={onBranch}
                      onFork={onFork}
                      onRegenerate={onRegenerate}
                      onContinue={onContinue}
                      onSaveAsDocument={onSaveAsDocument}
                      onEditResend={onEditResend}
                      onDeleteMessage={onDeleteMessage}
                    />
                  ));
                })()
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

          {runState === "paused" && onResumeRun && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0" }} role="status">
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Run paused at a safe stage boundary — its checkpoint is durable.</span>
              <button type="button" className="primary" style={{ fontSize: 12 }} onClick={onResumeRun}>Resume</button>
            </div>
          )}
          {runState === "running" && liveDraft.workScope !== "chat" && (onPauseRun || onSteerRun) && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0" }}>
              {onPauseRun && (
                <button type="button" style={{ fontSize: 12 }} onClick={onPauseRun} aria-label="Pause run">
                  Pause
                </button>
              )}
              {onSteerRun && <SteerBox onSteer={onSteerRun} />}
            </div>
          )}
          <div className="composer-bar">
            <div className="composer-inner">
              <Composer
                onSubmit={onSubmit}
                adoptNextBranchRef={adoptNextBranchRef}
                onDraftChange={setLiveDraft}
                subagentsAvailable
                subagentsDefaultEnabled={ownerSubagentsDefault}
                ownerDefaultEffort={ownerDefaultEffort}
                ownerDefaultDetail={ownerDefaultDetail}
                ownerDefaultProfile={ownerDefaultProfile}
                ownerSendOnEnter={ownerSendOnEnter}
                onStop={onStop}
                isStreaming={runState === "running" && streamingMessageId != null}
                disabled={false}
                projectId={activeProjectId}
                chatId={activeChatId}
                branchId={activeBranchId}
                modelRefId={selectedModelRow?.id ?? null}
                onAttach={onAttach}
                onOpenImage={onOpenImage}
                onCreateImage={onCreateImage}
                imageSelections={pendingImageSelections}
                onRemoveImageSelection={onRemoveImageSelection}
                pickerFiles={pickerFiles}
                pickedSourceIds={pickedSourceIds}
                onTogglePickedSource={onTogglePickedSource}
                onOpenPicker={onOpenPicker}
                draftSeed={draftSeed}
                onOpenMcpSettings={onOpenMcpSettings}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** Inline steering input for an active investigation/write run. Enter or
 * the Steer button queues the command; the executor applies it once at the
 * next eligible stage boundary. */
function SteerBox({ onSteer }: { onSteer: (text: string) => void }) {
  const [text, setText] = useState("");
  return (
    <>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Steer the run…"
        aria-label="Steer the run"
        maxLength={4000}
        style={{ flex: 1, fontSize: 12, padding: "4px 6px" }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && text.trim()) {
            onSteer(text);
            setText("");
          }
        }}
      />
      <button
        type="button"
        style={{ fontSize: 12 }}
        onClick={() => { if (text.trim()) { onSteer(text); setText(""); } }}
        disabled={text.trim() === ""}
        aria-label="Send steering"
      >
        Steer
      </button>
    </>
  );
}
