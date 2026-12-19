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
        <div key={String(m["id"])} className="panel-list-row" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13 }}>{String(m["content"])}</span>
          <button
            className="icon-btn"
            aria-label="Delete memory"
            onClick={async () => {
              await api.deleteMemory(String(m["id"]));
              await loadMemories();
            }}
          >
            ✕
          </button>
        </div>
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
