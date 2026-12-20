import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";

export interface CommandPaletteAction {
  id: string;
  label: string;
  keywords?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  actions: CommandPaletteAction[];
  onSelectSearchResult: (chatId: string, branchId?: string, messageId?: string) => void;
  onClose: () => void;
}

export function CommandPalette({ open, actions, onSelectSearchResult, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Array<Record<string, unknown>>>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setResults([]);
      setSelectedIndex(0);
    } else if (previousFocusRef.current) {
      previousFocusRef.current.focus();
      previousFocusRef.current = null;
    }
  }, [open]);

  useEffect(() => {
    if (!open || !query.trim()) {
      setResults([]);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      void api
        .search(query.trim())
        .then((r) => {
          if (!cancelled) setResults(r.results ?? []);
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [open, query]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchedActions = actions
      .filter((a) => !q || a.label.toLowerCase().includes(q) || (a.keywords?.toLowerCase().includes(q) ?? false))
      .map((a) => ({
        id: `action:${a.id}`,
        title: a.label,
        subtitle: "Action",
        run: () => {
          onClose();
          a.run();
        },
      }));
    const matchedResults = results.map((r) => ({
      id: `msg:${String(r["id"])}`,
      title: String(r["chat_title"] ?? "Chat"),
      subtitle: String(r["content"] ?? "").slice(0, 90),
      run: () => {
        onClose();
        onSelectSearchResult(
          String(r["chat_id"]),
          r["branch_id"] ? String(r["branch_id"]) : undefined,
          r["id"] ? String(r["id"]) : undefined,
        );
      },
    }));
    return [...matchedActions, ...matchedResults];
  }, [actions, query, results, onClose, onSelectSearchResult]);

  useEffect(() => {
    setSelectedIndex((prev) => (items.length === 0 ? 0 : Math.min(prev, items.length - 1)));
  }, [items.length]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: 80,
        zIndex: 120,
      }}
    >
      <div
        className="panel-card"
        onClick={(e) => e.stopPropagation()}
        style={{ width: "min(520px, 92vw)", background: "var(--surface)", padding: 14, borderRadius: 10 }}
      >
        <input
          autoFocus
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (items.length > 0) setSelectedIndex((i) => (i + 1) % items.length);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              if (items.length > 0) setSelectedIndex((i) => (i - 1 + items.length) % items.length);
            } else if (e.key === "Enter") {
              if (items.length > 0) {
                e.preventDefault();
                items[selectedIndex]?.run();
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            }
          }}
          placeholder="Search conversations or choose an action…"
          aria-label="Command palette search"
          style={{
            width: "100%",
            padding: "8px 10px",
            marginBottom: 10,
            borderRadius: 6,
            border: "1px solid var(--border)",
            background: "var(--bg)",
            color: "var(--text)",
          }}
        />
        <div role="listbox" aria-label="Command palette results" style={{ maxHeight: 280, overflowY: "auto" }}>
          {items.length === 0 ? (
            <p style={{ fontSize: 12, color: "var(--text-muted)", padding: "6px 8px", margin: 0 }}>
              No matching actions or messages.
            </p>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                role="option"
                aria-selected={idx === selectedIndex}
                className={`chat-item ${idx === selectedIndex ? "active" : ""}`}
                style={{
                  width: "100%",
                  textAlign: "left",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  background: idx === selectedIndex ? "var(--surface-hover, rgba(128,128,128,0.16))" : undefined,
                }}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={item.run}
              >
                <span className="title">{item.title}</span>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{item.subtitle}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
