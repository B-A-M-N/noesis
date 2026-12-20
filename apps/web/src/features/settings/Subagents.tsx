import { useEffect, useState } from "react";
import { api } from "../../api.js";

export interface SubagentsTabProps {
  modelRows: Array<Record<string, unknown>>;
  onSettingsChanged?: () => void;
  onError: (msg: string | null) => void;
}

export function Subagents({ modelRows, onSettingsChanged, onError }: SubagentsTabProps) {
  const [enabledByDefault, setEnabledByDefault] = useState(false);
  const [modelRefId, setModelRefId] = useState<string>("");
  const [effort, setEffort] = useState<string>("");
  const [maxChildren, setMaxChildren] = useState<number>(2);
  const [crossProviderConsent, setCrossProviderConsent] = useState(false);
  const [allowedReadTools, setAllowedReadTools] = useState<string>("");
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    void api
      .getSettings()
      .then((settingsRes) => {
        // Typed settings return the subagent preference as an object (legacy
        // string form still tolerated).
        const rawSub = settingsRes.settings?.["subagents"] as
          | { enabledByDefault?: boolean; modelRefId?: string | null; effort?: string | null; maxChildren?: number; crossProviderConsent?: boolean; allowedReadTools?: string[] }
          | string
          | null
          | undefined;
        const parsed =
          typeof rawSub === "string" && rawSub.length > 0
            ? (JSON.parse(rawSub) as { enabledByDefault?: boolean; modelRefId?: string | null; effort?: string | null; maxChildren?: number; crossProviderConsent?: boolean; allowedReadTools?: string[] })
            : rawSub && typeof rawSub === "object"
              ? rawSub
              : null;
        if (parsed) {
          setEnabledByDefault(Boolean(parsed.enabledByDefault));
          setModelRefId(parsed.modelRefId ?? "");
          setEffort(parsed.effort ?? "");
          setMaxChildren(parsed.maxChildren === 1 ? 1 : 2);
          setCrossProviderConsent(Boolean(parsed.crossProviderConsent));
          setAllowedReadTools((parsed.allowedReadTools ?? []).join(", "));
        }
      })
      .catch((err) => onError(String(err)));
  }, [onError]);

  const save = async () => {
    try {
      const tools = allowedReadTools
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateSettings({
        subagents: {
          enabledByDefault,
          modelRefId: modelRefId || null,
          effort: effort || null,
          maxChildren: maxChildren === 1 ? 1 : 2,
          crossProviderConsent,
          allowedReadTools: tools,
        },
      });
      setSavedMsg("Subagent preferences saved.");
      onError(null);
      onSettingsChanged?.();
    } catch (err) {
      onError(String(err));
    }
  };

  return (
    <div>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Bounded subagents are off by default. Children run isolated subtasks under the same turn budget, with no nesting.
      </p>
      {savedMsg && <div className="info-banner">{savedMsg}</div>}
      <div className="field">
        <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="checkbox"
            checked={enabledByDefault}
            onChange={(e) => setEnabledByDefault(e.target.checked)}
          />
          Enable subagents by default for new turns
        </label>
      </div>
      <div className="field">
        <label htmlFor="sub-model">Child model</label>
        <select id="sub-model" value={modelRefId} onChange={(e) => setModelRefId(e.target.value)}>
          <option value="">Same as primary model (default)</option>
          {modelRows.map((m) => (
            <option key={String(m["id"])} value={String(m["id"])}>
              {String(m["model_id"])} ({String(m["connection_id"])})
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="sub-effort">Child reasoning effort</label>
        <select id="sub-effort" value={effort} onChange={(e) => setEffort(e.target.value)}>
          <option value="">Inherit from turn</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="sub-max">Maximum children per turn</label>
        <select id="sub-max" value={String(maxChildren)} onChange={(e) => setMaxChildren(Number(e.target.value))}>
          <option value="1">1</option>
          <option value="2">2</option>
        </select>
      </div>
      <div className="field">
        <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="checkbox"
            checked={crossProviderConsent}
            onChange={(e) => setCrossProviderConsent(e.target.checked)}
          />
          Allow cross-provider child model dispatch (explicit owner consent)
        </label>
      </div>
      <div className="field">
        <label htmlFor="sub-tools">Permitted read tools (comma-separated, default none)</label>
        <input
          id="sub-tools"
          value={allowedReadTools}
          onChange={(e) => setAllowedReadTools(e.target.value)}
          placeholder="None (tool-free children)"
        />
      </div>
      <button className="btn primary" onClick={() => void save()}>
        Save subagent preferences
      </button>
    </div>
  );
}
