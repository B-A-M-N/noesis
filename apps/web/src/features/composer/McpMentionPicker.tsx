/**
 * §4 MCP mention picker: combobox/listbox semantics over the cached,
 * sanitized mention catalog. Opens on "@" at a token boundary in the
 * composer; filters as the user types; Enter/Tab select (never submit);
 * Escape dismisses; arrows navigate; mouse and touch select. Never
 * contacts servers — the catalog comes from /mcp/mentions only.
 */
import { useEffect, useRef, useState } from "react";
import { fetchMentions, type McpMentionOption } from "../../shared/mcpMentionCache.js";
export type { McpMentionOption };

export interface McpMentionPickerProps {
  open: boolean;
  query: string;
  /** Anchor rectangle (composer box) for positioning. */
  anchorTop: number;
  /** Server IDs already selected (dedup: hide them from results). */
  selectedServerIds: string[];
  onSelect: (option: McpMentionOption) => void;
  onAddMcp: () => void;
  /** P0 §2: the SHARED catalog (hook state) — one source for render + keys. */
  items?: McpMentionOption[];
  itemsReady?: boolean;
}

type ListState =
  | { status: "loading" }
  | { status: "ready"; items: McpMentionOption[] }
  | { status: "error" };


/** Rank: alias/name prefix match first, then substring, then the rest. */
function rank(items: McpMentionOption[], query: string): McpMentionOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const score = (item: McpMentionOption): number => {
    const alias = item.alias.toLowerCase();
    const name = item.name.toLowerCase();
    if (alias === q || name === q) return 0;
    if (alias.startsWith(q) || name.startsWith(q)) return 1;
    if (alias.includes(q) || name.includes(q)) return 2;
    return 3;
  };
  return items
    .map((item) => ({ item, s: score(item) }))
    .filter((x) => x.s < 3)
    .sort((a, b) => a.s - b.s || a.item.alias.localeCompare(b.item.alias))
    .map((x) => x.item);
}

export function McpMentionPicker({ open, query, anchorTop, selectedServerIds, onSelect, onAddMcp, items, itemsReady = true }: McpMentionPickerProps) {
  const [state, setState] = useState<ListState>({ status: "loading" });
  const [activeIdx, setActiveIdx] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  // Fallback fetch only when no shared items were provided.
  useEffect(() => {
    if (!open || items != null) return;
    let cancelled = false;
    fetchMentions()
      .then((fetched) => { if (!cancelled) setState({ status: "ready", items: fetched }); })
      .catch(() => { if (!cancelled) setState({ status: "error" }); });
    return () => { cancelled = true; };
  }, [open, items]);

  // ONE shared row computation (P0 §2): the same array the composer's key
  // handler indexes into, so the highlighted row is always the Enter row.
  const usingShared = items != null;
  const { rows: visible, showAddMcp } = usingShared
    ? pickerRows(items!, query, selectedServerIds, itemsReady)
    : state.status === "ready"
      ? pickerRows(state.items, query, selectedServerIds)
      : { rows: [] as McpMentionOption[], showAddMcp: false };
  const rowCount = visible.length + (showAddMcp ? 1 : 0);

  useEffect(() => { setActiveIdx(0); }, [query, state.status]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.children[activeIdx] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  if (!open) return null;

  return (
    <div
      className="mention-picker"
      role="combobox"
      aria-expanded
      aria-haspopup="listbox"
      aria-label="Mention an MCP server"
      style={{ bottom: `calc(100% + ${Math.abs(anchorTop)}px)` }}
    >
      {(state.status === "loading" || (usingShared && !itemsReady)) && <div className="mention-picker-empty">Loading MCP servers…</div>}
      {state.status === "error" && <div className="mention-picker-empty">Could not load MCP servers.</div>}
      {(state.status === "ready" || (usingShared && itemsReady)) && rowCount === 0 && (
        <div className="mention-picker-empty">No MCP servers match. Connect one to mention it.</div>
      )}
      <ul ref={listRef} role="listbox" aria-label="MCP servers">
        {visible.map((item, idx) => (
          <button
            type="button"
            key={item.serverId}
            role="option"
            aria-selected={idx === activeIdx}
            className={`mention-option${idx === activeIdx ? " active" : ""}`}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => onSelect(item)}
            onPointerEnter={() => setActiveIdx(idx)}
          >
            <span className="mention-name">@{item.alias}</span>
            <span className="mention-meta">
              {item.name}
              {" · "}
              {item.disabled
                ? "disabled"
                : item.connected
                  ? `${item.approvedCount} approved tool${item.approvedCount === 1 ? "" : "s"}`
                  : "not connected"}
            </span>
          </button>
        ))}
        {showAddMcp && (
          <button
            type="button"
            role="option"
            aria-selected={activeIdx === visible.length}
            className={`mention-option mention-add${activeIdx === visible.length ? " active" : ""}`}
            onPointerDown={(e) => e.preventDefault()}
            onClick={onAddMcp}
            onPointerEnter={() => setActiveIdx(visible.length)}
          >
            <span className="mention-name">＋ Add MCP…</span>
            <span className="mention-meta">Connect a new server</span>
          </button>
        )}
      </ul>
    </div>
  );
}

/** P0 §2 (picker rows): ONE ordered, filtered row array — the composer's key
 * handler and the picker's render both use it, so Enter/Tab always act on
 * the row the user sees. `visibleRows` = selectable options; the Add row,
 * when shown, is index `visibleRows.length`. */
export function pickerRows(items: McpMentionOption[], query: string, selectedServerIds: string[], itemsReady = true): { rows: McpMentionOption[]; showAddMcp: boolean } {
  const selected = new Set(selectedServerIds);
  const rows = rank(items.filter((i) => !selected.has(i.serverId)), query);
  // P0 §2: the Add row exists ONLY when the catalog has resolved AND no
  // server matches the query — matching rows always take keyboard priority,
  // so ArrowDown lands on an option, never on "open Settings".
  const showAddMcp = itemsReady && rows.length === 0;
  return { rows, showAddMcp };
}

/** Keyboard wiring shared with the composer's key handler. Returns true when the key was consumed. */
export function mentionPickerKey(e: React.KeyboardEvent, rowCount: number, activeIdx: number, setActiveIdx: (n: number) => void, onPick: () => void, onClose: () => void): boolean {
  if (rowCount === 0) return false;
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      setActiveIdx(Math.min(rowCount - 1, activeIdx + 1));
      return true;
    case "ArrowUp":
      e.preventDefault();
      setActiveIdx(Math.max(0, activeIdx - 1));
      return true;
    case "Enter":
    case "Tab":
      if (rowCount > 0) {
        e.preventDefault();
        onPick();
        return true;
      }
      return false;
    case "Escape":
      e.preventDefault();
      onClose();
      return true;
    default:
      return false;
  }
}
