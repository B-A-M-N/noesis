import { useEffect, useRef, useState } from "react";
import { api } from "../../api.js";

/** C4 (review §C4): ONE capability list shared with the runtime. `wired`
 * names the responsibilities the executor actually dispatches today
 * (investigation stages map architecturalReview/finalSynthesis; see
 * runs/investigation.ts stageResponsibility). The rest are stored but
 * inert — shown disabled with a note rather than as a placebo selector.
 * No paid title/classification calls are added just to light up rows. */
const RESPONSIBILITIES = [
  { key: "title", label: "Chat title generation", wired: false, note: "Titles derive from the turn model; routing not consumed by any stage yet." },
  { key: "summarization", label: "Summarization", wired: false, note: "Compaction uses the turn model; routing not consumed yet." },
  { key: "fileClassification", label: "File classification", wired: false, note: "Classification is deterministic today; routing not consumed yet." },
  { key: "evidenceExtraction", label: "Evidence extraction", wired: false, note: "Extraction uses the turn model; route only if a measured quality/cost benefit justifies the extra paid calls." },
  { key: "reasoning", label: "Reasoning support", wired: false, note: "Reasoning rides the turn destination; routing not consumed yet." },
  { key: "architecturalReview", label: "Architectural review stage", wired: true, note: "Consumed by the investigation critique stage." },
  { key: "finalSynthesis", label: "Final synthesis stage", wired: true, note: "Consumed by every investigation scope's synthesis stage (C1: this is the author the review-independence check compares against)." },
] as const;

type ResponsibilityKey = (typeof RESPONSIBILITIES)[number]["key"];

interface RoutingEntry {
  connectionId: string;
  modelId: string;
}

type RoutingDraft = Partial<Record<ResponsibilityKey, RoutingEntry>>;

interface ModelRow {
  connectionId: string;
  connectionName: string;
  modelId: string;
}

/** Settings → Model routing: maps internal subtask responsibilities to
 * specific models. Unconfigured responsibilities use the turn's model.
 * Routing never changes WHO is authorized: every routed call still
 * dispatches under the caller's own connection and budget. */
export function ModelRouting({ onError, onSettingsChanged }: { onError: (msg: string | null) => void; onSettingsChanged?: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<RoutingDraft>({});
  const [models, setModels] = useState<ModelRow[]>([]);
  const loadSeq = useRef(0);

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const [settingsRes, modelsRes] = await Promise.all([api.getSettings(), api.listModels()]);
      if (seq !== loadSeq.current) return;
      const raw = settingsRes.settings?.["modelRouting"];
      const config = raw && typeof raw === "object" ? (raw as { responsibilities?: RoutingDraft }) : null;
      setDraft(config?.responsibilities && typeof config.responsibilities === "object" ? config.responsibilities : {});
      setModels(
        (modelsRes.models ?? [])
          .map((m) => ({
            connectionId: String(m["connectionId"] ?? m["connection_id"] ?? ""),
            connectionName: String(m["connectionName"] ?? m["connection_name"] ?? m["connectionId"] ?? ""),
            modelId: String(m["modelId"] ?? m["model_id"] ?? ""),
          }))
          .filter((m) => m.connectionId && m.modelId),
      );
      setLoaded(true);
      onError(null);
    } catch {
      if (seq !== loadSeq.current) return;
      onError("Could not load model routing. Check your connection and retry.");
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      // Drop empty entries; the backend validates each against the live catalog.
      const responsibilities: RoutingDraft = {};
      for (const [key, entry] of Object.entries(draft)) {
        if (entry && entry.connectionId && entry.modelId) responsibilities[key as ResponsibilityKey] = entry;
      }
      await api.updateSettings({ modelRouting: Object.keys(responsibilities).length > 0 ? { responsibilities } : null });
      setMessage("Model routing saved.");
      setDraft(responsibilities);
      onSettingsChanged?.();
    } catch {
      setMessage("Could not save model routing. Check your connection and retry.");
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) {
    return <p role="status">Loading model routing…</p>;
  }
  return (
    <div>
      <h3>Model routing</h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Route internal subtasks to specific models — a cheap model for titles, a stronger one for final synthesis.
        Unconfigured subtasks use the model the turn was sent with. A configured model that is later deleted falls back
        to the turn's model automatically; routing never bypasses connection authorization or spending caps.
      </p>
      {RESPONSIBILITIES.map((r) => {
        const entry = draft[r.key];
        const value = entry ? `${entry.connectionId}::${entry.modelId}` : "";
        return (
          <div className="field" key={r.key} style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label style={{ flex: 1 }} htmlFor={`route-${r.key}`}>
              {r.label}
              {!r.wired && <span style={{ fontSize: 11, color: "var(--text-muted)" }}> (not yet enforced at runtime)</span>}
            </label>
            {r.note && <p style={{ fontSize: 11, color: "var(--text-muted)", margin: "2px 0 0", gridColumn: "2 / 3" }}>{r.note}</p>}
            <select
              id={`route-${r.key}`}
              value={value}
              disabled={!r.wired}
              onChange={(e) =>
                setDraft((d) => {
                  const next = { ...d };
                  if (!e.target.value) delete next[r.key];
                  else {
                    const [connectionId, modelId] = e.target.value.split("::");
                    if (connectionId && modelId) next[r.key] = { connectionId, modelId };
                  }
                  return next;
                })
              }
              style={{ maxWidth: 280 }}
            >
              <option value="">Use turn model (default)</option>
              {models.map((m) => (
                <option key={`${m.connectionId}::${m.modelId}`} value={`${m.connectionId}::${m.modelId}`}>
                  {m.connectionName} · {m.modelId}
                </option>
              ))}
            </select>
          </div>
        );
      })}
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button type="button" className="primary" onClick={() => void save()} disabled={saving}>
          {saving ? "Saving…" : "Save model routing"}
        </button>
        {message && <span role={message.includes("saved") ? "status" : "alert"} style={{ fontSize: 13 }}>{message}</span>}
      </div>
    </div>
  );
}
