import { useEffect, useMemo, useRef, useState } from "react";
import type { Chat } from "@noesis/contracts";
import { api } from "../api.js";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog.js";
import { NoesisMark, NoesisWordmark } from "./NoesisMark.js";

export interface ProjectSummary {
  id: string;
  name: string;
  instructions?: string;
  icon?: string | null;
  color?: string | null;
  archived?: number;
  chat_count?: number;
}

interface SidebarProps {
  chats: Chat[];
  projects: ProjectSummary[];
  activeChatId: string | null;
  activeProjectId: string | null;
  open: boolean;
  onSelect: (chatId: string, branchId?: string, messageId?: string) => void;
  onSelectProject: (projectId: string | null) => void;
  onCreateProject: (input: { name: string; icon?: string; color?: string }) => Promise<void>;
  onArchiveProject: (projectId: string, archived: boolean) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  /** Project settings saved — parent refreshes project labels/instructions. */
  onProjectsChanged?: () => void;
  onNew: (temporary?: boolean, projectId?: string | null) => void;
  onRename: (chatId: string, title: string) => Promise<void>;
  onPin: (chatId: string, pinned: boolean) => Promise<void>;
  onArchive: (chatId: string, archived: boolean) => Promise<void>;
  onMoveChatToProject?: (chatId: string, projectId: string | null) => Promise<void>;
  onExportChat: (chatId: string) => Promise<void>;
  onExportChatMarkdown?: (chatId: string) => Promise<void>;
  onImportChat?: (payload: Record<string, unknown>) => Promise<void>;
  onDelete: (chatId: string) => void;
  onOpenSettings: () => void;
  onLogout?: () => Promise<void>;
  onClose: () => void;
  /** §4: desktop collapsed preference, owned by App (persisted). */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
}

function groupByDate(chats: Chat[]): Array<{ label: string; chats: Chat[] }> {
  const pinned = chats.filter((c) => c.pinned);
  const rest = chats.filter((c) => !c.pinned);
  const groups = new Map<string, Chat[]>();
  const now = new Date();
  const today = now.toDateString();
  const yesterday = new Date(now.getTime() - 86_400_000).toDateString();
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);

  for (const chat of rest) {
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

  const out: Array<{ label: string; chats: Chat[] }> = [];
  if (pinned.length > 0) out.push({ label: "Pinned", chats: pinned });
  for (const label of ["Today", "Yesterday", "Previous 7 days", "Older"]) {
    if (groups.has(label)) out.push({ label, chats: groups.get(label)! });
  }
  return out;
}

