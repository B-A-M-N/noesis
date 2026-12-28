import { useEffect, useState } from "react";
import { api } from "../../api.js";
import type { SubagentRoleProfile } from "@noesis/contracts";
import { useApprovedToolNames } from "./useApprovedToolNames.js";

export interface SubagentsTabProps {
  modelRows: Array<Record<string, unknown>>;
  onSettingsChanged?: () => void;
  onError: (msg: string | null) => void;
}

export function Subagents({ modelRows: modelRowsProp, onSettingsChanged, onError }: SubagentsTabProps) {
  // Lazy-mount fix (audit §3): the panel only populates `modelRows` when the
  // Models & connections tab has been visited, so opening Subagents first
  // rendered an empty model dropdown. Subagents now loads the catalog itself;
  // the prop is used only until the fetch resolves.
  const [selfModelRows, setSelfModelRows] = useState<Array<Record<string, unknown>> | null>(null);
  const modelRows = selfModelRows ?? modelRowsProp;
  const [roles, setRoles] = useState<Array<SubagentRoleProfile>>([]);
  const availableToolNames = useApprovedToolNames();
  const [enabledByDefault, setEnabledByDefault] = useState(false);
  const [modelRefId, setModelRefId] = useState<string>("");
  const [effort, setEffort] = useState<string>("");
  const [maxChildren, setMaxChildren] = useState<number>(2);
  const [crossProviderConsent, setCrossProviderConsent] = useState(false);
  const [allowedReadTools, setAllowedReadTools] = useState<string>("");
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    // Self-sufficient catalog load (see lazy-mount note above).
    void api
      .listModels()
      .then((res) => setSelfModelRows(res.models))
      .catch(() => undefined);
    void api
      .getSettings()
      .then((settingsRes) => {
        // Typed settings return the subagent preference as an object (legacy
        // string form still tolerated).
        const rawSub = settingsRes.settings?.["subagents"] as
          | { enabledByDefault?: boolean; modelRefId?: string | null; effort?: string | null; maxChildren?: number; crossProviderConsent?: boolean; allowedReadTools?: string[]; roles?: SubagentRoleProfile[] }
          | string
          | null
          | undefined;
        const parsed =
          typeof rawSub === "string" && rawSub.length > 0
            ? (JSON.parse(rawSub) as { enabledByDefault?: boolean; modelRefId?: string | null; effort?: string | null; maxChildren?: number; crossProviderConsent?: boolean; allowedReadTools?: string[]; roles?: SubagentRoleProfile[] })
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
          setRoles(Array.isArray(parsed.roles) ? parsed.roles : []);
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
          roles,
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
        <label htmlFor="sub-tools">Default permitted read tools (comma-separated, default none)</label>
        <input
          id="sub-tools"
          value={allowedReadTools}
          onChange={(e) => setAllowedReadTools(e.target.value)}
          placeholder="None (tool-free children)"
        />
      </div>

      <h3 style={{ marginTop: 24, fontSize: 15 }}>Named subagent roles</h3>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Reusable child personas. Spawn one with{" "}
        <code>{"{\"task\": \"...\", \"roleId\": \"...\"}"}</code>. A role customizes the child's prompt, tools and
        follow-up budget — it can never grant tools the parent turn did not accept.
      </p>
      {roles.length === 0 && <p style={{ fontSize: 13, color: "var(--text-muted)" }}>No roles defined yet.</p>}
      {roles.map((role, idx) => (
        <div key={role.id} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12, marginBottom: 12 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <strong style={{ fontSize: 14 }}>{role.name}</strong>
            <code style={{ fontSize: 12, color: "var(--text-muted)" }}>roleId: {role.id}</code>
            <span style={{ flex: 1 }} />
            <button className="btn" onClick={() => setRoles(roles.filter((_, i) => i !== idx))}>
              Remove
            </button>
          </div>
          {role.description && <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "0 0 8px" }}>{role.description}</p>}
          <div className="field">
            <label>System prompt</label>
            <textarea
              rows={4}
              value={role.systemPrompt}
              onChange={(e) => setRoles(roles.map((r, i) => (i === idx ? { ...r, systemPrompt: e.target.value } : r)))}
            />
          </div>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <div className="field" style={{ flex: 1, minWidth: 200 }}>
              <label>Model</label>
              <select
                value={role.modelRefId ?? ""}
                onChange={(e) => setRoles(roles.map((r, i) => (i === idx ? { ...r, modelRefId: e.target.value || null } : r)))}
              >
                <option value="">Same as primary model (default)</option>
                {modelRows.map((m) => (
                  <option key={String(m["id"])} value={String(m["id"])}>
                    {String(m["model_id"])} ({String(m["connection_id"])})
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ width: 140 }}>
              <label>Reasoning effort</label>
              <select
                value={role.effort ?? ""}
                onChange={(e) =>
                  setRoles(
                    roles.map((r, i) =>
                      i === idx
                        ? { ...r, effort: (e.target.value || null) as SubagentRoleProfile["effort"] }
                        : r,
                    ),
                  )
                }
              >
                <option value="">Inherit</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </div>
            <div className="field" style={{ width: 150 }}>
              <label>Tool rounds</label>
              <select
                value={String(role.maxToolRounds)}
                onChange={(e) => setRoles(roles.map((r, i) => (i === idx ? { ...r, maxToolRounds: Number(e.target.value) } : r)))}
              >
                {[0, 1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? "0 (no tools)" : `${n} follow-up${n > 1 ? "s" : ""}`}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <label>Permitted read tools ({role.allowedReadTools.length})</label>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {availableToolNames.map((name) => (
                <label
                  key={name}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: 12,
                    padding: "2px 8px",
                    border: "1px solid var(--border)",
                    borderRadius: 12,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={role.allowedReadTools.includes(name)}
                    onChange={(e) =>
                      setRoles(
                        roles.map((r, i) =>
                          i === idx
                            ? {
                                ...r,
                                allowedReadTools: e.target.checked
                                  ? [...r.allowedReadTools, name]
                                  : r.allowedReadTools.filter((t) => t !== name),
                              }
                            : r,
                        ),
                      )
                    }
                  />
                  {name}
                </label>
              ))}
              {availableToolNames.length === 0 && (
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No approved MCP tools yet — approve tools under MCP servers first.
                </span>
              )}
            </div>
          </div>
        </div>
      ))}

      <AddRoleRow onAdd={(role) => setRoles([...roles, role])} existingIds={new Set(roles.map((r) => r.id))} />

      <button className="btn primary" onClick={() => void save()}>
        Save subagent preferences
      </button>
    </div>
  );
}

function AddRoleRow({ onAdd, existingIds }: { onAdd: (role: SubagentRoleProfile) => void; existingIds: Set<string> }) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  // Mirrors the SubagentRoleProfile contract limits so the form rejects
  // invalid rows with visible per-field feedback instead of a dead button.
  const idFormat = /^[a-z0-9][a-z0-9_-]*$/.test(id);
  const idLength = id.length >= 1 && id.length <= 64;
  const promptLength = prompt.length <= 8000;
  const duplicate = existingIds.has(id);
  const errors: string[] = [];
  if (id.length > 0 && !idFormat) errors.push("id must be lowercase letters, digits, - or _");
  if (id.length > 0 && !idLength) errors.push("id must be 1-64 characters");
  if (duplicate) errors.push(`id "${id}" already exists`);
  if (name.length === 0) errors.push("name is required");
  if (prompt.length === 0) errors.push("system prompt is required");
  if (!promptLength) errors.push(`system prompt exceeds 8000 characters (${prompt.length})`);
  const valid = errors.length === 0;
  return (
    <div style={{ border: "1px dashed var(--border)", borderRadius: 8, padding: 12, marginBottom: 12 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          placeholder="role-id (lowercase)"
          value={id}
          onChange={(e) => setId(e.target.value.trim().toLowerCase())}
          style={{ width: 180 }}
        />
        <input placeholder="Display name" value={name} onChange={(e) => setName(e.target.value)} style={{ width: 200 }} />
      </div>
      <div className="field">
        <label>System prompt</label>
        <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </div>
      <button
        className="btn"
        disabled={!valid}
        onClick={() => {
          onAdd({
            id,
            name,
            description: "",
            systemPrompt: prompt,
            modelRefId: null,
            effort: null,
            allowedReadTools: [],
            maxToolRounds: 1,
            behavioralProfile: null,
          });
          setId("");
          setName("");
          setPrompt("");
        }}
      >
        Add role
      </button>
      {errors.length > 0 && (
        <ul style={{ margin: "8px 0 0", paddingLeft: 18, color: "var(--error, #c00)", fontSize: 12 }}>
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
