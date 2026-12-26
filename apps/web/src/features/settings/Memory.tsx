import { useEffect, useState } from "react";
import { api } from "../../api.js";

export interface MemoryTabProps {
  onError: (msg: string | null) => void;
}

export function Memory({ onError }: MemoryTabProps) {
  const [memories, setMemories] = useState<Array<Record<string, unknown>>>([]);
  const [newMemory, setNewMemory] = useState("");
  const [presets, setPresets] = useState<Array<{ id: string; name: string; content: string }>>([]);
  const [newPresetName, setNewPresetName] = useState("");
  const [newPresetContent, setNewPresetContent] = useState("");

  const loadMemories = async () => {
    try {
      const memRes = await api.listMemories();
      setMemories(memRes.memories);
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  const loadPresets = async () => {
    try {
      const presetRes = await api.listPromptPresets();
      setPresets(presetRes.presets);
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  useEffect(() => {
    void Promise.all([loadMemories(), loadPresets()]);
  }, []);

  return (
    <div>
      <h2 style={{ fontSize: 15, margin: "0 0 8px" }}>Saved memories</h2>
      <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
        Owner-approved notes injected into ordinary conversations (never temporary chats).
      </p>
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        <input
          value={newMemory}
          onChange={(e) => setNewMemory(e.target.value)}
          placeholder="Add a memory note…"
          aria-label="New memory"
          style={{ flex: 1 }}
        />
        <button
          className="btn primary"
          disabled={!newMemory.trim()}
          onClick={async () => {
            await api.createMemory({ content: newMemory.trim(), scope: "global" });
            setNewMemory("");
            await loadMemories();
          }}
        >
          Add
        </button>
      </div>
      {memories.map((m) => (
        <MemoryRow
          key={String(m["id"])}
          id={String(m["id"])}
          content={String(m["content"])}
          onReload={loadMemories}
        />
      ))}

      <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: "16px 0" }} />
      <h2 style={{ fontSize: 15, margin: "0 0 8px" }}>Prompt presets</h2>
      <div className="field">
        <input
          value={newPresetName}
          onChange={(e) => setNewPresetName(e.target.value)}
          placeholder="Preset name"
          aria-label="Preset name"
          style={{ marginBottom: 6 }}
        />
        <textarea
          value={newPresetContent}
          onChange={(e) => setNewPresetContent(e.target.value)}
          placeholder="Reusable prompt text…"
          aria-label="Preset content"
          rows={3}
        />
        <button
          className="btn primary"
          style={{ marginTop: 6 }}
          disabled={!newPresetName.trim() || !newPresetContent.trim()}
          onClick={async () => {
            await api.createPromptPreset(newPresetName.trim(), newPresetContent.trim());
            setNewPresetName("");
            setNewPresetContent("");
            await loadPresets();
          }}
        >
          Save preset
        </button>
      </div>
      {presets.map((p) => (
        <div key={p.id} className="panel-list-row" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13 }}>
            <strong>{p.name}</strong>: {p.content.slice(0, 60)}
          </span>
          <button
            className="icon-btn"
            aria-label={`Delete preset ${p.name}`}
            onClick={async () => {
              await api.deletePromptPreset(p.id);
              await loadPresets();
            }}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

/** One memory row with inline edit. PATCH /memories/:id existed server-side;
 * the UI was delete-only. */
function MemoryRow({ id, content, onReload }: { id: string; content: string; onReload: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(content);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    try {
      await api.updateMemory(id, text.trim());
      setEditing(false);
      await onReload();
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <div className="panel-list-row" style={{ marginBottom: 6, display: "grid", gap: 6 }}>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={5000} aria-label={`Edit memory ${id}`} style={{ width: "100%" }} />
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="primary" style={{ fontSize: 12 }} onClick={() => void save()} disabled={busy || text.trim() === ""}>
            {busy ? "Saving…" : "Save"}
          </button>
          <button type="button" style={{ fontSize: 12 }} onClick={() => { setEditing(false); setText(content); }}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="panel-list-row" style={{ marginBottom: 6 }}>
      <span style={{ fontSize: 13, flex: 1 }}>{content}</span>
      <button
        className="icon-btn"
        aria-label={`Edit memory: ${content.slice(0, 40)}`}
        title="Edit memory"
        onClick={() => { setText(content); setEditing(true); }}
      >
        ✎
      </button>
      <button
        className="icon-btn"
        aria-label="Delete memory"
        onClick={async () => {
          await api.deleteMemory(id);
          await onReload();
        }}
      >
        ✕
      </button>
    </div>
  );
}
