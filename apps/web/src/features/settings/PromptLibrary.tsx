import { useEffect, useState } from "react";
import { api } from "../../api.js";

interface PromptLibraryProps {
  onError: (msg: string | null) => void;
}

type PresetRow = { id: string; name: string; content: string; updated_at: string };

/**
 * Prompt library (audit phase 3): reusable prompts that enter a draft ONLY
 * when the user inserts them — never persistent instructions, never silent
 * context. Owner-scoped via the existing /prompt-presets endpoints (create,
 * list, edit, delete).
 */
export function PromptLibrary({ onError }: PromptLibraryProps) {
  const [presets, setPresets] = useState<PresetRow[]>([]);
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("");
  const [newContent, setNewContent] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = await api.listPromptPresets();
      setPresets((res.presets as unknown as PresetRow[]) ?? []);
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async () => {
    if (!newName.trim() || !newContent.trim()) return;
    setBusy(true);
    try {
      await api.createPromptPreset(newName.trim(), newContent.trim());
      setNewName("");
      setNewContent("");
      await load();
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const duplicate = async (p: PresetRow) => {
    setBusy(true);
    try {
      await api.createPromptPreset(`${p.name} (copy)`, p.content);
      await load();
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const q = query.trim().toLowerCase();
  const visible = q
    ? presets.filter((p) => p.name.toLowerCase().includes(q) || p.content.toLowerCase().includes(q))
    : presets;

  return (
    <div>
      <h2 style={{ margin: "0 0 4px" }}>Prompt library</h2>
      <p style={{ marginTop: 0, color: "var(--text-muted)", fontSize: 13 }}>
        Reusable prompts inserted into any draft on demand — from the composer's Prompts control or by copying here.
        They are never added to context automatically.
      </p>

      <div className="field">
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          placeholder="Prompt name"
          aria-label="Prompt name"
          style={{ marginBottom: 6 }}
        />
        <textarea
          value={newContent}
          onChange={(e) => setNewContent(e.target.value)}
          placeholder="Reusable prompt text…"
          aria-label="Prompt content"
          rows={3}
        />
        <button
          className="btn primary"
          style={{ marginTop: 6 }}
          disabled={busy || !newName.trim() || !newContent.trim()}
          onClick={() => void create()}
        >
          {busy ? "Saving…" : "Save prompt"}
        </button>
      </div>

      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search saved prompts…"
        aria-label="Search prompts"
        style={{ margin: "12px 0 8px", width: "100%", boxSizing: "border-box" }}
      />

      {visible.length === 0 ? (
        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
          {presets.length === 0 ? "No saved prompts yet — create your first one above." : "No prompts match this search."}
        </p>
      ) : (
        visible.map((p) => (
          <PresetRowView key={p.id} preset={p} onReload={load} onError={onError} onDuplicate={() => void duplicate(p)} />
        ))
      )}
    </div>
  );
}

function PresetRowView({ preset, onReload, onError, onDuplicate }: { preset: PresetRow; onReload: () => Promise<void>; onError: (m: string | null) => void; onDuplicate: () => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(preset.name);
  const [content, setContent] = useState(preset.content);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!name.trim() || !content.trim()) return;
    setBusy(true);
    try {
      await api.updatePromptPreset(preset.id, name.trim(), content.trim());
      setEditing(false);
      await onReload();
      onError(null);
    } catch (err) {
      onError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel-list-row" style={{ marginBottom: 8, display: "block" }}>
      {editing ? (
        <div style={{ display: "grid", gap: 6 }}>
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label={`Edit prompt name ${preset.id}`} />
          <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={3} aria-label={`Edit prompt content ${preset.id}`} />
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn primary" onClick={() => void save()} disabled={busy || !name.trim() || !content.trim()}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button className="btn" onClick={() => { setEditing(false); setName(preset.name); setContent(preset.content); }}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
            <strong style={{ fontSize: 13 }}>{preset.name}</strong>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              updated {new Date(preset.updated_at).toLocaleDateString()}
            </span>
            <div style={{ flex: 1 }} />
            <button
              className="icon-btn"
              aria-label={`Edit prompt ${preset.name}`}
              onClick={() => {
                // Sync from props so editing reflects the row's current
                // content, not a stale value from a previous attempt.
                setName(preset.name);
                setContent(preset.content);
                setEditing(true);
              }}
            >✎</button>
            <button className="icon-btn" aria-label={`Duplicate prompt ${preset.name}`} title="Duplicate" onClick={onDuplicate}>⧉</button>
            <button
              className="icon-btn"
              aria-label={`Delete prompt ${preset.name}`}
              onClick={async () => {
                try {
                  await api.deletePromptPreset(preset.id);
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
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
            {preset.content.length > 140 ? `${preset.content.slice(0, 140)}…` : preset.content}
          </div>
        </>
      )}
    </div>
  );
}
