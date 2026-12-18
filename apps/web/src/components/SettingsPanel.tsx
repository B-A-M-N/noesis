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
      const [conns, mcps, use] = await Promise.all([
        api.listConnections(),
        api.listMcpServers(),
        api.getUsage(),
      ]);
      setConnections(conns.connections as Array<Record<string, unknown>>);
      setMcpServers(mcps.servers as Array<Record<string, unknown>>);
      setUsage(use.usage);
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

  const testConnection = async (id: string) => {
    try {
      const res = await api.testConnection({ connectionId: id, discloseBillable: false });
      if (res.ok) {
        setError(null);
        alert(`Connection works. Models: ${(res.models ?? []).join(", ") || "none discovered"}`);
      } else {
        setError(`Test failed: ${res.error}`);
      }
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

        {tab === "connections" && (
          <div>
            <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
              Add a model provider. Credentials are stored server-side, encrypted, and never sent to the browser.
            </p>
            {connections.map((conn) => (
              <div key={String(conn["id"])} className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
                <strong>{String(conn["name"])}</strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8 }}>
                  {String(conn["kind"])} · {String(conn["base_url"])}
                </span>
                <div style={{ marginTop: 8 }}>
                  <button className="btn" onClick={() => testConnection(String(conn["id"]))}>
                    Test
                  </button>
                </div>
              </div>
            ))}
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