export function Sidebar({
  chats,
  projects,
  activeChatId,
  activeProjectId,
  open,
  onSelect,
  onSelectProject,
  onCreateProject,
  onArchiveProject,
  onDeleteProject,
  onProjectsChanged,
  onNew,
  onRename,
  onPin,
  onArchive,
  onMoveChatToProject,
  onExportChat,
  onExportChatMarkdown,
  onImportChat,
  onDelete,
  onOpenSettings,
  onLogout,
  onClose,
  collapsed: collapsedProp,
  onCollapsedChange,
}: SidebarProps) {
  // §4: one source of truth. App passes the persisted preference; local
  // state remains only for callers that do not (tests, older embedders).
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const collapsed = collapsedProp ?? localCollapsed;
  const setCollapsed = (next: boolean) => {
    if (onCollapsedChange) onCollapsedChange(next);
    else setLocalCollapsed(next);
  };
  const [menuChatId, setMenuChatId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Array<Record<string, unknown>> | null>(null);
  const searchSeq = useRef(0);

  // Lightweight project creation dialog state
  const [showNewProject, setShowNewProject] = useState(false);
  const [projName, setProjName] = useState("");
  const [projIcon, setProjIcon] = useState("📁");
  const [showArchived, setShowArchived] = useState(false);
  const [archivedChats, setArchivedChats] = useState<Chat[]>([]);
  const [archivedProjects, setArchivedProjects] = useState<ProjectSummary[]>([]);
  const [editProjectId, setEditProjectId] = useState<string | null>(null);
  const [projectModels, setProjectModels] = useState<Array<{ id: string; label: string }>>([]);
  const [importError, setImportError] = useState<string | null>(null);

  useEffect(() => {
    if (!showArchived) return;
    let cancelled = false;
    void Promise.all([api.listChats(true), api.listProjects(true)])
      .then(([chatsRes, projRes]) => {
        if (!cancelled) {
          setArchivedChats(chatsRes.chats.filter((c) => c.archived));
          setArchivedProjects(
            (projRes.projects as unknown as ProjectSummary[]).filter((p) => Number(p.archived ?? 0) === 1),
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showArchived, chats, projects]);

  // Optional search filters (audit P2 §search): project and date range.
  // Model filter is available through searchFiltered but has no quick input
  // here — the model picker is chat-scoped, project/date answer the common
  // "where did I discuss X" cases.
  const [searchFrom, setSearchFrom] = useState("");
  const [searchTo, setSearchTo] = useState("");
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    const seq = ++searchSeq.current;
    const t = window.setTimeout(() => {
      void api
        .searchFiltered(q, {
          projectId: activeProjectId ?? undefined,
          // <input type="date"> yields YYYY-MM-DD; the contract requires
          // full ISO timestamps — expand to inclusive UTC day bounds or
          // every filtered search 400s.
          from: searchFrom ? `${searchFrom}T00:00:00.000Z` : undefined,
          to: searchTo ? `${searchTo}T23:59:59.999Z` : undefined,
        })
        .then((res) => {
          if (searchSeq.current === seq) setSearchResults(res.results);
        })
        .catch(() => {
          if (searchSeq.current === seq) setSearchResults([]);
        });
    }, 200);
    return () => window.clearTimeout(t);
  }, [searchQuery, activeProjectId, searchFrom, searchTo]);

  const visibleChats = useMemo(
    () => (activeProjectId ? chats.filter((c) => c.projectId === activeProjectId) : chats.filter((c) => !c.archived)),
    [chats, activeProjectId],
  );
  const groups = useMemo(() => groupByDate(visibleChats), [visibleChats]);

  if (collapsed && !open) {
    return (
      <aside className="sidebar collapsed" aria-label="Chat history (collapsed)">
        <div className="sidebar-header">
          <button className="icon-btn" onClick={() => setCollapsed(false)} aria-label="Expand sidebar">
            <NoesisMark size={22} label="Noesis" />
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside className={`sidebar ${open ? "open" : ""}`} aria-label="Chat history">
      <div className="sidebar-header">
        <button
          className="icon-btn"
          onClick={() => {
            if (open) {
              onClose();
            } else {
              setCollapsed(true);
            }
          }}
          aria-label="Collapse sidebar"
        >
          <NoesisMark size={24} />
        </button>
        <NoesisWordmark width={96} height={14} />
        <div style={{ flex: 1 }} />
        <button
          className="icon-btn"
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
          aria-label="Settings"
        >
          ⚙
        </button>
        {onLogout && (
          <button
            className="icon-btn"
            onClick={() => void onLogout()}
            aria-label="Sign out"
            title="Sign out"
            style={{ fontSize: 12 }}
          >
            ⎋
          </button>
        )}
      </div>
      <div className="sidebar-body">
        <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
          <button
            className="btn primary"
            style={{ flex: 1 }}
            onClick={() => onNew(false, activeProjectId)}
          >
            + New chat
          </button>
          <button
            className="btn ghost"
            onClick={() => onNew(true, null)}
            title="Temporary chat: not saved to history, search, memory or backups; expires automatically"
            aria-label="New temporary chat"
          >
            ⏱ Temp
          </button>
        </div>

        <input
          type="search"
          className="sidebar-search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search conversations…"
          aria-label="Search conversations"
          style={{ width: "100%", marginBottom: 10, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)" }}
        />

        {searchQuery.trim() !== "" && (
          <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
            <input
              type="date"
              value={searchFrom}
              onChange={(e) => setSearchFrom(e.target.value)}
              aria-label="Search from date"
              title="From date (optional)"
              style={{ flex: 1, fontSize: 11, padding: "3px 5px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)" }}
            />
            <input
              type="date"
              value={searchTo}
              onChange={(e) => setSearchTo(e.target.value)}
              aria-label="Search to date"
              title="To date (optional)"
              style={{ flex: 1, fontSize: 11, padding: "3px 5px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)" }}
            />
          </div>
        )}

        {searchResults !== null ? (
          <div>
            <div className="date-group-label">Search results ({searchResults.length})</div>
            {searchResults.length === 0 ? (
              <p style={{ fontSize: 12, color: "var(--text-muted)", padding: "6px 8px" }}>No matching messages.</p>
            ) : (
              searchResults.map((r) => (
                <button
                  key={String(r["id"])}
                  className="chat-item"
                  style={{ width: "100%", textAlign: "left", flexDirection: "column", alignItems: "flex-start" }}
                  onClick={() => {
                    onSelect(
                      String(r["chat_id"]),
                      r["branch_id"] ? String(r["branch_id"]) : undefined,
                      r["id"] ? String(r["id"]) : undefined,
                    );
                    setSearchQuery("");
                  }}
                >
                  <span className="title">{String(r["chat_title"] ?? "Chat")}</span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", width: "100%" }}>
                    {String(r["content"] ?? "").slice(0, 80)}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <>
            {/* Projects section (§3.4) */}
            <div style={{ marginBottom: 12 }}>
              <div className="date-group-label" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span>Projects</span>
                <button
                  className="icon-btn"
                  aria-label="New project"
                  title="Create project"
                  onClick={() => setShowNewProject((v) => !v)}
                  style={{ fontSize: 12, padding: "0 4px" }}
                >
                  +
                </button>
              </div>
              {showNewProject && (
                <div style={{ padding: 8, border: "1px solid var(--border)", borderRadius: 8, marginBottom: 8 }}>
                  <input
                    value={projName}
                    onChange={(e) => setProjName(e.target.value)}
                    placeholder="Project name"
                    aria-label="Project name"
                    style={{ width: "100%", marginBottom: 6, padding: "4px 6px" }}
                  />
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      value={projIcon}
                      onChange={(e) => setProjIcon(e.target.value)}
                      aria-label="Project icon"
                      style={{ width: 42, padding: "4px 6px" }}
                    />
                    <button
                      className="btn primary"
                      style={{ flex: 1, fontSize: 12 }}
                      disabled={!projName.trim()}
                      onClick={async () => {
                        await onCreateProject({ name: projName.trim(), icon: projIcon.trim() || "📁" });
                        setProjName("");
                        setShowNewProject(false);
                      }}
                    >
                      Create
                    </button>
                  </div>
                </div>
              )}
              {activeProjectId && (
                <button
                  className="btn ghost"
                  style={{ width: "100%", fontSize: 12, justifyContent: "flex-start", marginBottom: 4 }}
                  onClick={() => onSelectProject(null)}
                >
                  ← All chats
                </button>
              )}
              {projects.map((p) => (
                <div
                  key={p.id}
                  className={`project-item ${p.id === activeProjectId ? "active" : ""}`}
                  style={{ display: "flex", alignItems: "center", gap: 4, padding: "2px 4px", borderRadius: 6 }}
                >
                  <button
                    className="btn ghost"
                    style={{ flex: 1, justifyContent: "flex-start", padding: "4px 6px", textAlign: "left", overflow: "hidden" }}
                    onClick={() => {
                      onSelectProject(p.id);
                      onClose();
                    }}
                  >
                    <span>{p.icon || "📁"}</span>{" "}
                    <span className="title">{p.name}</span>
                  </button>
                  <button
                    className="icon-btn"
                    aria-label={`Edit project ${p.name}`}
                    title="Project settings"
                    onClick={() => {
                      // Model rows for the default-model dropdown; cached per open.
                      void api.listModels().then((res) => {
                        const rows = (res.models ?? []) as unknown as Array<{ id?: string; connection_id?: string; model_id?: string; connection_name?: string }>;
                        setProjectModels(
                          rows
                            .filter((m) => m.id && m.connection_id && m.model_id)
                            .map((m) => ({ id: m.id!, label: m.connection_name ? `${m.model_id} — ${m.connection_name}` : `${m.model_id}` })),
                        );
                      }).catch(() => setProjectModels([]));
                      setEditProjectId(p.id);
                    }}
                    style={{ fontSize: 11 }}
                  >
                    ⚙
                  </button>
                  <button
                    className="icon-btn"
                    aria-label={`Archive project ${p.name}`}
                    title="Archive project"
                    onClick={() => void onArchiveProject(p.id, true)}
                    style={{ fontSize: 11 }}
                  >
                    📦
                  </button>
                  <button
                    className="icon-btn"
                    aria-label={`Delete project ${p.name}`}
                    title="Delete project (keeps chats)"
                    onClick={() => void onDeleteProject(p.id)}
                    style={{ fontSize: 11 }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>

            {groups.map((group) => (
              <div key={group.label}>
                <div className="date-group-label">{group.label}</div>
                {group.chats.map((chat) => (
                  <div
                    key={chat.id}
                    className={`chat-item ${chat.id === activeChatId ? "active" : ""}`}
                    style={{ position: "relative", display: "flex", alignItems: "center" }}
                  >
                    {renamingId === chat.id ? (
                      <form
                        style={{ flex: 1, display: "flex", gap: 4 }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (renameText.trim()) void onRename(chat.id, renameText.trim());
                          setRenamingId(null);
                        }}
                      >
                        <input
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          aria-label="Rename chat"
                          autoFocus
                          style={{ flex: 1, fontSize: 12 }}
                        />
                        <button type="submit" className="btn ghost" style={{ fontSize: 11, padding: "2px 6px" }}>
                          Save
                        </button>
                      </form>
                    ) : (
                      <button
                        className="btn ghost"
                        style={{ flex: 1, justifyContent: "flex-start", padding: "4px 6px", textAlign: "left", overflow: "hidden" }}
                        onClick={() => onSelect(chat.id)}
                      >
                        <span className="title">{chat.title}</span>
                      </button>
                    )}
                    <button
                      className="icon-btn"
                      aria-label={`Options for ${chat.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuChatId(menuChatId === chat.id ? null : chat.id);
                      }}
                    >
                      ⋮
                    </button>
                    {menuChatId === chat.id && (
                      <div className="popover" style={{ position: "absolute", right: 8, top: 32, zIndex: 60 }} role="menu">
                        <button
                          className="btn ghost"
                          style={{ width: "100%", justifyContent: "flex-start" }}
                          onClick={() => {
                            setRenamingId(chat.id);
                            setRenameText(chat.title);
                            setMenuChatId(null);
                          }}
                        >
                          Rename
                        </button>
                        <button
                          className="btn ghost"
                          style={{ width: "100%", justifyContent: "flex-start" }}
                          onClick={() => {
                            void onPin(chat.id, !chat.pinned);
                            setMenuChatId(null);
                          }}
                        >
                          {chat.pinned ? "Unpin" : "Pin"}
                        </button>
                        <button
                          className="btn ghost"
                          style={{ width: "100%", justifyContent: "flex-start" }}
                          onClick={() => {
                            void onArchive(chat.id, !chat.archived);
                            setMenuChatId(null);
                          }}
                        >
                          {chat.archived ? "Restore" : "Archive"}
                        </button>
                        <button
                          className="btn ghost"
                          style={{ width: "100%", justifyContent: "flex-start" }}
                          onClick={() => {
                            void onExportChat(chat.id);
                            setMenuChatId(null);
                          }}
                        >
                          Export JSON
                        </button>
                        {onExportChatMarkdown && (
                          <button
                            className="btn ghost"
                            style={{ width: "100%", justifyContent: "flex-start" }}
                            onClick={() => {
                              void onExportChatMarkdown(chat.id);
                              setMenuChatId(null);
                            }}
                          >
                            Export Markdown
                          </button>
                        )}
                        {onMoveChatToProject && projects.length > 0 && (
                          <label style={{ display: "block", padding: "4px 6px", fontSize: 11, color: "var(--text-muted)" }}>
                            Project
                            <select
                              aria-label={`Move ${chat.title} to project`}
                              value={chat.projectId ?? ""}
                              onChange={(e) => {
                                void onMoveChatToProject(chat.id, e.target.value || null);
                                setMenuChatId(null);
                              }}
                              style={{ width: "100%", marginTop: 2, fontSize: 11 }}
                            >
                              <option value="">Personal (no project)</option>
                              {projects.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                        <button
                          className="btn ghost"
                          style={{ width: "100%", justifyContent: "flex-start", color: "var(--danger)" }}
                          onClick={() => {
                            onDelete(chat.id);
                            setMenuChatId(null);
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))}
            {visibleChats.length === 0 && (
              <p style={{ color: "var(--text-muted)", fontSize: 13, padding: "12px 10px" }}>No chats yet.</p>
            )}

            <div style={{ marginTop: 14, paddingTop: 10, borderTop: "1px solid var(--border)", display: "flex", gap: 6 }}>
              <button
                className="btn ghost"
                style={{ flex: 1, fontSize: 11 }}
                onClick={() => setShowArchived((v) => !v)}
                aria-pressed={showArchived}
              >
                {showArchived ? "Hide archived" : "Archived"}
              </button>
              {onImportChat && (
                <button
                  className="btn ghost"
                  style={{ flex: 1, fontSize: 11 }}
                  onClick={() => {
                    const picker = document.createElement("input");
                    picker.type = "file";
                    picker.accept = "application/json,.json";
                    picker.onchange = async () => {
                      const file = picker.files?.[0];
                      if (!file) return;
                      setImportError(null);
                      try {
                        const parsed = JSON.parse(await file.text()) as Record<string, unknown>;
                        await onImportChat(parsed);
                      } catch (err) {
                        setImportError(err instanceof Error ? err.message : String(err));
                      }
                    };
                    picker.click();
                  }}
                >
                  Import JSON
                </button>
              )}
            </div>
            {importError && (
              <p style={{ fontSize: 11, color: "var(--danger)", padding: "4px 6px" }} role="alert">
                {importError}
              </p>
            )}
            {showArchived && (
              <div style={{ marginTop: 8 }}>
                <div className="date-group-label">Archived ({archivedChats.length})</div>
                {archivedChats.length === 0 ? (
                  <p style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 8px" }}>No archived chats.</p>
                ) : (
                  archivedChats.map((c) => (
                    <div key={c.id} className="chat-item-row" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <button
                        className="chat-item"
                        style={{ flex: 1, textAlign: "left" }}
                        onClick={() => {
                          onSelect(c.id);
                          onClose();
                        }}
                      >
                        <span className="title">{c.title}</span>
                      </button>
                      <button
                        className="btn ghost"
                        style={{ fontSize: 11, padding: "2px 6px" }}
                        onClick={async () => {
                          await onArchive(c.id, false);
                          setArchivedChats((prev) => prev.filter((x) => x.id !== c.id));
                        }}
                      >
                        Restore
                      </button>
                    </div>
                  ))
                )}
                <div className="date-group-label" style={{ marginTop: 8 }}>
                  Archived projects ({archivedProjects.length})
                </div>
                {archivedProjects.length === 0 ? (
                  <p style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 8px" }}>No archived projects.</p>
                ) : (
                  archivedProjects.map((p) => (
                    <div key={p.id} className="chat-item-row" style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ flex: 1, fontSize: 12, padding: "2px 6px" }}>
                        {p.icon || "📁"} {p.name}
                      </span>
                      <button
                        className="btn ghost"
                        style={{ fontSize: 11, padding: "2px 6px" }}
                        aria-label={`Restore project ${p.name}`}
                        onClick={async () => {
                          await onArchiveProject(p.id, false);
                          setArchivedProjects((prev) => prev.filter((x) => x.id !== p.id));
                        }}
                      >
                        Restore
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}
      </div>
      {editProjectId && (
        <ProjectSettingsDialog
          projectId={editProjectId}
          models={projectModels}
          onClose={() => setEditProjectId(null)}
          onSaved={() => {
            setEditProjectId(null);
            void (async () => {
              // Refresh the visible project list (name/icon may have changed).
              try {
                const res = await api.listProjects(true);
                setArchivedProjects((res.projects as unknown as ProjectSummary[]).filter((p) => Number(p.archived ?? 0) === 1));
              } catch { /* list refresh is best-effort */ }
            })();
            onProjectsChanged?.();
          }}
        />
      )}
    </aside>
  );
}
