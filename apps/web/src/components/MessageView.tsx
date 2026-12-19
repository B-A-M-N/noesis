import { useState } from "react";
import type { Message } from "@noesis/contracts";
import { Markdown } from "./Markdown.js";
import { NoesisMark } from "./NoesisMark.js";

export interface CompareModelOption {
  id: string;
  connection_id: string;
  model_id: string;
  connection_name?: string;
}

export interface MessageViewProps {
  message: Message;
  isStreaming: boolean;
  /** True only for the current tip message on the active branch. */
  isTip?: boolean;
  streamingText: string;
  onBranch: (messageId: string) => void;
  onFork: (messageId: string) => void;
  onRegenerate: (assistantMessageId: string) => void;
  onContinue: (assistantMessageId: string) => void;
  onSaveAsDocument?: (assistantMessageId: string, content: string) => void;
  onEditResend?: (userMessageId: string, newText: string) => Promise<boolean> | boolean | void;
  compareModels?: CompareModelOption[];
  onCompare?: (
    userMessageId: string,
    left: { connectionId: string; modelId: string },
    right: { connectionId: string; modelId: string },
  ) => Promise<void>;
}

/** One conversation message: rendering, outcome details, read-aloud, edit-resend, compare, and document save. */
export function MessageView({
  message,
  isStreaming,
  isTip = false,
  streamingText,
  onBranch,
  onFork,
  onRegenerate,
  onContinue,
  onSaveAsDocument,
  onEditResend,
  compareModels,
  onCompare,
}: MessageViewProps) {
  const content = isStreaming ? streamingText : message.content;
  const [copied, setCopied] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(message.content);
  const [speaking, setSpeaking] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareLeftId, setCompareLeftId] = useState("");
  const [compareRightId, setCompareRightId] = useState("");
  const [compareBusy, setCompareBusy] = useState(false);

  const distinctCompareConns = compareModels ? new Set(compareModels.map((m) => m.connection_id)).size : 0;
  const canCompare = message.role === "user" && Boolean(onCompare) && distinctCompareConns >= 2;

  const outcome =
    message.status === "complete"
      ? "completed"
      : message.status === "partial"
        ? "partial"
        : message.status === "cancelled"
          ? "stopped"
          : message.status === "failed"
            ? "failed"
            : message.status;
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

  const canSpeak = typeof window !== "undefined" && "speechSynthesis" in window;
  const toggleSpeak = () => {
    if (!canSpeak) return;
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(content);
    utter.onend = () => setSpeaking(false);
    utter.onerror = () => setSpeaking(false);
    setSpeaking(true);
    window.speechSynthesis.speak(utter);
  };

  return (
    <article
      className={`message ${message.role === "user" ? "message-user" : "message-assistant"}`}
      data-role={message.role}
    >
      {message.role === "user" ? (
        <span className="sr-only">You</span>
      ) : (
        <div className="message-identity">
          <NoesisMark size={19} />
          <span>Noesis</span>
        </div>
      )}
      <div className="message-content">
        {editing ? (
          <div>
            <textarea
              aria-label="Edit message"
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              rows={3}
              style={{ width: "100%", marginBottom: 6 }}
            />
            <div style={{ display: "flex", gap: 6 }}>
              <button
                className="btn primary"
                disabled={!editText.trim()}
                onClick={async () => {
                  const ok = await onEditResend?.(message.id, editText.trim());
                  if (ok !== false) setEditing(false);
                }}
              >
                Save &amp; resend
              </button>
              <button className="btn ghost" onClick={() => { setEditing(false); setEditText(message.content); }}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            <Markdown text={content} />
            {isStreaming && <span className="partial-badge">streaming…</span>}
            {message.status === "partial" && !isStreaming && <span className="partial-badge">partial</span>}
            {message.status === "cancelled" && <span className="partial-badge">stopped</span>}
            {message.status === "failed" && <span className="partial-badge">failed</span>}
          </>
        )}
      </div>
      {hasDetails && (
        <div className="message-details">
          <button type="button" className="details-toggle" aria-expanded={showDetails} onClick={() => setShowDetails((v) => !v)}>
            {showDetails ? "Hide details" : "Run details"}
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
        {message.role === "user" && onEditResend && !editing && (
          <button
            className="icon-btn"
            aria-label="Edit and resend"
            onClick={() => { setEditText(message.content); setEditing(true); }}
            title="Edit and resend as a new branch"
          >
            ✎
          </button>
        )}
        {canCompare && !editing && (
          <button
            className="icon-btn"
            aria-label="Compare two models"
            onClick={() => {
              if (!comparing && compareModels && compareModels.length >= 2) {
                const first = compareModels[0]!;
                const second = compareModels.find((m) => m.connection_id !== first.connection_id) ?? compareModels[1]!;
                setCompareLeftId(first.id);
                setCompareRightId(second.id);
              }
              setComparing((v) => !v);
            }}
            title="Compare two models on separate connections"
          >
            ⇄
          </button>
        )}
        {message.role === "assistant" && !isStreaming && (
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
            {onSaveAsDocument && content.trim().length > 0 && (
              <button
                className="icon-btn"
                aria-label="Save as document"
                onClick={() => onSaveAsDocument(message.id, content)}
                title="Save as versioned document"
              >
                📄
              </button>
            )}
            {canSpeak && content.trim().length > 0 && (
              <button
                className="icon-btn"
                aria-label={speaking ? "Stop reading aloud" : "Read aloud"}
                onClick={toggleSpeak}
                title={speaking ? "Stop reading aloud" : "Read aloud (browser speech synthesis)"}
              >
                {speaking ? "⏹" : "🔊"}
              </button>
            )}
            {isTip && (message.status === "partial" || message.status === "cancelled" || settings?.finishReason === "length") && (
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
      {comparing && compareModels && onCompare && (() => {
        const leftOpt = compareModels.find((m) => m.id === compareLeftId) ?? compareModels[0];
        const rightCandidates = compareModels.filter((m) => !leftOpt || m.connection_id !== leftOpt.connection_id);
        const rightOpt = rightCandidates.find((m) => m.id === compareRightId) ?? rightCandidates[0];
        return (
          <div
            style={{
              marginTop: 8,
              padding: 8,
              border: "1px solid var(--border)",
              borderRadius: 8,
              fontSize: 12,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
            aria-label="Compare two models panel"
          >
            <div style={{ color: "var(--text-muted)" }}>
              Dispatches two isolated sibling runs (one per connection) from this turn:
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <label>
                Left:{" "}
                <select
                  aria-label="Compare left model"
                  value={leftOpt?.id ?? ""}
                  onChange={(e) => setCompareLeftId(e.target.value)}
                >
                  {compareModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.connection_name ? `${m.connection_name} · ${m.model_id}` : m.model_id}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Right:{" "}
                <select
                  aria-label="Compare right model"
                  value={rightOpt?.id ?? ""}
                  onChange={(e) => setCompareRightId(e.target.value)}
                >
                  {rightCandidates.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.connection_name ? `${m.connection_name} · ${m.model_id}` : m.model_id}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                className="btn primary"
                style={{ fontSize: 12, padding: "3px 10px" }}
                disabled={compareBusy || !leftOpt || !rightOpt}
                onClick={async () => {
                  if (!leftOpt || !rightOpt) return;
                  setCompareBusy(true);
                  try {
                    await onCompare(
                      message.id,
                      { connectionId: leftOpt.connection_id, modelId: leftOpt.model_id },
                      { connectionId: rightOpt.connection_id, modelId: rightOpt.model_id },
                    );
                    setComparing(false);
                  } finally {
                    setCompareBusy(false);
                  }
                }}
              >
                {compareBusy ? "Starting…" : "Run compare"}
              </button>
              <button className="btn ghost" style={{ fontSize: 12, padding: "3px 10px" }} onClick={() => setComparing(false)}>
                Cancel
              </button>
            </div>
          </div>
        );
      })()}
    </article>
  );
}
