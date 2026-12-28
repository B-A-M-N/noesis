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
import { AuthSection } from "./mcp/McpAuthSection.js";
import { proposeBulkApproval } from "./mcpBulkReview.js";
import { AddMcpDialog } from "./mcp/AddMcpDialog.js";

const DEFAULT_TOOL_TIMEOUT_S = 60;

export interface MCPTabProps {
  onError: (msg: string | null) => void;
}

interface McpServerRow {
  id: string;
  name: string;
  transport: string;
  disabled: boolean;
  /** Audit P1: launch fingerprint no longer matches the operator profile. */
  profileMismatch?: boolean;
  /** Stored operator profile id (stdio); needed for one-click re-approval. */
  launchProfileId?: string | null;
  /** Per-server tool-call ceiling (ms); null = default 60s. */
  toolTimeoutMs?: number | null;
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
  // Audit P1: per-server tool-name filter for large catalogs.
  const [toolFilters, setToolFilters] = useState<Record<string, string>>({});
  // P1-02 review workflow: the pending bulk proposal (serverId, checked
  // set, counts) — rendered in a confirm dialog, applied only on Confirm.
  const [bulkReview, setBulkReview] = useState<{
    serverId: string;
    serverName: string;
    tools: Array<{ name: string; description?: string; readOnlyHint?: boolean }>;
    proposed: string[];
    summary: { currentlyApproved: number; additional: number; revocations: number; resulting: number };
  } | null>(null);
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
  const [importPanelOpen, setImportPanelOpen] = useState(false);
  const [installedServers, setInstalledServers] = useState<Array<{ source: string; configPath: string; name: string; transport: "stdio" | "http"; command?: string; argsCount: number; url?: string; envKeys: string[] }>>([]);
  const [importLoaded, setImportLoaded] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importSelection, setImportSelection] = useState<Set<string>>(new Set());
  const [importStatus, setImportStatus] = useState<{ ok: boolean; message: string } | null>(null);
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

  const loadInstalled = async () => {
    setImportBusy(true);
    setImportStatus(null);
    try {
      const r = await api.listInstalledMcp();
      setInstalledServers(r.discovered);
      setImportLoaded(true);
    } catch (err) {
      setImportStatus({ ok: false, message: `Scan failed: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setImportBusy(false);
    }
  };

  const submitImport = async () => {
    setImportBusy(true);
    setImportStatus(null);
    const names = [...importSelection];
    try {
      const r = await api.importInstalledMcp(names);
      const okCount = r.results.filter((x) => x.ok).length;
      const failLines = r.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.error}`);
      await loadMcp();
      if (okCount > 0) setExpandedId(String(r.results.find((x) => x.ok)?.serverId ?? ""));
      setImportStatus({
        ok: failLines.length === 0,
        message:
          failLines.length === 0
            ? `Imported ${okCount} server${okCount === 1 ? "" : "s"} — approve the tools the model may use.`
            : `Imported ${okCount}. Failed: ${failLines.join("; ")}`,
      });
      setImportSelection(new Set());
    } catch (err) {
      setImportStatus({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setImportBusy(false);
    }
  };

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

  // P1-02: proposal semantics live in the pure, unit-tested helper
  // (mcpBulkReview.ts); the component only renders + confirms.
  const suggestBulk = (
    serverId: string,
    discovered: Array<{ name: string; description?: string; readOnlyHint?: boolean }>,
    currentApproved: string[],
    mode: "all" | "readonly" | "none",
  ): { serverId: string; proposed: string[]; summary: { currentlyApproved: number; additional: number; revocations: number; resulting: number } } => {
    const { proposed, summary } = proposeBulkApproval(discovered, currentApproved, mode);
    return { serverId, proposed, summary };
  };

  const applyBulk = async (serverId: string, proposed: string[]) => {
    setBusyId(serverId);
    onError(null);
    try {
      await api.updateMcpServer(serverId, { approvedToolNames: proposed });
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

  // Audit P1: per-server tool timeout (long-poll Kontrol tools need minutes).
  const setTimeoutMs = async (serverId: string, value: number | null) => {
    setBusyId(serverId);
    onError(null);
    try {
      await api.updateMcpServer(serverId, { toolTimeoutMs: value });
      await loadMcp();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  // Audit P1: one-click re-approval of a changed stdio launch profile — the
  // server re-resolves the stored profile id, re-hashes, and re-enables.
  const reapproveProfile = async (serverId: string, profileId: string) => {
    setBusyId(serverId);
    onError(null);
    try {
      await api.updateMcpServer(serverId, { profileId, disabled: false });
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

  // P1-2: real removal — the file header has always promised "remove" and
  // import-installed tells operators to delete before re-importing. The
  // confirm guards against losing tool grants by a stray click.
  const deleteMcpServer = async (serverId: string) => {
    if (!window.confirm("Remove this MCP server? Its tool grants are revoked and registered tools disappear.")) return;
    setBusyId(serverId);
    onError(null);
    try {
      await api.deleteMcpServer(serverId);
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
        <span style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          <button
            className="btn ghost"
            style={{ flexShrink: 0 }}
            onClick={() => {
              setImportPanelOpen((v) => !v);
              if (!importLoaded && !importBusy) void loadInstalled();
            }}
            data-testid="import-installed-mcp"
          >
            Import installed…
          </button>
          <button className="btn primary" style={{ flexShrink: 0 }} onClick={openDialog} data-testid="add-mcp">
            ＋ Add MCP
          </button>
        </span>
      </div>

      {dialogOpen && (
        <AddMcpDialog
          dEndpoint={dEndpoint}
          dName={dName}
          dAlias={dAlias}
          dAuth={dAuth}
          dBearer={dBearer}
          dProfileId={dProfileId}
          dProfiles={dProfiles}
          dBusy={dBusy}
          dStatus={dStatus}
          setDEndpoint={setDEndpoint}
          setDName={setDName}
          setDAlias={setDAlias}
          setDAuth={setDAuth}
          setDBearer={setDBearer}
          setDProfileId={setDProfileId}
          setDialogOpen={setDialogOpen}
          submitDialog={() => void submitDialog()}
        />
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

      {importPanelOpen && (
        <div className="field" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12, marginBottom: 8 }}>
          <strong style={{ display: "block", marginBottom: 4 }}>Import installed MCP servers</strong>
          <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "4px 0 8px" }}>
            Detected from local MCP configurations on this machine (Claude Desktop, Claude Code, Codex, OpenCode, .mcp.json).
            Each import registers with <strong>zero approved tools</strong> — approve individual tools after connecting.
            Referenced environment values resolve server-side and never leave the server.
          </p>
          {installedServers.length === 0 && !importLoaded && (
            <button className="btn ghost" disabled={importBusy} onClick={() => void loadInstalled()}>
              {importBusy ? "Scanning…" : "Scan this machine"}
            </button>
          )}
          {importLoaded && installedServers.length === 0 && (
            <p style={{ fontSize: 12, color: "var(--text-muted)" }}>
              No installed MCP configurations found in the known locations.
            </p>
          )}
          {installedServers.length > 0 && (
            <>
              {installedServers.map((d) => {
                const checked = importSelection.has(d.name);
                const alreadyHere = mcpServers.some((s) => String(s.name) === d.name);
                return (
                  <label key={d.name + d.source} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, padding: "3px 0", opacity: alreadyHere ? 0.55 : 1 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={alreadyHere || importBusy}
                      onChange={(e) =>
                        setImportSelection((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(d.name);
                          else next.delete(d.name);
                          return next;
                        })
                      }
                    />
                    <span>
                      <strong>{d.name}</strong>
                      <span style={{ color: "var(--text-muted)", marginLeft: 6 }}>
                        {d.transport === "stdio" ? `${d.command} (+${d.argsCount} args)` : "remote"}
                        {d.envKeys.length > 0 ? ` · env: ${d.envKeys.join(", ")}` : ""}
                        {d.source !== "" ? ` · via ${d.source}` : ""}
                      </span>
                      {alreadyHere && <span style={{ color: "var(--text-muted)", marginLeft: 6 }}>(already registered)</span>}
                    </span>
                  </label>
                );
              })}
              <div className="permission-dialog-actions" style={{ marginTop: 8 }}>
                <button
                  className="btn primary"
                  disabled={importBusy || importSelection.size === 0}
                  onClick={() => void submitImport()}
                >
                  {importBusy ? "Importing…" : `Import ${importSelection.size} server${importSelection.size === 1 ? "" : "s"}`}
                </button>
                <button className="btn ghost" disabled={importBusy} onClick={() => setImportPanelOpen(false)}>
                  Close
                </button>
              </div>
            </>
          )}
          {importStatus && (
            <div className={importStatus.ok ? "fallback-notice" : "error-banner"} role={importStatus.ok ? "status" : "alert"} style={{ marginTop: 8 }}>
              <span>{importStatus.message}</span>
            </div>
          )}
        </div>
      )}

      {mcpServers.length === 0 && !dialogOpen && !importPanelOpen && (
        <p style={{ fontSize: 13, color: "var(--text-muted)" }}>
          No MCP servers yet. Click ＋ Add MCP to connect one, or scan this machine for existing MCP configurations — then type @ in any chat to use it.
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
                {server.profileMismatch ? (
                  <button type="button" className="btn" style={{ fontSize: 12, padding: "2px 8px" }} disabled={isBusy} onClick={() => void reapproveProfile(sid, server.launchProfileId!)} title="Launch profile changed on disk — re-hash and re-enable">
                    Re-approve profile
                  </button>
                ) : null}
                <button type="button" className="btn ghost" style={{ fontSize: 12, padding: "2px 8px" }} disabled={isBusy} onClick={() => void toggleMcpDisabled(sid, !disabled)}>
                  {disabled ? "Enable" : "Disable"}
                </button>
                <button type="button" className="btn ghost" style={{ fontSize: 12, padding: "2px 8px", color: "var(--error, #c33)" }} disabled={isBusy} onClick={() => void deleteMcpServer(sid)}>
                  Remove
                </button>
              </div>
            </div>
            {expanded && (
              <div style={{ marginTop: 10, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                {server.profileMismatch ? (
                  <div style={{ fontSize: 12, color: "var(--warning, #b8860b)", marginBottom: 8 }}>
                    Launch profile changed on disk — this server was auto-disabled. Use "Re-approve profile" after reviewing the change.
                  </div>
                ) : null}
                {/* Audit P1: bulk approval toolbar + search over large
                    catalogs (Kontrol = 185 tools). */}
                {discovered.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginBottom: 8 }}>
                    <input
                      type="search"
                      placeholder={`Filter ${discovered.length} tools…`}
                      aria-label={`Filter tools on ${server.name}`}
                      value={toolFilters[sid] ?? ""}
                      onChange={(e) => setToolFilters({ ...toolFilters, [sid]: e.target.value })}
                      style={{ flex: "1 1 140px", minWidth: 120, fontSize: 12 }}
                    />
                    <button
                      type="button"
                      className="btn"
                      style={{ fontSize: 12, padding: "2px 8px" }}
                      disabled={isBusy}
                      onClick={() => {
                        const suggestion = suggestBulk(sid, discovered, approved, "all");
                        setBulkReview({ serverName: server.name, tools: discovered, ...suggestion });
                      }}
                    >
                      Approve all…
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      style={{ fontSize: 12, padding: "2px 8px" }}
                      disabled={isBusy}
                      onClick={() => {
                        const suggestion = suggestBulk(sid, discovered, approved, "readonly");
                        setBulkReview({ serverName: server.name, tools: discovered, ...suggestion });
                      }}
                      title="Suggests read-only tools from MCP annotations (fallback: name signals) — reviewed before applying"
                    >
                      Review suggested read-only…
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      style={{ fontSize: 12, padding: "2px 8px", color: "var(--error, #c33)" }}
                      disabled={isBusy || approved.length === 0}
                      onClick={() => {
                        const suggestion = suggestBulk(sid, discovered, approved, "none");
                        setBulkReview({ serverName: server.name, tools: discovered, ...suggestion });
                      }}
                    >
                      Revoke all…
                    </button>
                  </div>
                )}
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
                {/* Audit P1: per-server tool timeout. Long-poll wait/build
                    tools need minutes; the 60 s default starves them. */}
                <div className="field">
                  <label htmlFor={`mcp-timeout-${sid}`}>
                    Tool timeout (seconds; default {Math.round(DEFAULT_TOOL_TIMEOUT_S)})
                  </label>
                  <input
                    id={`mcp-timeout-${sid}`}
                    type="number"
                    min={1}
                    max={900}
                    defaultValue={server.toolTimeoutMs ? server.toolTimeoutMs / 1000 : ""}
                    placeholder="60"
                    onBlur={(e) => {
                      const raw = e.target.value.trim();
                      const sec = raw.length === 0 ? null : Number(raw);
                      const nextMs = sec === null ? null : Math.round(sec * 1000);
                      const currentMs = server.toolTimeoutMs ?? null;
                      if (nextMs !== currentMs && (nextMs === null || (Number.isFinite(nextMs) && nextMs >= 1000 && nextMs <= 900_000))) {
                        void setTimeoutMs(sid, nextMs);
                      }
                    }}
                  />
                </div>
                <AuthSection
                  sid={sid}
                  serverName={String(server.name)}
                  transport={String(server.transport)}
                  onDone={() => void loadMcp()}
                  onError={onError}
                />
                {discovered.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 260, overflowY: "auto" }}>
                    {discovered
                      .filter((t) => {
                        const q = (toolFilters[sid] ?? "").toLowerCase();
                        return q.length === 0 || t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q);
                      })
                      .map((t) => {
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
      {bulkReview && (
        <BulkApprovalReviewDialog
          review={bulkReview}
          busy={busyId === bulkReview.serverId}
          onConfirm={(serverId, proposed) => void applyBulk(serverId, proposed)}
          onCancel={() => setBulkReview(null)}
        />
      )}
    </div>
  );
}

/** P1-02: bulk-approval review dialog. Shows the before/after summary and
 * a searchable, editable proposal list; persists only on Confirm. */
function BulkApprovalReviewDialog({
  review,
  busy,
  onConfirm,
  onCancel,
}: {
  review: {
    serverId: string;
    serverName: string;
    tools: Array<{ name: string; description?: string; readOnlyHint?: boolean }>;
    proposed: string[];
    summary: { currentlyApproved: number; additional: number; revocations: number; resulting: number };
  } | null;
  busy: boolean;
  onConfirm: (serverId: string, proposed: string[]) => void;
  onCancel: () => void;
}) {
  const [query, setQuery] = useState("");
  // Working copy of the proposal — the operator can untick individual
  // tools before confirming. Null until opened.
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [lastServerId, setLastServerId] = useState<string | null>(null);
  if (review && review.serverId !== lastServerId) {
    setLastServerId(review.serverId);
    setChecked(new Set(review.proposed));
  }
  if (!review) return null;
  const q = query.trim().toLowerCase();
  const visible = q ? review.tools.filter((t) => t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q)) : review.tools;
  const toggle = (name: string) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };
  return (
    <div className="permission-dialog" role="dialog" aria-modal="true" aria-label={`Review approvals for ${review.serverName}`}>
      <strong>
        Review approvals — @{review.serverName}
      </strong>
      <p className="permission-dialog-detail">
        Currently approved {review.summary.currentlyApproved} · proposed {checked.size}
        {review.summary.additional > 0 ? ` (+${review.summary.additional} new)` : ""}
      </p>
      <input
        type="search"
        placeholder="Filter tools…"
        aria-label={`Filter ${review.serverName} tools in review`}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        style={{ width: "100%", fontSize: 12, marginBottom: 6 }}
      />
      <div className="permission-tool-list" style={{ maxHeight: 280, overflowY: "auto", border: "1px solid var(--border)", borderRadius: 6, padding: 4 }}>
        {visible.map((t) => (
          <label key={t.name} className="permission-tool-row" style={{ display: "flex", gap: 6, alignItems: "baseline", fontSize: 12, padding: "2px 4px" }}>
            <input type="checkbox" checked={checked.has(t.name)} onChange={() => toggle(t.name)} />
            <span className="permission-tool-name" style={{ fontWeight: 500 }}>
              {t.name}
            </span>
            {t.readOnlyHint ? (
              <span style={{ fontSize: 10, color: "var(--muted)", border: "1px solid var(--border)", borderRadius: 4, padding: "0 4px" }}>read-only</span>
            ) : null}
            {t.description ? <span className="permission-tool-desc" style={{ color: "var(--muted)" }}>{t.description.slice(0, 120)}</span> : null}
          </label>
        ))}
        {visible.length === 0 && <p style={{ fontSize: 12, color: "var(--muted)", padding: 4 }}>No tools match “{query}”.</p>}
      </div>
      <div className="permission-dialog-actions" style={{ marginTop: 8 }}>
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => {
            onConfirm(review.serverId, review.tools.map((t) => t.name).filter((n) => checked.has(n)));
            onCancel();
          }}
        >
          Apply {checked.size} approval{checked.size === 1 ? "" : "s"}
        </button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Per-server auth management: bearer rotation + PKCE OAuth sign-in.
 * Backend routes existed (PATCH bearerToken, /oauth/start, /oauth/callback,
 * DELETE /oauth) with no UI. OAuth redirect lands at the operator-supplied
 * redirect URI; the code is pasted back here to complete the exchange. */
