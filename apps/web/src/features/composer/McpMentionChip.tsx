/**
 * §4 selected-mention chip: removable, visibly distinct, server-bound.
 * Removing a chip narrows the turn's selection — it never broadens tools.
 */
export interface McpMentionChipProps {
  alias: string;
  name: string;
  status: "connected" | "disconnected" | "unauthorized" | "disabled";
  onRemove: () => void;
}

export function McpMentionChip({ alias, name, status, onRemove }: McpMentionChipProps) {
  const label =
    status === "connected"
      ? `@${alias}`
      : status === "disconnected"
        ? `@${alias} (offline)`
        : status === "unauthorized"
          ? `@${alias} (needs permission)`
          : `@${alias} (disabled)`;
  return (
    <span className={`mention-chip mention-chip-${status}`} data-server-alias={alias}>
      <span className="mention-chip-at">@</span>
      {name || alias}
      {status !== "connected" && <span className="mention-chip-status">{label.slice(alias.length + 1)}</span>}
      <button type="button" className="icon-btn" aria-label={`Remove mention ${alias}`} onClick={onRemove}>
        ✕
      </button>
    </span>
  );
}
