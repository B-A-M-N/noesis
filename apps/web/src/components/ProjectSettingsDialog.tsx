import { useEffect, useState } from "react";
import { api } from "../api.js";

interface ProjectDetail {
  id: string;
  name: string;
  icon?: string | null;
  color?: string | null;
  instructions?: string | null;
  defaultModelRefId?: string | null;
  archived?: number | boolean;
}

interface ModelRow {
  id: string;
  label: string;
}

/** Project settings dialog: name, icon, project instructions, default model.
 * Backed by GET/PATCH /api/v1/projects/:id — previously create-only, so the
 * backend's project instructions and default-model support was unreachable. */
export function ProjectSettingsDialog({
  projectId,
  models,
  onClose,
  onSaved,
}: {
  projectId: string;
  models: ModelRow[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("📁");
  const [instructions, setInstructions] = useState("");
  const [defaultModelRefId, setDefaultModelRefId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.getProject(projectId);
        if (cancelled) return;
        const p = res.project as unknown as ProjectDetail;
        setProject(p);
        setName(p.name);
        setIcon(p.icon || "📁");
        setInstructions(p.instructions ?? "");
        // GET /projects/:id returns raw SQL columns (snake_case) — the
        // camelCase read was always "" so every save wiped the project's
        // default model.
        setDefaultModelRefId(
          String((p as unknown as Record<string, unknown>)["default_model_ref_id"] ?? p.defaultModelRefId ?? ""),
        );
      } catch {
        if (!cancelled) setError("Could not load the project.");
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  const save = async () => {
    setBusy(true);
    try {
      await api.updateProject(projectId, {
        name: name.trim(),
        icon: icon.trim() || "📁",
        instructions: instructions.trim() === "" ? null : instructions,
        defaultModelRefId: defaultModelRefId === "" ? null : defaultModelRefId,
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the project.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-label={`Project settings ${name || ""}`}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60 }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div style={{ background: "var(--surface, #1c1c1c)", border: "1px solid var(--border)", borderRadius: 10, padding: 16, width: "min(480px, 92vw)", maxHeight: "86vh", overflowY: "auto", display: "grid", gap: 10 }}>
        <h3 style={{ margin: 0 }}>Project settings</h3>
        {project === null && !error && <p role="status">Loading…</p>}
        {error && <div className="error-banner" role="alert">{error}</div>}
        {project && (
          <>
            <div style={{ display: "flex", gap: 8 }}>
              <label style={{ width: 70 }}>
                Icon
                <input value={icon} onChange={(e) => setIcon(e.target.value)} maxLength={8} style={{ width: "100%" }} />
              </label>
              <label style={{ flex: 1 }}>
                Name
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} style={{ width: "100%" }} />
              </label>
            </div>
            <label>
              Default model (new chats in this project)
              <select value={defaultModelRefId} onChange={(e) => setDefaultModelRefId(e.target.value)} style={{ width: "100%" }}>
                <option value="">No default</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
            </label>
            <label>
              Project instructions (applied to every chat in this project)
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                rows={6}
                maxLength={50_000}
                style={{ width: "100%" }}
                placeholder="Coding conventions, tone, constraints…"
              />
            </label>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
              <button type="button" className="primary" onClick={() => void save()} disabled={busy || name.trim() === ""}>
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
