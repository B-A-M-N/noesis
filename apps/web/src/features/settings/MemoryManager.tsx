import { useEffect, useState } from "react";
import { api } from "../../api.js";

interface MemoryManagerProps {
  onError: (msg: string | null) => void;
}

type MemoryRow = { id: string; content: string; scope: string; scope_id: string | null; updated_at: string };

/**
 * Memories (audit phase 2): scope-aware management over the EXISTING
 * /memories endpoints — no second storage system. Scope is displayed on
 * every row and selectable at creation (global/project/chat). Temporary
 * chats exclude saved memories; owner instructions do NOT — the surface
 * says exactly that rather than overpromising.
 */
export function MemoryManager({ onError }: MemoryManagerProps) {
  const [scopeFilter, setScopeFilter] = useState<"all" | "global" | "project" | "chat">("all");
  const [memories, setMemories] = useState<MemoryRow[]>([]);
  const [projects, setProjects] = useState<Array<Record<string, unknown>>>([]);
  const [chats, setChats] = useState<Array<{ id: string; title: string }>>([]);
  const [newText, setNewText] = useState("");
  const [newScope, setNewScope] = useState<"global" | "project" | "chat">("global");
  const [newScopeId, setNewScopeId] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = scopeFilter === "all"
        ? await api.listMemories()
        : await api.listMemories(scopeFilter);
      setMemories((res.memories as unknown as MemoryRow[]) ?? []);
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeFilter]);

  useEffect(() => {
    void (async () => {
      try {
        const [pr, cr] = await Promise.all([api.listProjects(true), api.listChats()]);
        setProjects(pr.projects);
        setChats(cr.chats);
      } catch {
        // Project list is only needed for the create-form selector.
      }
    })();
  }, []);

  const create = async () => {
    if (!newText.trim()) return;
    if (newScope !== "global" && !newScopeId.trim()) return;
    setBusy(true);
    try {
      await api.createMemory({ content: newText.trim(), scope: newScope, scopeId: newScope === "global" ? null : newScopeId.trim() });
      setNewText("");
      setNewScopeId("");
      await load();
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h2 style={{ margin: "0 0 4px" }}>Memories</h2>
      <p style={{ marginTop: 0, color: "var(--text-muted)", fontSize: 13 }}>
        Saved facts retrieved according to their scope. Global memories reach ordinary conversations; project memories
        apply within their project; chat memories within their chat. Temporary chats exclude saved memories — but your
        account-wide instructions still apply there.
      </p>

      <div style={{ display: "flex", gap: 6, marginBottom: 10, alignItems: "center", flexWrap: "wrap" }}>
        <select value={scopeFilter} onChange={(e) => setScopeFilter(e.target.value as typeof scopeFilter)} aria-label="Memory scope filter">
          <option value="all">All memories</option>
          <option value="global">Global</option>
          <option value="project">Project</option>
          <option value="chat">Chat</option>
        </select>
        <select value={newScope} onChange={(e) => setNewScope(e.target.value as typeof newScope)} aria-label="New memory scope">
          <option value="global">New: global</option>
          <option value="project">New: project</option>
          <option value="chat">New: chat</option>
        </select>
        {newScope === "project" && (
          <select value={newScopeId} onChange={(e) => setNewScopeId(e.target.value)} aria-label="Memory project">
            <option value="">Select project…</option>
            {projects.map((p) => (
              <option key={String(p["id"])} value={String(p["id"])}>{String(p["name"])}</option>
            ))}
          </select>
        )}
        {newScope === "chat" && (
          <select value={newScopeId} onChange={(e) => setNewScopeId(e.target.value)} aria-label="Memory chat" style={{ width: 240 }}>
            <option value="">Select a chat…</option>
            {chats.map((c) => (
              <option key={c.id} value={c.id}>{c.title || c.id}</option>
            ))}
          </select>
        )}
      </div>
      <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
        <input
          value={newText}
          onChange={(e) => setNewText(e.target.value)}
          placeholder="Add a memory note…"
          aria-label="New memory"
          style={{ flex: 1 }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && newText.trim()) void create();
          }}
        />
        <button className="btn primary" disabled={busy || !newText.trim() || (newScope !== "global" && !newScopeId.trim())} onClick={() => void create()}>
          {busy ? "Saving…" : "Add"}
        </button>
      </div>
      {memories.map((m) => (
        <MemoryRowView key={m.id} memory={m} onReload={load} onError={onError} />
      ))}
    </div>
  );
}

function MemoryRowView({ memory, onReload, onError }: { memory: MemoryRow; onReload: () => Promise<void>; onError: (m: string | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memory.content);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      await api.updateMemory(memory.id, text.trim());
      setEditing(false);
      await onReload();
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <div className="panel-list-row" style={{ marginBottom: 6, display: "grid", gap: 6 }}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={5000} aria-label={`Edit memory ${memory.id}`} style={{ width: "100%" }} />
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="btn primary" style={{ fontSize: 12 }} onClick={() => void save()} disabled={busy || text.trim() === ""}>
            {busy ? "Saving…" : "Save"}
          </button>
          <button type="button" className="btn" style={{ fontSize: 12 }} onClick={() => { setEditing(false); setText(memory.content); }}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="panel-list-row" style={{ marginBottom: 6 }}>
      <span className="scope-badge" style={{ marginRight: 8 }}>{memory.scope}</span>
      <span style={{ fontSize: 13, flex: 1 }}>{memory.content}</span>
      <button className="icon-btn" aria-label={`Edit memory: ${memory.content.slice(0, 40)}`} title="Edit memory" onClick={() => { setText(memory.content); setEditing(true); }}>✎</button>
      <button
        className="icon-btn"
        aria-label="Delete memory"
        onClick={async () => {
          try {
            await api.deleteMemory(memory.id);
            await onReload();
            onError(null);
          } catch (err) {
            onError(String(err));
          }
        }}
      >
        ✕
      </button>
    </div>
  );
}
