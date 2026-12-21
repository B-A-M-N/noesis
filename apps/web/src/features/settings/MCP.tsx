import { useEffect, useState } from "react";
import { api } from "../../api.js";

export interface MCPTabProps {
  onError: (msg: string | null) => void;
}

export function MCP({ onError }: MCPTabProps) {
  const [mcpServers, setMcpServers] = useState<Array<Record<string, unknown>>>([]);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"streamable_http" | "stdio">("streamable_http");
  const [mcpEndpoint, setMcpEndpoint] = useState("");
  const [mcpProfileId, setMcpProfileId] = useState("");
  const [mcpBearerToken, setMcpBearerToken] = useState("");
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);
  // Operator-installed stdio launch profiles: launch authority belongs to the
  // operator, so the browser can only pick a profile ID — never name a command.
  const [mcpProfiles, setMcpProfiles] = useState<Array<{ id: string; command: string }>>([]);

  const loadMcp = async () => {
    try {
      const mcps = await api.listMcpServers();
      setMcpServers(mcps.servers as Array<Record<string, unknown>>);
      try {
        setMcpProfiles((await api.listMcpLaunchProfiles()).profiles);
      } catch {
        setMcpProfiles([]);
      }
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  useEffect(() => {
    void loadMcp();
  }, []);

  const addMcp = async () => {
    if (!mcpName) {
      onError("MCP server name is required.");
      return;
    }
    if (mcpTransport === "stdio" && !mcpProfileId.trim()) {
      onError("Select an operator-installed launch profile for stdio servers (no profile available? ask the operator to add one to <NOESIS_DATA_DIR>/mcp-launch-profiles.json).");
      return;
    }
    try {
      onError(null);
      await api.addMcpServer({
        name: mcpName,
        transport: mcpTransport,
        endpoint: mcpTransport === "streamable_http" ? mcpEndpoint : undefined,
        bearerToken: mcpTransport === "streamable_http" && mcpBearerToken.trim() ? mcpBearerToken.trim() : undefined,
        profileId: mcpTransport === "stdio" ? mcpProfileId.trim() : undefined,
        approvedToolNames: [],
      });
      setMcpName("");
      setMcpEndpoint("");
      setMcpProfileId("");
      setMcpBearerToken("");
      await loadMcp();
    } catch (err) {
      onError(String(err));
    }
  };

  const discoverMcpServer = async (id: string) => {
    setMcpBusyId(id);
    onError(null);
    try {
      await api.discoverMcp(id);
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusyId(null);
    }
  };

  const toggleMcpTool = async (serverId: string, currentApproved: string[], toolName: string, approve: boolean) => {
    setMcpBusyId(serverId);
    onError(null);
    const next = approve
      ? Array.from(new Set([...currentApproved, toolName]))
      : currentApproved.filter((t) => t !== toolName);
    try {
      await api.updateMcpServer(serverId, { approvedToolNames: next });
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusyId(null);
    }
  };

  const toggleMcpDisabled = async (serverId: string, disabled: boolean) => {
    setMcpBusyId(serverId);
    onError(null);
    try {
      await api.updateMcpServer(serverId, { disabled });
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpBusyId(null);
    }
  };

  return (
    <div>
      <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
        MCP servers extend Noesis with external tools. Local stdio servers run on the backend machine.
        Tools are denied by default until explicitly approved.
      </p>
      {mcpServers.map((server) => {
        const sid = String(server["id"]);
        const sname = String(server["name"]);
        const disabled = Boolean(server["disabled"]);
        const approved = Array.isArray(server["approvedToolNames"]) ? (server["approvedToolNames"] as string[]) : [];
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
          <label htmlFor="mcp-profile">Launch profile (operator-installed)</label>
          <select id="mcp-profile" value={mcpProfileId} onChange={(e) => setMcpProfileId(e.target.value)}>
            <option value="">— select a profile —</option>
            {mcpProfiles.map((p) => (
              <option key={p.id} value={p.id}>{p.id} ({p.command})</option>
            ))}
          </select>
        </div>
      )}
      <details style={{ marginBottom: 10 }}>
        <summary style={{ fontSize: 12, color: "var(--text-muted)", cursor: "pointer" }}>Advanced options</summary>
        {mcpTransport === "streamable_http" ? (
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
        ) : (
          <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6 }}>
            stdio launch details (command, arguments, environment) are defined by the operator in <code>&lt;NOESIS_DATA_DIR&gt;/mcp-launch-profiles.json</code>; the browser only selects a profile.
          </p>
        )}
      </details>
      <button className="btn primary" onClick={() => void addMcp()}>Add MCP server</button>
    </div>
  );
}
