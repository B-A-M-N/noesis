import { useEffect, useRef, useState, type MutableRefObject } from "react";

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
import type { PickerFile } from "../../components/FilePicker.js";
import type { ProjectSummary } from "../../components/Sidebar.js";
import type { ModelCatalogRow } from "../../hooks/useModelPicker.js";
import type { SubagentActivityItem } from "../../hooks/useRunStream.js";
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
  /** Active/last run ID for actionable failure reporting (Copy details). */
  activeRunId: string | null;
  subagentActivity: SubagentActivityItem[];
  error: ConversationError | null;
  /** Explanation for a real reasoning fallback on the accepted turn (scoped; cleared on navigation). */
  fallbackNotice: { runId: string; explanation: string } | null;
  sidePanel: null | "context" | "documents";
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
  /** Saved Enter-submits preference; Enter submits only when true (§6). */
  ownerSendOnEnter?: boolean;
  pendingImageSelections: PendingSelectionItem[];
  computeEffectiveAttachmentIds: (rawIds: string[]) => string[];
  pickerFiles: PickerFile[];
  pickedSourceIds: string[];
  draftSeed: { text: string; seq: number } | null;
  onToggleSidebar: () => void;
  onSelectModel: (opaqueId: string) => void;
  onDismissFallbackNotice: () => void;
  onToggleSidePanel: (panel: "context" | "documents") => void;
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
  onSubmit: (payload: ComposerSubmitPayload) => Promise<ComposerSubmitResult>;
  /** H: composer-owned new-chat adoption flag (see Composer). */
  adoptNextBranchRef?: MutableRefObject<boolean>;
  onStop: () => void;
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
  activeRunId,
  subagentActivity,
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
  ownerSendOnEnter,
  pendingImageSelections,
  computeEffectiveAttachmentIds,
  pickerFiles,
  pickedSourceIds,
  draftSeed,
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
  onSubmit,
  adoptNextBranchRef,
  onStop,
  onCancelChild,
  onCompare,
  onBranch,
  onFork,
  onRegenerate,
  onContinue,
  onSaveAsDocument,
  onEditResend,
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
  const [showImageHistory, setShowImageHistory] = useState(false);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    if (stickToBottomRef.current && transcriptRef.current) {
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }
  }, [messages.length, streamingText]);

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

      <div className="workspace-split">
        <div className="chat-column">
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
              />
            </div>
          </div>
        </div>

        {sidePanel === "context" && (
          <ContextPanel
            chatId={activeChatId}
            branchId={activeBranchId}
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

        {sidePanel === "documents" && (
          <DocumentPanel
            chatId={activeChatId}
            branchId={activeBranchId}
            projectId={activeProjectId}
            initialDocId={activeDocId}
            onClose={onCloseSidePanel}
          />
        )}
      </div>
    </div>
  );
}
