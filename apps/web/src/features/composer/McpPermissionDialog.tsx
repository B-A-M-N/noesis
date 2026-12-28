/**
 * §7 inline permission dialog: shown when the user selects an MCP that has
 * no standing grant covering the current chat. Offers the narrowest
 * practical default (this turn only) first. Never silently widens: every
 * option maps to exactly one explicit grant scope, and Cancel selects
 * nothing.
 *
 * P1-01/P2-02: with large catalogs (Kontrol: 185 tools) a truncated name
 * list is not consent — the dialog now shows a searchable, scrollable
 * per-tool selection over the server's APPROVED tools. The confirmed set
 * travels with the decision (turn consent) or is remembered per-chip
 * (narrowing); the server remains authoritative over eligibility.
 */
import { useMemo, useState } from "react";
import { McpPermissionToolRowIcon } from "./McpPermissionToolRow.js";

export interface McpPermissionDialogProps {
  serverName: string;
  alias: string;
  approvedToolNames: string[];
  /** Catalog totals (review A3): discovered vs approved vs the dialog's own
   * selection domain. Discovered includes tools the owner has NOT approved;
   * the picker can only ever grant from the approved set. */
  toolCount?: number;
  approvedCount?: number;
  /** Longer human descriptions keyed by tool name when the catalog has them. */
  toolDescriptions?: Record<string, string>;
  chatId: string | null;
  projectId: string | null;
  /** The chip's current narrowing (undefined = whole approved set). */
  initialSelectedToolNames?: string[];
  onAllow: (scope: "turn" | "chat" | "project" | "global", selectedToolNames: string[] | undefined) => Promise<void>;
  onCancel: () => void;
}

export function McpPermissionDialog({
  serverName,
  alias,
  approvedToolNames,
  toolCount,
  approvedCount,
  toolDescriptions,
  chatId,
  projectId,
  initialSelectedToolNames,
  onAllow,
  onCancel,
}: McpPermissionDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Selection state: undefined = whole approved set (legacy default); a Set
  // pins exactly the checked tools. [] is a legal explicit "none of these".
  const [picked, setPicked] = useState<Set<string> | null>(
    initialSelectedToolNames !== undefined ? new Set(initialSelectedToolNames) : null,
  );
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return approvedToolNames;
    return approvedToolNames.filter((n) => n.toLowerCase().includes(q) || (toolDescriptions?.[n] ?? "").toLowerCase().includes(q));
  }, [approvedToolNames, toolDescriptions, query]);

  const selectedCount = picked === null ? approvedToolNames.length : picked.size;
  // A3: distinct counts. The old label derived "discovered" from
  // approvedToolNames.length, which understated discovery when approvals
  // were a subset, and the description prop was never supplied.
  const approved = approvedCount ?? approvedToolNames.length;
  const discovered = Math.max(toolCount ?? approved, approved);

  const toggle = (name: string) => {
    setPicked((prev) => {
      const next = new Set(prev ?? approvedToolNames);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const selectionFor = (): string[] | undefined => {
    if (picked === null) return undefined;
    // Persist the checked subset in the approved-tools ORDER (stable, and
    // the server re-validates membership anyway).
    return approvedToolNames.filter((n) => picked.has(n));
  };

  const allow = async (scope: "turn" | "chat" | "project" | "global") => {
    setBusy(true);
    setError(null);
    try {
      await onAllow(scope, selectionFor());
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
        {approved > 0
          ? `${discovered} discovered · ${approved} approved · ${selectedCount} selected for this turn`
          : toolCount != null && toolCount > 0
            ? `0 of ${toolCount} discovered tools are approved — approve tools in Settings → Tools & connectors before they can run.`
            : "No approved tools yet — the server must be approved in Settings → Tools & connectors before its tools can run."}
        <br />
        This conversation{chatId ? "" : " (new chat)"} will send the selected tools to the selected model.
      </p>
      {approved > 0 && (
        <div className="permission-tool-picker">
          <input
            type="search"
            className="permission-tool-search"
            placeholder="Search tools…"
            aria-label={`Search ${serverName} tools`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="permission-tool-list" role="group" aria-label={`Tools for ${serverName}`}>
            {filtered.map((name) => (
              <label key={name} className="permission-tool-row">
                <input type="checkbox" checked={picked === null || picked.has(name)} onChange={() => toggle(name)} />
                <span className="permission-tool-name">{name}</span>
                {toolDescriptions?.[name] && <span className="permission-tool-desc">{toolDescriptions[name]}</span>}
                <McpPermissionToolRowIcon toolName={name} />
              </label>
            ))}
            {filtered.length === 0 && <p className="permission-tool-empty">No tools match “{query}”.</p>}
          </div>
          <div className="permission-tool-actions">
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setPicked(new Set(approvedToolNames))}>
              Select all
            </button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setPicked(new Set())}>
              Select none
            </button>
            {picked !== null && (
              <button type="button" className="btn ghost" disabled={busy} onClick={() => setPicked(null)}>
                Use all approved ({approved})
              </button>
            )}
          </div>
        </div>
      )}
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
