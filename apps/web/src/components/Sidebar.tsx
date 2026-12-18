import { useMemo, useState } from "react";
import type { Chat } from "@noesis/contracts";

interface SidebarProps {
  chats: Chat[];
  activeChatId: string | null;
  open: boolean;
  onSelect: (chatId: string) => void;
  onNew: (temporary?: boolean) => void;
  onDelete: (chatId: string) => void;
  onOpenSettings: () => void;
  onClose: () => void;
}

function groupByDate(chats: Chat[]): Array<{ label: string; chats: Chat[] }> {
  const groups = new Map<string, Chat[]>();
  const now = new Date();
  const today = now.toDateString();
  const yesterday = new Date(now.getTime() - 86_400_000).toDateString();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);

  for (const chat of chats) {
    const d = new Date(chat.updatedAt);
    let label: string;
    if (d.toDateString() === today) label = "Today";
    else if (d.toDateString() === yesterday) label = "Yesterday";
    else if (d > weekAgo) label = "Previous 7 days";
    else label = "Older";
    const list = groups.get(label) ?? [];
    list.push(chat);
    groups.set(label, list);
  }

  const order = ["Today", "Yesterday", "Previous 7 days", "Older"];
  return order
    .filter((label) => groups.has(label))
    .map((label) => ({ label, chats: groups.get(label)! }));
}

export function Sidebar({ chats, activeChatId, open, onSelect, onNew, onDelete, onOpenSettings, onClose }: SidebarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [menuChatId, setMenuChatId] = useState<string | null>(null);
  const groups = useMemo(() => groupByDate(chats), [chats]);

  if (collapsed) {
    return (
      <aside className="sidebar collapsed" aria-label="Chat history (collapsed)">
        <div className="sidebar-header">
          <button className="icon-btn" onClick={() => setCollapsed(false)} aria-label="Expand sidebar">◈</button>
        </div>
      </aside>
    );
  }

  return (
    <aside className={`sidebar ${open ? "open" : ""}`} aria-label="Chat history">
      <div className="sidebar-header">
        <button className="icon-btn" onClick={() => { setCollapsed(true); onClose(); }} aria-label="Collapse sidebar">◈</button>
        <span className="brand">Noesis</span>
        <div style={{ flex: 1 }} />
        <button className="icon-btn" onClick={onOpenSettings} aria-label="Settings">⚙</button>
      </div>
      <div className="sidebar-body">
        <button className="btn primary" style={{ width: "100%", marginBottom: 12 }} onClick={() => onNew(false)}>
          + New chat
        </button>
        <button className="btn ghost" style={{ width: "100%", marginBottom: 12 }} onClick={() => onNew(true)} title="Not saved to history, search, memory or backups; expires automatically">
          ⏱ Temporary chat
        </button>
        {groups.map((group) => (
          <div key={group.label}>
            <div className="date-group-label">{group.label}</div>
            {group.chats.map((chat) => (
              <div
                key={chat.id}
                className={`chat-item ${chat.id === activeChatId ? "active" : ""}`}
                role="button"
                tabIndex={0}
                onClick={() => onSelect(chat.id)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onSelect(chat.id); }}
              >
                <span className="title">{chat.title}</span>
                <button
                  className="icon-btn"
                  aria-label={`Options for ${chat.title}`}
                  onClick={(e) => { e.stopPropagation(); setMenuChatId(menuChatId === chat.id ? null : chat.id); }}
                >
                  ⋮
                </button>
                {menuChatId === chat.id && (
                  <div className="popover" style={{ position: "absolute", right: 8, zIndex: 60 }} role="menu">
                    <button className="btn ghost" style={{ width: "100%" }} onClick={() => { onDelete(chat.id); setMenuChatId(null); }}>
                      Delete
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
        {chats.length === 0 && (
          <p style={{ color: "var(--text-muted)", fontSize: 13, padding: "12px 10px" }}>No chats yet.</p>
        )}
      </div>
    </aside>
  );
}
