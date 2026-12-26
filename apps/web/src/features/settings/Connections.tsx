import { useEffect, useRef, useState } from "react";
import type { ProviderPreset } from "@noesis/contracts";
import { api } from "../../api.js";

export interface ConnectionsTabProps {
  onModelsChanged?: () => void;
  onError: (msg: string | null) => void;
  onModelRowsLoaded?: (rows: Array<Record<string, unknown>>) => void;
}

export function Connections({ onModelsChanged, onError, onModelRowsLoaded }: ConnectionsTabProps) {
  const [connections, setConnections] = useState<Array<Record<string, unknown>>>([]);
  const [modelRows, setModelRows] = useState<Array<Record<string, unknown>>>([]);
  const [testResult, setTestResult] = useState<string | null>(null);
  /** Busy state for the Add flow: a double click must not create two connections. */
  const [adding, setAdding] = useState(false);
  /** Per-connection in-flight discovery: overlapping /connections/test calls are coalesced away. */
  const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(new Set());
  const [failedCapRows, setFailedCapRows] = useState<Record<string, string>>({});
  // Busy state for the add-connection flow: disables the button and guards
  // re-entry (see addConnection).
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);

  // Per-row serialized & coalesced capability save queues.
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

  // Presets are optional. Keep manual setup usable if listing fails.
  const [providers, setProviders] = useState<ProviderPreset[]>([]);
  const [providerId, setProviderId] = useState("custom");
  const provider = providers.find((p) => p.id === providerId);
  useEffect(() => {
    api.listProviderPresets().then(({ presets }) => setProviders(presets)).catch(() => setProviders([]));
  }, []);

  const [connName, setConnName] = useState("");
  const [connKind, setConnKind] = useState<"chat_completions" | "responses" | "anthropic_messages">("chat_completions");
  const [connUrl, setConnUrl] = useState("");
  const [connKey, setConnKey] = useState("");
  const [connModel, setConnModel] = useState("");

  const load = async () => {
    try {
      const [conns, models] = await Promise.all([api.listConnections(), api.listModels()]);
      const rows = models.models as Array<Record<string, unknown>>;
      setConnections(conns.connections as Array<Record<string, unknown>>);
      setModelRows(rows);
      onModelRowsLoaded?.(rows);
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const chooseProvider = (id: string) => {
    const next = providers.find((p) => p.id === id);
    setProviderId(id);
    setConnName(next && id !== "custom" ? next.label : "");
    setConnUrl(next?.baseUrl ?? "");
    setConnKind(next?.kind ?? "chat_completions");
    setConnKey("");
    setConnModel("");
    setTestResult(null);
    onError(null);
  };

  const addConnection = async () => {
    // Re-entry guard: a rapid double-click (or Enter while the click is
    // still settling) previously spawned two create + two discovery calls,
    // one racing against a connection that did not exist yet.
    if (addingRef.current) return;
    if (!connName || !connUrl) {
      onError("Name and endpoint are required.");
      return;
    }
    addingRef.current = true;
    setAdding(true);
    try {
      // The created id comes straight from the POST response — never
      // re-listed and matched by (name, base_url), which a duplicate row
      // or a slow rename could mis-address.
      const created = await api.createConnection({
        name: connName,
        kind: connKind,
        baseUrl: connUrl,
        apiKey: connKey.trim() || undefined,
        preset: providerId,
        defaultModelId: connModel || null,
        modelIds: connModel ? [connModel] : [],
      });
      const createdId = String(created.connection?.["id"] ?? "");
      chooseProvider("custom");
      await load();
      onModelsChanged?.();
      // Discover immediately so the composer picker lists everything the key
      // can reach, not just the manually entered model.
      if (createdId) {
        try {
          const res = await api.testConnection({ connectionId: createdId, discloseBillable: false });
          setTestResult(
            res.ok
              ? `Connection OK. ${res.models?.length ?? 0} models discovered and added to the picker.`
              : `Saved, but model discovery failed: ${res.error}`,
          );
          await load();
          onModelsChanged?.();
        } catch (discErr) {
          setTestResult(`Saved, but model discovery failed: ${String(discErr)}`);
        }
      }
    } catch (err) {
      onError(String(err));
    } finally {
      addingRef.current = false;
      setAdding(false);
    }
  };

  const setDefault = async (connectionId: string, modelId: string) => {
    try {
      await api.saveConnectionModels(connectionId, { modelIds: [modelId], defaultModelId: modelId, mode: "merge" });
      onModelsChanged?.();
      await load();
    } catch (err) {
      onError(String(err));
    }
  };

  const testConnection = async (id: string) => {
    if (testingIds.has(id) || adding) return;
    setTestingIds((prev) => new Set(prev).add(id));
    try {
      setTestResult(null);
      const res = await api.testConnection({ connectionId: id, discloseBillable: false });
      if (res.ok) {
        await load();
        onModelsChanged?.();
        onError(null);
        setTestResult(`Connection OK. ${res.models?.length ?? 0} models discovered (listing ≠ inference test).`);
      } else {
        onError(`Test failed: ${res.error}`);
      }
    } catch (err) {
      onError(String(err));
    } finally {
      setTestingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <div>
      {testResult && <div className="info-banner">{testResult}</div>}
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        Add a model provider. Credentials are stored server-side, encrypted, and never sent to the browser.
      </p>
      {connections.map((conn) => {
        const connModels = (String(conn["model_ids_json"] ?? "[]").startsWith("[") ? JSON.parse(String(conn["model_ids_json"])) : []) as string[];
        const connModelRows = modelRows.filter((m) => m["connection_id"] === conn["id"]);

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
              onError(msg);
              setFailedCapRows((prev) => ({ ...prev, [rowId]: msg }));
            }
          } finally {
            inFlightRowsRef.current.delete(rowId);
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
          const baseVision = existingDesired ? existingDesired.vision : modelRow["vision"] === 1;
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
          <div key={String(conn["id"])} className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
            <strong>{String(conn["name"])}</strong>
            <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8 }}>
              {String(conn["kind"])} · {String(conn["base_url"])}
            </span>
            <div style={{ marginTop: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button className="btn" onClick={() => void testConnection(String(conn["id"]))} disabled={testingIds.has(String(conn["id"])) || adding}>
                Test & discover models
              </button>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 13 }}>
                <input
                  type="checkbox"
                  aria-label={`Enabled for ${String(conn["name"])}`}
                  checked={conn["enabled"] !== 0}
                  onChange={async (e) => {
                    try {
                      await api.updateConnection(String(conn["id"]), { enabled: e.target.checked });
                      await load();
                      onModelsChanged?.();
                    } catch (err) {
                      onError(err instanceof Error ? err.message : String(err));
                    }
                  }}
                />
                Enabled
              </label>
              <button
                className="btn ghost"
                onClick={() => {
                  const next = window.prompt("Connection name", String(conn["name"]));
                  if (next == null || !next.trim() || next.trim() === String(conn["name"])) return;
                  void (async () => {
                    try {
                      await api.updateConnection(String(conn["id"]), { name: next.trim() });
                      await load();
                    } catch (err) {
                      onError(err instanceof Error ? err.message : String(err));
                    }
                  })();
                }}
              >
                Rename
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  const next = window.prompt(
                    String(conn["hasCredential"]) ? "Replace API key (leave empty to remove)" : "Set API key",
                  );
                  if (next == null) return;
                  void (async () => {
                    try {
                      await api.updateConnection(String(conn["id"]), { apiKey: next.trim() || null });
                      await load();
                      onModelsChanged?.();
                    } catch (err) {
                      onError(err instanceof Error ? err.message : String(err));
                    }
                  })();
                }}
              >
                {conn["hasCredential"] ? "Replace API key" : "Set API key"}
              </button>
              <button
                className="btn ghost"
                style={{ color: "var(--danger)" }}
                onClick={async () => {
                  await api.deleteConnection(String(conn["id"]));
                  await load();
                  onModelsChanged?.();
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
                    onChange={(e) => void setDefault(String(conn["id"]), e.target.value)}
                  >
                    <option value="">Select…</option>
                    {connModels.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {connModelRows.length > 0 && (
              <>
                <div style={{ marginTop: 8, fontSize: 12, fontWeight: 600 }}>
                  Models ({connModelRows.length})
                </div>
                <div
                  style={{
                  marginTop: 4,
                  fontSize: 12,
                  color: "var(--text-muted)",
                  // Bound the model list so a connection with hundreds of
                  // discovered models cannot push the Add-connection form
                  // below the fold.
                  maxHeight: 360,
                  overflowY: "auto",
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
              </>
            )}
          </div>
        );
      })}
      <hr style={{ border: "none", borderTop: "1px solid var(--border)", margin: "16px 0" }} />
      {providers.length > 0 && (
        <div className="field">
          <label htmlFor="conn-preset">Provider preset</label>
          <select id="conn-preset" value={providerId} onChange={(e) => chooseProvider(e.target.value)}>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <small>{provider?.hint}</small>
        </div>
      )}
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
        <input id="conn-url" value={connUrl} onChange={(e) => { setConnUrl(e.target.value); setConnKey(""); }} placeholder="https://api.example.com/v1" />
      </div>
      <div className="field">
        <label htmlFor="conn-key">API key{provider?.requiresKey ? "" : " (optional)"}</label>
        <input id="conn-key" type="password" value={connKey} onChange={(e) => setConnKey(e.target.value)} placeholder="sk-…" />
      </div>
      <div className="field">
        <label htmlFor="conn-model">Default model ID (optional)</label>
        <input id="conn-model" value={connModel} onChange={(e) => setConnModel(e.target.value)} placeholder="gpt-4o" />
      </div>
      <button className="btn primary" onClick={() => void addConnection()} disabled={adding || (provider?.requiresKey === true && !connKey.trim())}>
        {adding ? "Adding…" : "Add connection"}
      </button>
    </div>
  );
}
