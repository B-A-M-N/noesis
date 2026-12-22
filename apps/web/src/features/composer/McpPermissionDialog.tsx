/**
 * §7 inline permission dialog: shown when the user selects an MCP that has
 * no standing grant covering the current chat. Offers the narrowest
 * practical default (this turn only) first. Never silently widens: every
 * option maps to exactly one explicit grant scope, and Cancel selects
 * nothing.
 */
import { useState } from "react";

export interface McpPermissionDialogProps {
  serverName: string;
  alias: string;
  approvedToolNames: string[];
  chatId: string | null;
  projectId: string | null;
  onAllow: (scope: "turn" | "chat" | "project" | "global") => Promise<void>;
  onCancel: () => void;
}

export function McpPermissionDialog({ serverName, alias, approvedToolNames, chatId, projectId, onAllow, onCancel }: McpPermissionDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allow = async (scope: "turn" | "chat" | "project" | "global") => {
    setBusy(true);
    setError(null);
    try {
      await onAllow(scope);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      return;
    }
    setBusy(false);
  };

  return (
    <div className="permission-dialog" role="dialog" aria-modal="true" aria-label={`Permission for ${serverName}`}>
      <strong>
        Allow @{alias} ({serverName})?
      </strong>
      <p className="permission-dialog-detail">
        {approvedToolNames.length > 0
          ? `${approvedToolNames.length} approved tool${approvedToolNames.length === 1 ? "" : "s"}: ${approvedToolNames.slice(0, 4).join(", ")}${approvedToolNames.length > 4 ? "…" : ""}`
          : "No approved tools yet — the server must be approved in Settings → MCP before its tools can run."}
        <br />
        This conversation{chatId ? "" : " (new chat)"} will send this server's tools to the selected model.
      </p>
      <div className="permission-dialog-actions">
        <button className="btn primary" disabled={busy} onClick={() => void allow("turn")}>
          Allow once (this turn)
        </button>
        {chatId && (
          <button className="btn ghost" disabled={busy} onClick={() => void allow("chat")}>
            Allow for this chat
          </button>
        )}
        {projectId && (
          <button className="btn ghost" disabled={busy} onClick={() => void allow("project")}>
            Allow for this project
          </button>
        )}
        <button className="btn ghost" disabled={busy} onClick={() => void allow("global")}>
          Always allow
        </button>
        <button className="btn ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
