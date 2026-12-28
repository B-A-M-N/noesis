/** Add-MCP dialog (G-4): remote URL + bearer + stdio profile selection.
 * Extracted verbatim from MCP.tsx; the container owns all state and passes
 * it down — zero behavior change. */

export interface AddMcpDialogProps {
  dEndpoint: string;
  dName: string;
  dAlias: string;
  dAuth: "none" | "bearer" | "oauth";
  dBearer: string;
  dProfileId: string;
  dProfiles: Array<{ id: string; command: string }>;
  dBusy: boolean;
  dStatus: { ok: boolean; message: string } | null;
  setDEndpoint: (v: string) => void;
  setDName: (v: string) => void;
  setDAlias: (v: string) => void;
  setDAuth: (v: "none" | "bearer" | "oauth") => void;
  setDBearer: (v: string) => void;
  setDProfileId: (v: string) => void;
  setDialogOpen: (v: boolean) => void;
  submitDialog: () => void;
}

export function AddMcpDialog(props: AddMcpDialogProps) {
  const {
    dEndpoint, dName, dAlias, dAuth, dBearer, dProfileId, dProfiles, dBusy, dStatus,
    setDEndpoint, setDName, setDAlias, setDAuth, setDBearer,
    setDProfileId, setDialogOpen, submitDialog,
  } = props;
  const suggest = (url: string) => {
    try {
      return new URL(url).hostname.replace(/^www\./, "").split(".")[0] ?? "";
    } catch {
      return "";
    }
  };
  return (
    <div className="permission-dialog" role="dialog" aria-modal="true" aria-label="Add MCP server" style={{ marginBottom: 12 }} data-testid="add-mcp-dialog">
      <strong>Connect an MCP server</strong>
      <div className="field">
        <label htmlFor="mcp-d-endpoint">Server URL (Streamable HTTP)</label>
        <input
          id="mcp-d-endpoint"
          value={dEndpoint}
              onChange={(e) => {
                setDEndpoint(e.target.value);
                setDName(suggest(e.target.value));
                setDAlias(suggest(e.target.value).toLowerCase().replace(/[^a-z0-9-]/g, "-"));
              }}
          placeholder="https://mcp.example.com/mcp"
        />
      </div>
          <div className="field">
            <label htmlFor="mcp-d-name">Display name</label>
            <input id="mcp-d-name" value={dName} onChange={(e) => { setDName(e.target.value); }} />
          </div>
          <div className="field">
            <label htmlFor="mcp-d-alias">Mention name (used as @alias)</label>
            <input id="mcp-d-alias" value={dAlias} onChange={(e) => { setDAlias(e.target.value); }} />
          </div>
      <div className="field">
        <label htmlFor="mcp-d-auth">Authentication</label>
        <select id="mcp-d-auth" value={dAuth} onChange={(e) => setDAuth(e.target.value as typeof dAuth)}>
          <option value="none">None</option>
          <option value="bearer">Bearer token</option>
          <option value="oauth" title="OAuth is configured per server after registration (Tools & alias → Authentication)">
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
  );
}
