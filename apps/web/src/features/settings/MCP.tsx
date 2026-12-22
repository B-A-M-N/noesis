/**
 * §3 Settings → MCP connection manager: prominent Add MCP button opening a
 * focused dialog (URL → auth → connect → discover → approve → finish).
 * Compact per-server cards with expandable tool details; mention alias
 * editing; enable/disable; remove. The browser never gains launch
 * authority — stdio selects an operator-installed profile ID only.
 */
import { useEffect, useRef, useState } from "react";
import { invalidateMentionCache } from "../../shared/mcpMentionCache.js";
import { api } from "../../api.js";

export interface MCPTabProps {
  onError: (msg: string | null) => void;
}

interface McpServerRow {
  id: string;
  name: string;
  transport: string;
  disabled: boolean;
  approvedToolNames: string[];
  discoveredTools: Array<{ name: string; description?: string }>;
  mentionAlias: string | null;
  endpoint?: string | null;
  hasCredential?: boolean;
  connected?: boolean;
}

export function MCP({ onError, autoOpenDialog }: MCPTabProps & { autoOpenDialog?: boolean }) {
  const [mcpServers, setMcpServers] = useState<McpServerRow[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Add-dialog state (§3: URL first, name suggested from hostname).
  const [dEndpoint, setDEndpoint] = useState("");
  const [dName, setDName] = useState("");
  const [dNameTouched, setDNameTouched] = useState(false);
  const [dAlias, setDAlias] = useState("");
  const [dAliasTouched, setDAliasTouched] = useState(false);
  const [dAuth, setDAuth] = useState<"none" | "bearer" | "oauth">("none");
  const [dBearer, setDBearer] = useState("");
  const [dProfileId, setDProfileId] = useState("");
  const [dProfiles, setDProfiles] = useState<Array<{ id: string; command: string }>>([]);
  const [dBusy, setDBusy] = useState(false);
  const [dStatus, setDStatus] = useState<{ ok: boolean; message: string } | null>(null);
  // P1 §3.1: the server the dialog just created — retry-discovery targets
  // THIS ID, never a second registration or a first-row fallback.
  const [lastCreatedId, setLastCreatedId] = useState<string | null>(null);

  const loadMcp = async () => {
    try {
      const mcps = await api.listMcpServers();
      setMcpServers(mcps.servers as unknown as McpServerRow[]);
      invalidateMentionCache();
      onError(null);
    } catch (err) {
      onError(String(err));
    }
  };

  // P1 §3.1 (composer → Add MCP): arriving from the composer's mention
  // picker opens the connect dialog immediately — the click's promised
  // dialog actually appears.
  const autoOpenRef = useRef(false);
  useEffect(() => {
    if (autoOpenDialog && !autoOpenRef.current) {
      autoOpenRef.current = true;
      openDialog();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenDialog]);

  useEffect(() => {
    void loadMcp();
    api
      .listMcpLaunchProfiles()
      .then((r) => setDProfiles(r.profiles))
      .catch(() => setDProfiles([]));
  }, []);

  const suggest = (url: string) => {
    try {
      return new URL(url).hostname.replace(/^www\./, "").split(".")[0] ?? "";
    } catch {
      return "";
    }
  };

  const openDialog = () => {
    setDialogOpen(true);
    setDEndpoint("");
    setDName("");
    setDNameTouched(false);
    setDAlias("");
    setDAliasTouched(false);
    setDAuth("none");
    setDBearer("");
    setDProfileId("");
    setDStatus(null);
  };

  const submitDialog = async () => {
    setDBusy(true);
    setDStatus(null);
    try {
      const transport = dProfileId ? "stdio" : "streamable_http";
      // P1 §3.1: discovery targets the server the API JUST created — by its
      // returned ID. The old endpoint-search/first-row fallback could
      // discover a DIFFERENT (older) server sharing the URL and swallow the
      // registration error.
      const created = await api.addMcpServer({
        name: dName.trim() || suggest(dEndpoint) || "MCP server",
        transport,
        endpoint: transport === "streamable_http" ? dEndpoint.trim() : undefined,
        profileId: transport === "stdio" ? dProfileId : undefined,
        bearerToken: dAuth === "bearer" && dBearer.trim() ? dBearer.trim() : undefined,
        approvedToolNames: [],
        ...(dAlias.trim() ? { mentionAlias: dAlias.trim().toLowerCase() } : {}),
      });
      const createdId = String(created.server.id);
      setLastCreatedId(createdId);
      await loadMcp();
      if (transport === "streamable_http") {
        try {
          await api.discoverMcp(createdId);
          setDStatus({ ok: true, message: `Connected. Discovered tools — approve the ones the model may use.` });
          setExpandedId(createdId);
        } catch (err) {
          // Partial success stays VISIBLE: registered, but discovery failed —
          // retry discovery on THIS ID (never re-register).
          setDStatus({ ok: false, message: `Registered, but discovery failed: ${err instanceof Error ? err.message : String(err)}` });
          setExpandedId(createdId);
        }
      } else {
        setDStatus({ ok: true, message: "Registered. Run Discover to enumerate its tools." });
        setExpandedId(createdId);
      }
      setDialogOpen(false);
      await loadMcp();
    } catch (err) {
      setDStatus({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setDBusy(false);
    }
  };

  const discoverMcpServer = async (id: string) => {
    setBusyId(id);
    onError(null);
    try {
      await api.discoverMcp(id);
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const toggleMcpTool = async (serverId: string, currentApproved: string[], toolName: string, approve: boolean) => {
    setBusyId(serverId);
    onError(null);
    const next = approve ? Array.from(new Set([...currentApproved, toolName])) : currentApproved.filter((t) => t !== toolName);
    try {
      await api.updateMcpServer(serverId, { approvedToolNames: next });
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const toggleMcpDisabled = async (serverId: string, disabled: boolean) => {
    setBusyId(serverId);
    onError(null);
    try {
      await api.updateMcpServer(serverId, { disabled });
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const renameAlias = async (serverId: string, alias: string | null) => {
    setBusyId(serverId);
    onError(null);
    try {
      await api.updateMcpServer(serverId, { mentionAlias: alias });
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "0 0 8px" }}>
          MCP servers extend Noesis with external tools. Mention one in the composer with @ to use it for a turn.
          Tools are denied by default until explicitly approved.
        </p>
        <button className="btn primary" style={{ flexShrink: 0 }} onClick={openDialog} data-testid="add-mcp">
          ＋ Add MCP
        </button>
      </div>

      {dialogOpen && (
        <div className="permission-dialog" role="dialog" aria-modal="true" aria-label="Add MCP server" style={{ marginBottom: 12 }} data-testid="add-mcp-dialog">
          <strong>Connect an MCP server</strong>
          <div className="field">
            <label htmlFor="mcp-d-endpoint">Server URL (Streamable HTTP)</label>
            <input
              id="mcp-d-endpoint"
              value={dEndpoint}
              onChange={(e) => {
                setDEndpoint(e.target.value);
                if (!dNameTouched) setDName(suggest(e.target.value));
                if (!dAliasTouched) setDAlias(suggest(e.target.value).toLowerCase().replace(/[^a-z0-9-]/g, "-"));
              }}
              placeholder="https://mcp.example.com/mcp"
            />
          </div>
          <div className="field">
            <label htmlFor="mcp-d-name">Display name</label>
            <input id="mcp-d-name" value={dName} onChange={(e) => { setDName(e.target.value); setDNameTouched(true); }} />
          </div>
          <div className="field">
            <label htmlFor="mcp-d-alias">Mention name (used as @alias)</label>
            <input id="mcp-d-alias" value={dAlias} onChange={(e) => { setDAlias(e.target.value); setDAliasTouched(true); }} />
          </div>
          <div className="field">
            <label htmlFor="mcp-d-auth">Authentication</label>
            <select id="mcp-d-auth" value={dAuth} onChange={(e) => setDAuth(e.target.value as typeof dAuth)}>
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="oauth" disabled title="OAuth sign-in is configured per server after registration">
                OAuth (configure after adding)
              </option>
            </select>
          </div>
          {dAuth === "bearer" && (
            <div className="field">
              <label htmlFor="mcp-d-bearer">Bearer token (write-only, encrypted at rest)</label>
              <input id="mcp-d-bearer" type="password" value={dBearer} onChange={(e) => setDBearer(e.target.value)} />
            </div>
          )}
          <details>
            <summary style={{ fontSize: 12, color: "var(--text-muted)", cursor: "pointer" }}>Advanced: local stdio server</summary>
            <div className="field" style={{ marginTop: 6 }}>
              <label htmlFor="mcp-d-profile">Operator-installed launch profile</label>
              <select id="mcp-d-profile" value={dProfileId} onChange={(e) => setDProfileId(e.target.value)}>
                <option value="">— use a remote URL above —</option>
                {dProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id} ({p.command})
                  </option>
                ))}
              </select>
              {dProfiles.length === 0 && (
                <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No profiles installed. The operator adds them to <code>&lt;NOESIS_DATA_DIR&gt;/mcp-launch-profiles.json</code>.
                </p>
              )}
            </div>
          </details>
          <div className="permission-dialog-actions">
            <button className="btn primary" disabled={dBusy || (!dProfileId && !dEndpoint.trim())} onClick={() => void submitDialog()}>
              {dBusy ? "Connecting…" : "Connect"}
            </button>
            <button className="btn ghost" disabled={dBusy} onClick={() => setDialogOpen(false)}>
              Cancel
            </button>
          </div>
          {dStatus && (
            <div className={dStatus.ok ? "fallback-notice" : "error-banner"} role={dStatus.ok ? "status" : "alert"}>
              <span>{dStatus.message}</span>
            </div>
          )}
        </div>
      )}

      {/* P1 §3.1: partial-success errors stay VISIBLE after the dialog
        closes (dialogOpen=false) — with a Retry-discovery control on the
        exact server ID. Never a second registration. */}
      {dStatus && !dialogOpen && (
        <div className={dStatus.ok ? "fallback-notice" : "error-banner"} role={dStatus.ok ? "status" : "alert"}>
          <span>{dStatus.message}</span>
          {!dStatus.ok && lastCreatedId && (
            <button
              className="btn ghost"
              style={{ marginLeft: 8, fontSize: 12 }}
              disabled={busyId === lastCreatedId}
              onClick={() => void discoverMcpServer(lastCreatedId)}
            >
              {busyId === lastCreatedId ? "Retrying…" : "Retry discovery"}
            </button>
          )}
        </div>
      )}

      {mcpServers.length === 0 && !dialogOpen && (
        <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
          No MCP servers yet. Click ＋ Add MCP to connect one — then type @ in any chat to use it.
        </p>
      )}

      {mcpServers.map((server) => {
        const sid = String(server.id);
        const disabled = Boolean(server.disabled);
        const approved = Array.isArray(server.approvedToolNames) ? server.approvedToolNames : [];
        const discovered = Array.isArray(server.discoveredTools) ? server.discoveredTools : [];
        const isBusy = busyId === sid;
        const expanded = expandedId === sid;
        return (
          <div key={sid} className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12, marginBottom: 8 }} data-testid="mcp-card">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <div style={{ minWidth: 0 }}>
                <strong>{server.name}</strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8 }}>
                  @{server.mentionAlias ?? sid} · {server.transport}
                  {disabled ? " · disabled" : server.connected ? " · connected" : ""}
                  {discovered.length > 0 ? ` · ${approved.length}/${discovered.length} approved` : ""}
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
                <button type="button" className="btn ghost" style={{ fontSize: 12, padding: "2px 8px" }} disabled={isBusy} onClick={() => setExpandedId(expanded ? null : sid)}>
                  {expanded ? "Hide tools" : "Tools & alias"}
                </button>
                <button type="button" className="btn ghost" style={{ fontSize: 12, padding: "2px 8px" }} disabled={isBusy} onClick={() => void toggleMcpDisabled(sid, !disabled)}>
                  {disabled ? "Enable" : "Disable"}
                </button>
              </div>
            </div>
            {expanded && (
              <div style={{ marginTop: 10, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                <div className="field">
                  <label htmlFor={`mcp-alias-${sid}`}>Mention name (@alias)</label>
                  <input
                    id={`mcp-alias-${sid}`}
                    defaultValue={server.mentionAlias ?? ""}
                    onBlur={(e) => {
                      const next = e.target.value.trim().toLowerCase();
                      if (next && next !== (server.mentionAlias ?? "")) void renameAlias(sid, next);
                    }}
                  />
                </div>
                {discovered.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 260, overflowY: "auto" }}>
                    {discovered.map((t) => {
                      const isApproved = approved.includes(t.name);
                      return (
                        <label key={t.name} style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12 }}>
                          <input
                            type="checkbox"
                            aria-label={`Approve tool ${t.name} on ${server.name}`}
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
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    No tools discovered yet. Click Discover to enumerate tools before approving.
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
