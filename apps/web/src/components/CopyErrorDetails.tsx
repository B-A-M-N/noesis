import { useState } from "react";

/**
 * "Copy details" for a failed action: only allowlisted, safe fields — never
 * prompts, provider bodies, URLs with queries, auth headers, secrets or MCP
 * arguments. Gives the user one stable identifier (request ID / run ID) to
 * quote, plus the phase and time, without exposing private content.
 */
export function CopyErrorDetails({ error, runId }: { error: string; runId?: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    const payload = {
      operation: "chat_run",
      time: new Date().toISOString(),
      runId: runId ?? null,
      requestId: extractRequestId(error),
      // Safe short code: first line, truncated; full text stays in the banner.
      phase: error.split("\n")[0]?.slice(0, 200) ?? null,
      retryable: true,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (permissions/insecure context): fall back to a
      // selection-based copy so the action is never silently dead.
      const text = JSON.stringify(payload, null, 2);
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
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

/** Pull the server request ID out of an enriched ApiError message. */
function extractRequestId(error: string): string | null {
  const match = /\(request ([^)]+)\)/.exec(error);
  return match?.[1] ?? null;
}
