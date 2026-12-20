import { useEffect, useRef, useState } from "react";
import { api } from "../../api.js";

// "Auto" here means "no owner default saved": nothing is transmitted for
// plain Default sends and the provider's own behavior applies. Distinct from
// the composer's "Default" (inherit what this control saves).
const EFFORT_OPTIONS = [
  { value: "", label: "Auto (no saved default)" },
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Max" },
] as const;

interface GeneralProps {
  onError: (msg: string | null) => void;
  onSettingsChanged?: () => void;
}

/**
 * Settings → General: the owner-wide Default reasoning preference.
 *
 * One save path (PUT /api/v1/settings with defaultEffort) through the
 * canonical scoped preference store. Chat/model preferences and one-turn
 * composer overrides take priority; this is the fallback for a plain
 * "Default" selection. The composer stays the single source of the
 * per-turn choice — this only changes what "Default" inherits.
 */
export function General({ onError, onSettingsChanged }: GeneralProps) {
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState<string>(""); // persisted value ("")
  const [choice, setChoice] = useState<string>(""); // editable value ("")
  const [saving, setSaving] = useState(false);
  const loadSeq = useRef(0);

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await api.getSettings();
      if (seq !== loadSeq.current) return; // stale load from a previous session/view
      const raw = res.settings?.["defaultEffort"];
      const value = typeof raw === "string" && EFFORT_OPTIONS.some((o) => o.value === raw) ? raw : "";
      setSaved(value);
      setChoice(value);
      setLoaded(true);
      onError(null);
    } catch {
      if (seq !== loadSeq.current) return;
      onError("Could not load settings. Check your connection and retry.");
      setLoaded(true);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dirty = choice !== saved;

  const save = async (next: string) => {
    if (saving) return;
    setSaving(true);
    try {
      await api.updateSettings({ defaultEffort: next === "" ? null : next });
      setSaved(next);
      setChoice(next);
      onError(null);
      onSettingsChanged?.();
    } catch {
      // Keep the prior active value and the editable choice; no false "Saved".
      onError("Saving the default reasoning failed. Your previous setting is still active — retry.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <h2 style={{ fontSize: 16, margin: "0 0 4px" }}>Default reasoning</h2>
      <p style={{ margin: "0 0 12px", color: "var(--muted, #9a9a9a)", fontSize: 13 }}>
        Applies when the composer is left on <strong>Default</strong>. A chat-specific or model-specific preference, or an
        explicit choice for one message, always wins. Higher effort allows deeper analysis; simple questions can still get
        concise answers.
      </p>
      {!loaded ? (
        <p style={{ color: "var(--muted, #9a9a9a)", fontSize: 13 }}>Loading…</p>
      ) : (
        <>
          <label htmlFor="default-effort-select" style={{ display: "block", marginBottom: 4, fontSize: 13 }}>
            Default reasoning effort
          </label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              id="default-effort-select"
              value={choice}
              onChange={(e) => setChoice(e.target.value)}
              disabled={saving}
              style={{ minWidth: 160 }}
            >
              {EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <button className="btn primary" onClick={() => void save(choice)} disabled={saving || !dirty}>
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                setChoice("");
                void save("");
              }}
              disabled={saving || (choice === "" && !dirty)}
              aria-label="Reset to Auto"
            >
              Reset to Auto
            </button>
          </div>
          {!dirty && saved !== "" && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--muted, #9a9a9a)" }}>Saved: {saved}</p>}
          {saving && <p style={{ margin: "8px 0 0", fontSize: 12 }} role="status">Saving…</p>}
        </>
      )}
    </div>
  );
}
