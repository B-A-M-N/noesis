import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";

interface SettingsPanelProps {
  onClose: () => void;
  onModelsChanged?: () => void;
}

type Tab = "connections" | "subagents" | "memory" | "mcp" | "usage";

export function SettingsPanel({ onClose, onModelsChanged }: SettingsPanelProps) {
  const [tab, setTab] = useState<Tab>("connections");
  const [connections, setConnections] = useState<Array<Record<string, unknown>>>([]);
  const [mcpServers, setMcpServers] = useState<Array<Record<string, unknown>>>([]);
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [modelRows, setModelRows] = useState<Array<Record<string, unknown>>>([]);
  const [failedCapRows, setFailedCapRows] = useState<Record<string, string>>({});

  // Per-row serialized & coalesced capability save queues (§7): prevents delayed
  // responses from overwriting newer toggles and survives closing Settings.
  const desiredCapsRef = useRef(
    new Map<string, { connId: string; modelId: string; vision: boolean; caps: Record<string, unknown> }>(),
  );
  const inFlightRowsRef = useRef(new Set<string>());
  const dirtyRowsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // New connection form.
  const [connName, setConnName] = useState("");
  const [connKind, setConnKind] = useState<"chat_completions" | "responses" | "anthropic_messages">("chat_completions");
  const [connUrl, setConnUrl] = useState("");
  const [connKey, setConnKey] = useState("");
  const [connModel, setConnModel] = useState("");

  // Owner-scoped Subagents settings (§5).
  const [subEnabledByDefault, setSubEnabledByDefault] = useState(false);
  const [subModelRefId, setSubModelRefId] = useState<string>("");
  const [subEffort, setSubEffort] = useState<string>("");
  const [subMaxChildren, setSubMaxChildren] = useState<number>(2);
  const [subCrossProviderConsent, setSubCrossProviderConsent] = useState(false);
  const [subAllowedReadTools, setSubAllowedReadTools] = useState<string>("");
  const [subSaved, setSubSaved] = useState<string | null>(null);

  // Memories & Prompt Presets (§3.4).
  const [memories, setMemories] = useState<Array<Record<string, unknown>>>([]);
  const [newMemory, setNewMemory] = useState("");
  const [presets, setPresets] = useState<Array<{ id: string; name: string; content: string }>>([]);
  const [newPresetName, setNewPresetName] = useState("");
  const [newPresetContent, setNewPresetContent] = useState("");

  // New MCP form.
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"streamable_http" | "stdio">("streamable_http");
  const [mcpEndpoint, setMcpEndpoint] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgs, setMcpArgs] = useState("");
  const [mcpBearerToken, setMcpBearerToken] = useState("");
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);

  const load = async () => {
    try {
      const [conns, mcps, use, models, settingsRes, memRes, presetRes] = await Promise.all([
        api.listConnections(),
        api.listMcpServers(),
        api.getUsage(),
        api.listModels(),
        api.getSettings(),
        api.listMemories(),
        api.listPromptPresets(),
      ]);
      setConnections(conns.connections as Array<Record<string, unknown>>);
      setMcpServers(mcps.servers as Array<Record<string, unknown>>);
      setUsage(use.usage);
      setModelRows(models.models as Array<Record<string, unknown>>);
      setMemories(memRes.memories);
      setPresets(presetRes.presets);
      const rawSub = settingsRes.settings?.["subagents_json"];
      if (typeof rawSub === "string" && rawSub.length > 0) {
        try {
          const parsed = JSON.parse(rawSub) as {
            enabledByDefault?: boolean;
            modelRefId?: string | null;
            effort?: string | null;
            maxChildren?: number;
            crossProviderConsent?: boolean;
            allowedReadTools?: string[];
          };
          setSubEnabledByDefault(Boolean(parsed.enabledByDefault));
          setSubModelRefId(parsed.modelRefId ?? "");
          setSubEffort(parsed.effort ?? "");
          setSubMaxChildren(parsed.maxChildren === 1 ? 1 : 2);
          setSubCrossProviderConsent(Boolean(parsed.crossProviderConsent));
          setSubAllowedReadTools((parsed.allowedReadTools ?? []).join(", "));
        } catch {
          // ignore malformed stored JSON
        }
      }
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  const saveSubagents = async () => {
    try {
      const tools = subAllowedReadTools
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateSettings({
        subagents: {
          enabledByDefault: subEnabledByDefault,
          modelRefId: subModelRefId || null,
          effort: subEffort || null,
          maxChildren: subMaxChildren === 1 ? 1 : 2,
          crossProviderConsent: subCrossProviderConsent,
          allowedReadTools: tools,
        },
      });
      setSubSaved("Subagent preferences saved.");
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  const addConnection = async () => {
    if (!connName || !connUrl) {
      setError("Name and endpoint are required.");
      return;
    }
    try {
      await api.createConnection({
        name: connName,
        kind: connKind,
        baseUrl: connUrl,
        apiKey: connKey || undefined,
        defaultModelId: connModel || null,
        modelIds: connModel ? [connModel] : [],
      });
      setConnName("");
      setConnUrl("");
      setConnKey("");
      setConnModel("");
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const setDefault = async (connectionId: string, modelId: string) => {
    try {
      await api.saveConnectionModels(connectionId, { modelIds: [modelId], defaultModelId: modelId });
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const testConnection = async (id: string) => {
    try {
      const res = await api.testConnection({ connectionId: id, discloseBillable: false });
      if (res.ok) {
        setError(null);
        setTestResult(`Connection OK. ${res.models?.length ?? 0} models discovered (listing ≠ inference test).`);
      } else {
        setError(`Test failed: ${res.error}`);
      }
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const addMcp = async () => {
    if (!mcpName) {
      setError("MCP server name is required.");
      return;
    }
    let parsedArgs: string[] | undefined;
    if (mcpTransport === "stdio" && mcpArgs.trim()) {
      const trimmed = mcpArgs.trim();
      if (trimmed.startsWith("[")) {
        try {
          const arr = JSON.parse(trimmed) as unknown;
          if (!Array.isArray(arr) || !arr.every((x) => typeof x === "string")) {
            setError("Stdio arguments JSON must be an array of strings.");
            return;
          }
          parsedArgs = arr;
        } catch {
          setError("Invalid JSON array for stdio arguments.");
          return;
        }
      } else {
        parsedArgs = trimmed.split(/\s+/).filter(Boolean);
      }
    }
    try {
      setError(null);
      await api.addMcpServer({
        name: mcpName,
        transport: mcpTransport,
        endpoint: mcpTransport === "streamable_http" ? mcpEndpoint : undefined,
        bearerToken: mcpTransport === "streamable_http" && mcpBearerToken.trim() ? mcpBearerToken.trim() : undefined,
        command: mcpTransport === "stdio" ? mcpCommand : undefined,
        args: parsedArgs,
        approvedToolNames: [],
      });
      setMcpName("");
      setMcpEndpoint("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpBearerToken("");
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const discoverMcpServer = async (id: string) => {
    setMcpBusyId(id);
    setError(null);
    try {
      await api.discoverMcp(id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusyId(null);
    }
  };

  const toggleMcpTool = async (serverId: string, currentApproved: string[], toolName: string, approve: boolean) => {
    setMcpBusyId(serverId);
    setError(null);
    const next = approve
      ? Array.from(new Set([...currentApproved, toolName]))
      : currentApproved.filter((t) => t !== toolName);
    try {
      await api.updateMcpServer(serverId, { approvedToolNames: next });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusyId(null);
    }
  };

  const toggleMcpDisabled = async (serverId: string, disabled: boolean) => {
    setMcpBusyId(serverId);
    setError(null);
    try {
      await api.updateMcpServer(serverId, { disabled });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusyId(null);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.5)",
        zIndex: 200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
    >
      <div className="centered-card" style={{ maxWidth: 640, width: "100%", maxHeight: "85vh", overflowY: "auto", margin: 0 }}>
        <div style={{ display: "flex", alignItems: "center", marginBottom: 16 }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>Settings</h1>
          <div style={{ flex: 1 }} />
          <button className="icon-btn" onClick={onClose} aria-label="Close settings">✕</button>
        </div>

        <div style={{ display: "flex", gap: 6, marginBottom: 16, flexWrap: "wrap" }}>
          {(["connections", "subagents", "memory", "mcp", "usage"] as Tab[]).map((t) => (
            <button
              key={t}
              className={`btn ${tab === t ? "primary" : "ghost"}`}
              onClick={() => setTab(t)}
            >
              {t === "connections"
                ? "Connections"
                : t === "subagents"
                  ? "Subagents"
                  : t === "memory"
                    ? "Memory & Presets"
                    : t === "mcp"
                      ? "MCP"
                      : "Usage"}
            </button>
          ))}
        </div>

        {error && <div className="error-banner" role="alert">{error}</div>}
        {testResult && tab === "connections" && <div className="info-banner">{testResult}</div>}

        {tab === "connections" && (
          <div>
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              Add a model provider. Credentials are stored server-side, encrypted, and never sent to the browser.
            </p>
            {connections.map((conn) => {
              const connModels = (String(conn["model_ids_json"] ?? "[]").startsWith("[") ? JSON.parse(String(conn["model_ids_json"])) : []) as string[];
              return (
                <div key={String(conn["id"])} className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
                  <strong>{String(conn["name"])}</strong>
                  <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8 }}>
                    {String(conn["kind"])} · {String(conn["base_url"])}
                  </span>
                  <div style={{ marginTop: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <button className="btn" onClick={() => testConnection(String(conn["id"]))}>
                      Test & discover models
                    </button>
                    <button
                      className="btn ghost"
                      style={{ color: "var(--danger)" }}
                      onClick={async () => {
                        await api.deleteConnection(String(conn["id"]));
                        await load();
                      }}
                    >
                      Remove
                    </button>
                    {connModels.length > 0 && (
                      <label style={{ fontSize: 13 }}>
                        Default model:{" "}
                        <select
                          aria-label={`Default model for ${String(conn["name"])}`}
                          value={String(conn["default_model_id"] ?? "")}
                          onChange={(e) => setDefault(String(conn["id"]), e.target.value)}
                        >
                          <option value="">Select…</option>
                          {connModels.map((m) => (
                            <option key={m} value={m}>{m}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  {(() => {
                    const connModelRows = (modelRows as Array<Record<string, unknown>>).filter((m) => m["connection_id"] === conn["id"]);
                    if (connModelRows.length === 0) return null;
                    const flushRowCaps = async (rowId: string, connId: string, modelIdsList: string[]) => {
                      if (inFlightRowsRef.current.has(rowId)) return;
                      inFlightRowsRef.current.add(rowId);
                      try {
                        while (dirtyRowsRef.current.has(rowId)) {
                          dirtyRowsRef.current.delete(rowId);
                          const desired = desiredCapsRef.current.get(rowId);
                          if (!desired) break;
                          await api.saveConnectionModels(connId, {
                            modelIds: modelIdsList,
                            mode: "merge",
                            capabilities: [
                              {
                                modelId: desired.modelId,
                                vision: desired.vision,
                                imageCapabilities: desired.caps,
                              },
                            ],
                          });
                          if (mountedRef.current) {
                            setFailedCapRows((prev) => {
                              if (!(rowId in prev)) return prev;
                              const next = { ...prev };
                              delete next[rowId];
                              return next;
                            });
                          }
                        }
                        desiredCapsRef.current.delete(rowId);
                        onModelsChanged?.();
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        if (mountedRef.current) {
                          setError(msg);
                          setFailedCapRows((prev) => ({ ...prev, [rowId]: msg }));
                        }
                      } finally {
                        inFlightRowsRef.current.delete(rowId);
                        // Re-sync from server only once all in-flight row saves settle so
                        // a stale reload never overwrites an active coalesced toggle.
                        if (mountedRef.current && inFlightRowsRef.current.size === 0 && dirtyRowsRef.current.size === 0 && desiredCapsRef.current.size === 0) {
                          await load();
                        }
                      }
                    };
                    const toggleImgCap = (
                      modelRow: Record<string, unknown>,
                      field: "vision" | "generate" | "edit" | "maskedEdit",
                      checked: boolean,
                    ) => {
                      const rowId = String(modelRow["id"]);
                      const connId = String(conn["id"]);
                      const modelId = String(modelRow["model_id"]);
                      const existingDesired = desiredCapsRef.current.get(rowId);
                      let baseVision = existingDesired ? existingDesired.vision : modelRow["vision"] === 1;
                      let baseCaps: Record<string, unknown>;
                      if (existingDesired) {
                        baseCaps = { ...existingDesired.caps };
                      } else {
                        const curRaw = typeof modelRow["image_capabilities_json"] === "string" ? modelRow["image_capabilities_json"] : null;
                        baseCaps = {
                          input: baseVision,
                          generate: false,
                          edit: false,
                          maskedEdit: false,
                          allowedSizes: ["1024x1024", "1024x1536", "1536x1024"],
                          allowedFormats: ["png"],
                        };
                        if (curRaw) {
                          try {
                            baseCaps = { ...baseCaps, ...(JSON.parse(curRaw) as Record<string, unknown>) };
                          } catch {
                            // ignore parse errors
                          }
                        }
                      }
                      const nextVision = field === "vision" ? checked : baseVision;
                      const nextCaps = {
                        ...baseCaps,
                        ...(field === "vision" ? { input: checked } : { [field]: checked }),
                      };
                      desiredCapsRef.current.set(rowId, { connId, modelId, vision: nextVision, caps: nextCaps });
                      dirtyRowsRef.current.add(rowId);

                      const nextCapsJson = JSON.stringify(nextCaps);
                      setModelRows((prev) =>
                        prev.map((row) =>
                          String(row["id"]) === rowId
                            ? { ...row, vision: nextVision ? 1 : 0, image_capabilities_json: nextCapsJson }
                            : row,
                        ),
                      );
                      void flushRowCaps(rowId, connId, connModels);
                    };
                    return (
                      <div
                        style={{
                          marginTop: 8,
                          fontSize: 12,
                          color: "var(--text-muted)",
                          maxHeight: connModelRows.length > 8 ? 360 : undefined,
                          overflowY: connModelRows.length > 8 ? "auto" : undefined,
                        }}
                      >
                        {connModelRows.map((m) => {
                          const rowId = String(m["id"]);
                          const caps: string[] = [];
                          caps.push(m["context_tokens"] != null ? `${m["context_tokens"]} ctx` : "ctx unknown");
                          if (m["vision"] === 1) caps.push("vision");
                          if (m["tools"] === 1) caps.push("tools");
                          if (m["structured_output"] === 1) caps.push("structured");
                          const verified = m["verified_at"] ? "verified" : "unverified";
                          let imgCaps: { generate?: boolean; edit?: boolean; maskedEdit?: boolean } = {};
                          if (typeof m["image_capabilities_json"] === "string") {
                            try {
                              imgCaps = JSON.parse(m["image_capabilities_json"]) as typeof imgCaps;
                            } catch {
                              // ignore
                            }
                          }
                          return (
                            <div key={rowId} style={{ marginBottom: 6 }}>
                              <div>
                                {String(m["model_id"])} — {caps.join(" · ")} · {verified}
                                {m["pricing_json"] == null ? " · pricing unknown" : ""}
                              </div>
                              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 2, alignItems: "center" }}>
                                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  <input
                                    type="checkbox"
                                    aria-label={`Vision input for ${String(m["model_id"])}`}
                                    checked={m["vision"] === 1}
                                    onChange={(e) => toggleImgCap(m, "vision", e.target.checked)}
                                  />
                                  Vision
                                </label>
                                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  <input
                                    type="checkbox"
                                    aria-label={`Image generation for ${String(m["model_id"])}`}
                                    checked={Boolean(imgCaps.generate)}
                                    onChange={(e) => toggleImgCap(m, "generate", e.target.checked)}
                                  />
                                  Image generation
                                </label>
                                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  <input
                                    type="checkbox"
                                    aria-label={`Image edit for ${String(m["model_id"])}`}
                                    checked={Boolean(imgCaps.edit)}
                                    onChange={(e) => toggleImgCap(m, "edit", e.target.checked)}
                                  />
                                  Edit
                                </label>
                                <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  <input
                                    type="checkbox"
                                    aria-label={`Masked edit for ${String(m["model_id"])}`}
                                    checked={Boolean(imgCaps.maskedEdit)}
                                    onChange={(e) => toggleImgCap(m, "maskedEdit", e.target.checked)}
                                  />
                                  Masked edit
                                </label>
                                {failedCapRows[rowId] && (
                                  <button
                                    type="button"
                                    className="btn ghost"
                                    style={{ fontSize: 11, padding: "1px 6px" }}
                                    onClick={() => {
                                      dirtyRowsRef.current.add(rowId);
                                      void flushRowCaps(rowId, String(conn["id"]), connModels);
                                    }}
                                  >
                                    Retry save
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        <div style={{ marginTop: 4 }}>Voice and realtime audio are not available in this release.</div>
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: "16px 0" }} />
            <div className="field">
              <label htmlFor="conn-name">Name</label>
              <input id="conn-name" value={connName} onChange={(e) => setConnName(e.target.value)} placeholder="My provider" />
            </div>
            <div className="field">
              <label htmlFor="conn-kind">Type</label>
              <select id="conn-kind" value={connKind} onChange={(e) => setConnKind(e.target.value as typeof connKind)}>
                <option value="chat_completions">OpenAI-compatible (Chat Completions)</option>
                <option value="responses">Native (Responses API)</option>
                <option value="anthropic_messages">Native (Anthropic Messages)</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="conn-url">Endpoint</label>
              <input id="conn-url" value={connUrl} onChange={(e) => setConnUrl(e.target.value)} placeholder="https://api.example.com/v1" />
            </div>
            <div className="field">
              <label htmlFor="conn-key">API key (optional)</label>
              <input id="conn-key" type="password" value={connKey} onChange={(e) => setConnKey(e.target.value)} placeholder="sk-…" />
            </div>
            <div className="field">
              <label htmlFor="conn-model">Default model ID (optional)</label>
              <input id="conn-model" value={connModel} onChange={(e) => setConnModel(e.target.value)} placeholder="gpt-4o" />
            </div>
            <button className="btn primary" onClick={addConnection}>Add connection</button>
          </div>
        )}

        {tab === "subagents" && (
          <div>
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              Bounded subagents are off by default. Children run isolated subtasks under the same turn budget, with no nesting.
            </p>
            {subSaved && <div className="info-banner">{subSaved}</div>}
            <div className="field">
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={subEnabledByDefault}
                  onChange={(e) => setSubEnabledByDefault(e.target.checked)}
                />
                Enable subagents by default for new turns
              </label>
            </div>
            <div className="field">
              <label htmlFor="sub-model">Child model</label>
              <select id="sub-model" value={subModelRefId} onChange={(e) => setSubModelRefId(e.target.value)}>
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
              <select id="sub-effort" value={subEffort} onChange={(e) => setSubEffort(e.target.value)}>
                <option value="">Inherit from turn</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="sub-max">Maximum children per turn</label>
              <select id="sub-max" value={String(subMaxChildren)} onChange={(e) => setSubMaxChildren(Number(e.target.value))}>
                <option value="1">1</option>
                <option value="2">2</option>
              </select>
            </div>
            <div className="field">
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={subCrossProviderConsent}
                  onChange={(e) => setSubCrossProviderConsent(e.target.checked)}
                />
                Allow cross-provider child model dispatch (explicit owner consent)
              </label>
            </div>
            <div className="field">
              <label htmlFor="sub-tools">Permitted read tools (comma-separated, default none)</label>
              <input
                id="sub-tools"
                value={subAllowedReadTools}
                onChange={(e) => setSubAllowedReadTools(e.target.value)}
                placeholder="None (tool-free children)"
              />
            </div>
            <button className="btn primary" onClick={() => void saveSubagents()}>
              Save subagent preferences
            </button>
          </div>
        )}

        {tab === "memory" && (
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
                  await load();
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
                    await load();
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
                  await load();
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
                    await load();
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}

        {tab === "mcp" && (
          <div>
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              MCP servers extend Noesis with external tools. Local stdio servers run on the backend machine.
              Tools are denied by default until explicitly approved.
            </p>
            {mcpServers.map((server) => {
              const sid = String(server["id"]);
              const sname = String(server["name"]);
              const disabled = Boolean(server["disabled"]);
              const approved = Array.isArray(server["approvedToolNames"])
                ? (server["approvedToolNames"] as string[])
                : [];
              const discovered = Array.isArray(server["discoveredTools"])
                ? (server["discoveredTools"] as Array<{ name: string; description?: string }>)
                : [];
              const isBusy = mcpBusyId === sid;
              return (
                <div key={sid} className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <strong>{sname}</strong>
                      <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8 }}>
                        {String(server["transport"])}{disabled ? " · disabled" : ""}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn ghost"
                        style={{ fontSize: 12, padding: "2px 8px" }}
                        disabled={isBusy || disabled}
                        onClick={() => void discoverMcpServer(sid)}
                      >
                        {isBusy ? "Working…" : discovered.length > 0 ? "Refresh tools" : "Discover"}
                      </button>
                      <button
                        type="button"
                        className="btn ghost"
                        style={{ fontSize: 12, padding: "2px 8px" }}
                        disabled={isBusy}
                        onClick={() => void toggleMcpDisabled(sid, !disabled)}
                      >
                        {disabled ? "Enable" : "Disable"}
                      </button>
                    </div>
                  </div>
                  {discovered.length > 0 ? (
                    <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        Discovered tools ({approved.length}/{discovered.length} approved):
                      </div>
                      {discovered.map((t) => {
                        const isApproved = approved.includes(t.name);
                        return (
                          <label key={t.name} style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12 }}>
                            <input
                              type="checkbox"
                              aria-label={`Approve tool ${t.name} on ${sname}`}
                              checked={isApproved}
                              disabled={isBusy}
                              onChange={(e) => void toggleMcpTool(sid, approved, t.name, e.target.checked)}
                            />
                            <span>
                              <code>{t.name}</code>
                              {t.description ? <span style={{ color: "var(--text-muted)" }}> — {t.description}</span> : null}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <div style={{ marginTop: 6, fontSize: 12, color: "var(--text-muted)" }}>
                      No tools discovered yet. Click Discover to enumerate tools before approving.
                    </div>
                  )}
                </div>
              );
            })}
            <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: "16px 0" }} />
            <div className="field">
              <label htmlFor="mcp-name">Name</label>
              <input id="mcp-name" value={mcpName} onChange={(e) => setMcpName(e.target.value)} placeholder="My MCP server" />
            </div>
            <div className="field">
              <label htmlFor="mcp-transport">Transport</label>
              <select id="mcp-transport" value={mcpTransport} onChange={(e) => setMcpTransport(e.target.value as typeof mcpTransport)}>
                <option value="streamable_http">Streamable HTTP</option>
                <option value="stdio">Local stdio</option>
              </select>
            </div>
            {mcpTransport === "streamable_http" ? (
              <div className="field">
                <label htmlFor="mcp-endpoint">Endpoint</label>
                <input id="mcp-endpoint" value={mcpEndpoint} onChange={(e) => setMcpEndpoint(e.target.value)} placeholder="https://mcp.example.com/mcp" />
              </div>
            ) : (
              <div className="field">
                <label htmlFor="mcp-command">Command</label>
                <input id="mcp-command" value={mcpCommand} onChange={(e) => setMcpCommand(e.target.value)} placeholder="/usr/local/bin/my-mcp-server" />
              </div>
            )}
            <details style={{ marginBottom: 10 }}>
              <summary style={{ fontSize: 12, color: "var(--text-muted)", cursor: "pointer" }}>Advanced options</summary>
              {mcpTransport === "stdio" ? (
                <div className="field" style={{ marginTop: 6 }}>
                  <label htmlFor="mcp-args">Arguments (space-separated or JSON string array)</label>
                  <input
                    id="mcp-args"
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                    placeholder='e.g. --flag value or ["--flag", "value"]'
                  />
                </div>
              ) : (
                <div className="field" style={{ marginTop: 6 }}>
                  <label htmlFor="mcp-bearer">Bearer token (write-only, encrypted at rest)</label>
                  <input
                    id="mcp-bearer"
                    type="password"
                    value={mcpBearerToken}
                    onChange={(e) => setMcpBearerToken(e.target.value)}
                    placeholder="Optional bearer token"
                  />
                </div>
              )}
            </details>
            <button className="btn primary" onClick={addMcp}>Add MCP server</button>
          </div>
        )}

        {tab === "usage" && (
          <div>
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>Usage over the last 24 hours.</p>
            {usage ? (
              <div className="field">
                <div>Input tokens: <strong>{String(usage["inputTokens"] ?? 0)}</strong></div>
                <div>Output tokens: <strong>{String(usage["outputTokens"] ?? 0)}</strong></div>
                <div>Cost: <strong>{usage["costAmount"] != null ? `${usage["costAmount"]} subunits` : "unknown (pricing not configured)"}</strong></div>
              </div>
            ) : (
              <p>Loading…</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
