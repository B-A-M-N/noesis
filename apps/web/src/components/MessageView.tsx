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
  /** Delete this user turn + its assistant reply (confirm handled by caller). */
  onDeleteMessage?: (userMessageId: string) => void;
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
  onDeleteMessage,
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

  // Compare requires two MODELS, not two connections (audit correction):
  // single-gateway users (OpenRouter, Ollama, one aggregator) must be able
  // to compare two models on the same connection.
  const canCompare = message.role === "user" && Boolean(onCompare) && (compareModels?.length ?? 0) >= 2;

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
          {/* Mixed-model threads: name the model that wrote THIS reply so
              the transcript is self-describing without expanding Run details
              on every message (audit P1). Streaming replies have no model
              yet and render nothing extra. */}
          {settings?.model && !isStreaming && (
            <span className="message-model-badge" style={{ fontSize: 11, color: "var(--text-muted, #9a9a9a)", marginLeft: 6 }}>
              {settings.model}
            </span>
          )}
        </div>
      )}
      <div className="message-content">
        {/* Sent attachments (audit P1): chips on the USER message so a thread
            keeps showing what was sent, even when the frozen input is long
            gone from view. */}
        {message.role === "user" && (settings as { attachments?: Array<{ filename: string; attachmentId: string }> | null } | null)?.attachments?.length ? (
          <div className="message-attachments" style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
            {(settings as { attachments: Array<{ filename: string; attachmentId: string }> }).attachments.map((a) => (
              <span
                key={a.attachmentId}
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 10,
                  border: "1px solid var(--border, #ddd)",
                  color: "var(--text-muted, #9a9a9a)",
                }}
              >
                📎 {a.filename}
              </span>
            ))}
          </div>
        ) : null}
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
        {/* Evidence citations (§4): the server resolves claim→evidence per
            message; rendering them here closes the loop — the data was
            already computed and shipped on every message DTO (audit P1). */}
        {!editing && message.citations?.length ? (
          <div className="message-citations" style={{ marginTop: 8, fontSize: 12, color: "var(--text-muted, #9a9a9a)" }}>
            <strong style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.4 }}>Citations</strong>
            <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
              {message.citations.map((c) => (
                <li key={c.evidenceId} style={{ marginBottom: 3 }}>
                  <code style={{ fontSize: 11 }}>{c.locator}</code>
                  {c.excerpt && <div style={{ marginTop: 1, fontStyle: "italic" }}>{c.excerpt}</div>}
                </li>
              ))}
            </ol>
          </div>
        ) : null}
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
                // Default the pair to the first two DISTINCT MODELS (same
                // connection is fine now); the selects allow any change.
                const first = compareModels[0]!;
                const second = compareModels.find((m) => m.id !== first.id) ?? compareModels[1]!;
                setCompareLeftId(first.id);
                setCompareRightId(second.id);
              }
              setComparing((v) => !v);
            }}
            title="Compare two models"
          >
            ⇄
          </button>
        )}
        {message.role === "user" && onDeleteMessage && (
          <button
            className="icon-btn"
            aria-label="Delete this exchange"
            onClick={() => onDeleteMessage(message.id)}
            title="Delete this exchange (prompt + reply)"
          >
            🗑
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
        // Right candidates: any OTHER MODEL — same connection allowed
        // (single-gateway compare), only the identical model excluded.
        const rightCandidates = compareModels.filter((m) => m.id !== leftOpt?.id);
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
              Dispatches two isolated sibling runs from this turn (same connection is fine):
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
