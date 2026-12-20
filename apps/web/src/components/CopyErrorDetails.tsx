import { useState } from "react";
import type { ConversationError } from "../shared/types.js";

/**
 * "Copy details" for a failed action: ONLY controlled, safe fields —
 * operation tag, HTTP status, error code, request/run IDs, timestamp and the
 * known retry disposition. Display text is never copied: it is provider- or
 * user-visible wording that may contain arbitrary content, so it stays in the
 * banner. A failed copy must not report success.
 */
export function CopyErrorDetails({ error, runId }: { error: ConversationError; runId?: string }) {
  const [copied, setCopied] = useState(false);

  const payload = {
    operation: error.operation ?? "unknown",
    status: error.status ?? null,
    code: error.code ?? null,
    requestId: error.requestId ?? null,
    runId: runId ?? null,
    // The banner IDs annotate THIS failed action's run when it is known at
    // failure time; a run owned by a different in-flight action is not
    // attached here (the caller passes the failed action's run ID only).
    time: new Date().toISOString(),
    // Known retry disposition only: true/false when the failure was
    // classified; omitted entirely when unknown (e.g. network error without
    // a status) so the copy never fabricates a claim.
    ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
  };

  const copy = async () => {
    const text = JSON.stringify(payload, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (permissions/insecure context): fall back to a
      // selection-based copy; only report success when the fallback itself
      // ran without throwing.
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (!ok) return; // execCommand signal: do not claim success
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {
        // Both paths failed: leave state untouched — no false "Copied".
      }
    }
  };

  return (
    <button
      type="button"
      className="btn ghost copy-error-details"
      onClick={() => void copy()}
      style={{ marginTop: 6, fontSize: 12 }}
      aria-label="Copy error details"
    >
      {copied ? "Copied" : "Copy details"}
    </button>
  );
}
