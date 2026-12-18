import { useEffect, useState } from "react";
import { api } from "../api.js";

interface SettingsPanelProps {
  onClose: () => void;
}

type Tab = "connections" | "models" | "mcp" | "appearance" | "usage";

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const [tab, setTab] = useState<Tab>("connections");
  const [connections, setConnections] = useState<Array<Record<string, unknown>>>([]);
  const [mcpServers, setMcpServers] = useState<Array<Record<string, unknown>>>([]);
  const [usage, setUsage] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [modelRows, setModelRows] = useState<Array<Record<string, unknown>>>([]);

  // New connection form.
  const [connName, setConnName] = useState("");
  const [connKind, setConnKind] = useState<"chat_completions" | "responses">("chat_completions");
  const [connUrl, setConnUrl] = useState("");
  const [connKey, setConnKey] = useState("");
  const [connModel, setConnModel] = useState("");

  // New MCP form.
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"streamable_http" | "stdio">("streamable_http");
  const [mcpEndpoint, setMcpEndpoint] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");

  const load = async () => {
    try {
      const [conns, mcps, use, models] = await Promise.all([
        api.listConnections(),
        api.listMcpServers(),
        api.getUsage(),
        api.listModels(),
      ]);
      setConnections(conns.connections as Array<Record<string, unknown>>);
      setMcpServers(mcps.servers as Array<Record<string, unknown>>);
      setUsage(use.usage);
      setModelRows(models.models as Array<Record<string, unknown>>);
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
    try {
      await api.addMcpServer({
        name: mcpName,
        transport: mcpTransport,
        endpoint: mcpTransport === "streamable_http" ? mcpEndpoint : undefined,
        command: mcpTransport === "stdio" ? mcpCommand : undefined,
        approvedToolNames: [],
      });
      setMcpName("");
      setMcpEndpoint("");
      setMcpCommand("");
      await load();
    } catch (err) {
      setError(String(err));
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
          {(["connections", "mcp", "usage"] as Tab[]).map((t) => (
            <button
              key={t}
              className={`btn ${tab === t ? "primary" : "ghost"}`}
              onClick={() => setTab(t)}
            >
              {t === "connections" ? "Connections" : t === "mcp" ? "MCP" : "Usage"}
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
                    return (
                      <div style={{ marginTop: 8, fontSize: 12, color: "var(--text-muted)" }}>
                        {connModelRows.slice(0, 6).map((m) => {
                          const caps: string[] = [];
                          caps.push(m["context_tokens"] != null ? `${m["context_tokens"]} ctx` : "ctx unknown");
                          if (m["vision"] === 1) caps.push("vision");
                          if (m["tools"] === 1) caps.push("tools");
                          if (m["structured_output"] === 1) caps.push("structured");
                          const verified = m["verified_at"] ? "verified" : "unverified";
                          return (
                            <div key={String(m["id"])}>
                              {String(m["model_id"])} — {caps.join(" · ")} · {verified}
                              {m["pricing_json"] == null ? " · pricing unknown" : ""}
                            </div>
                          );
                        })}
                        {connModelRows.length > 6 && <div>… {connModelRows.length - 6} more</div>}
                        <div style={{ marginTop: 4 }}>Voice, image generation and realtime audio are not available in this release.</div>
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

        {tab === "mcp" && (
          <div>
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              MCP servers extend Noesis with external tools. Local stdio servers run on the backend machine.
              Tools are denied by default until explicitly approved.
            </p>
            {mcpServers.map((server) => (
              <div key={String(server["id"])} className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
                <strong>{String(server["name"])}</strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8 }}>
                  {String(server["transport"])}
                </span>
              </div>
            ))}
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
