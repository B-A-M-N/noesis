/**
 * §4 selected-mention chip: removable, visibly distinct, server-bound.
 * Removing a chip narrows the turn's selection — it never broadens tools.
 *
 * P1-01: when the selection is explicitly narrowed, the chip shows the
 * pinned count and an edit affordance that reopens the permission dialog
 * over the same server. Removing a tool from the pin immediately updates
 * the next submission (state lives in useMcpMentions, not the chip).
 */
export interface McpMentionChipProps {
  alias: string;
  name: string;
  status: "connected" | "disconnected" | "unauthorized" | "disabled";
  /** Explicitly pinned tool count when the selection is narrowed. */
  selectedCount?: number;
  onRemove: () => void;
  onEdit?: () => void;
}

export function McpMentionChip({ alias, name, status, selectedCount, onRemove, onEdit }: McpMentionChipProps) {
  const statusSuffix =
    status === "connected" ? "" : status === "disconnected" ? " (offline)" : status === "unauthorized" ? " (needs permission)" : " (disabled)";
  const toolSuffix = selectedCount !== undefined ? ` · ${selectedCount} tool${selectedCount === 1 ? "" : "s"}` : "";
  return (
    <span className={`mention-chip mention-chip-${status}`} data-server-alias={alias}>
      <span className="mention-chip-at">@</span>
      {name || alias}
      {(statusSuffix || toolSuffix) && <span className="mention-chip-status">{statusSuffix + toolSuffix}</span>}
      {onEdit && (
        <button type="button" className="icon-btn" aria-label={`Edit tool selection for ${alias}`} onClick={onEdit}>
          ✎
        </button>
      )}
      <button type="button" className="icon-btn" aria-label={`Remove mention ${alias}`} onClick={onRemove}>
        ✕
      </button>
    </span>
  );
}
