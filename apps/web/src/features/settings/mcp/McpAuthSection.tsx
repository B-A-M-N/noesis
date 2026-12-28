/** Per-server auth management (G-4): bearer rotation + PKCE OAuth
 * sign-in. Extracted verbatim from MCP.tsx.
 * Backend routes existed (PATCH bearerToken, /oauth/start, /oauth/callback,
 * DELETE /oauth) with no UI. OAuth redirect lands at the operator-supplied
 * redirect URI; the code is pasted back here to complete the exchange. */
import { useState } from "react";
import { api } from "../../../api.js";

export function AuthSection({
  sid,
  serverName,
  transport,
  onDone,
  onError,
}: {
  sid: string;
  serverName: string;
  transport: string;
  onDone: () => Promise<void> | void;
  onError: (msg: string | null) => void;
}) {
  const [mode, setMode] = useState<"bearer" | "oauth">("bearer");
  const [bearer, setBearer] = useState("");
  const [oauthOpen, setOauthOpen] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [state, setState] = useState("");
  const [oauthCfg, setOauthCfg] = useState({ authorizationEndpoint: "", tokenEndpoint: "", clientId: "", redirectUri: "", scope: "" });
  const [busy, setBusy] = useState(false);

  const rotateBearer = async () => {
    setBusy(true);
    try {
      await api.updateMcpServer(sid, { bearerToken: bearer });
      setBearer("");
      onError(null);
      await onDone();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Bearer rotation failed.");
    } finally {
      setBusy(false);
    }
  };

  const startOAuth = async () => {
    setBusy(true);
    try {
      const res = await api.startMcpOAuth(sid, {
        authorizationEndpoint: oauthCfg.authorizationEndpoint,
        tokenEndpoint: oauthCfg.tokenEndpoint,
        clientId: oauthCfg.clientId,
        redirectUri: oauthCfg.redirectUri,
        scope: oauthCfg.scope || undefined,
      });
      // Defense in depth: the server schema already restricts to http(s),
      // but this URL reaches window.open() and an anchor — validate at the
      // sink so a compromised or proxied response cannot inject javascript:.
      if (!/^https?:\/\//i.test(res.authorizationUrl)) {
        throw new Error("Authorization URL must be http(s)");
      }
      setAuthUrl(res.authorizationUrl);
      setState(res.state);
      window.open(res.authorizationUrl, "_blank", "noopener");
    } catch (err) {
      onError(err instanceof Error ? err.message : "OAuth start failed.");
    } finally {
      setBusy(false);
    }
  };

  const completeOAuth = async () => {
    setBusy(true);
    try {
      await api.completeMcpOAuth(sid, { code: code.trim(), state, redirectUri: oauthCfg.redirectUri });
      setOauthOpen(false);
      setAuthUrl(null);
      setCode("");
      onError(null);
      await onDone();
    } catch (err) {
      onError(err instanceof Error ? err.message : "OAuth exchange failed — check the code and state.");
    } finally {
      setBusy(false);
    }
  };

  const clearOAuth = async () => {
    setBusy(true);
    try {
      await api.clearMcpOAuth(sid);
      onError(null);
      await onDone();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Could not clear OAuth.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="field" style={{ border: "1px dashed var(--border)", borderRadius: 6, padding: 8 }}>
      <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6 }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>Authentication</span>
        <select value={mode} onChange={(e) => setMode(e.target.value as "bearer" | "oauth")} aria-label="Auth mode" style={{ fontSize: 12 }}>
          <option value="bearer">Bearer token</option>
          <option value="oauth">OAuth (PKCE)</option>
        </select>
      </div>
      {mode === "bearer" && (
        <div style={{ display: "flex", gap: 6 }}>
          <input
            type="password"
            value={bearer}
            onChange={(e) => setBearer(e.target.value)}
            /* streamable_http is the real HTTP transport kind; the previous
               "http" check matched nothing and the hint never showed. */
            placeholder={transport === "streamable_http" ? "New bearer token (blank = keep)" : "Bearer token (HTTP transport)"}
            aria-label={`New bearer token for ${serverName}`}
            maxLength={4096}
            style={{ flex: 1, fontSize: 12 }}
          />
          <button type="button" style={{ fontSize: 12 }} onClick={() => void rotateBearer()} disabled={busy || bearer === ""}>
            Rotate
          </button>
          <button
            type="button"
            style={{ fontSize: 12 }}
            onClick={() => {
              setBearer("");
              void (async () => {
                setBusy(true);
                try {
                  await api.updateMcpServer(sid, { bearerToken: "" });
                  await onDone();
                } catch (err) {
                  // A failed clear left the button silently stuck before —
                  // surface it like the Rotate path does.
                  onError(err instanceof Error ? err.message : "Could not clear bearer token.");
                } finally {
                  setBusy(false);
                }
              })();
            }}
            disabled={busy}
          >
            Clear
          </button>
        </div>
      )}
      {mode === "oauth" && (
        <div style={{ display: "grid", gap: 6 }}>
          {!oauthOpen ? (
            <button type="button" style={{ fontSize: 12, justifySelf: "start" }} onClick={() => setOauthOpen(true)} disabled={busy}>
              Configure OAuth sign-in
            </button>
          ) : (
            <>
              {(
                [
                  ["authorizationEndpoint", "Authorization endpoint URL"],
                  ["tokenEndpoint", "Token endpoint URL"],
                  ["clientId", "Client ID"],
                  ["redirectUri", "Redirect URI (must match the provider)"],
                  ["scope", "Scope (optional)"],
                ] as Array<[keyof typeof oauthCfg, string]>
              ).map(([key, label]) => (
                <label key={key} style={{ fontSize: 12 }}>
                  {label}
                  <input
                    value={oauthCfg[key]}
                    onChange={(e) => setOauthCfg((c) => ({ ...c, [key]: e.target.value }))}
                    style={{ width: "100%", fontSize: 12 }}
                  />
                </label>
              ))}
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="primary" style={{ fontSize: 12 }} onClick={() => void startOAuth()} disabled={busy || !oauthCfg.authorizationEndpoint || !oauthCfg.tokenEndpoint || !oauthCfg.clientId || !oauthCfg.redirectUri}>
                  {busy ? "Starting…" : "Open provider sign-in"}
                </button>
                <button type="button" style={{ fontSize: 12 }} onClick={() => { setOauthOpen(false); setAuthUrl(null); }}>
                  Cancel
                </button>
              </div>
              {authUrl && (
                <>
                  <p style={{ fontSize: 11, color: "var(--text-muted)", margin: 0 }}>
                    If the provider tab did not open, authorize manually: <a href={authUrl} target="_blank" rel="noopener noreferrer">authorization URL</a>. Then paste the code:
                  </p>
                  <input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder="Authorization code"
                    aria-label="Authorization code"
                    style={{ fontSize: 12 }}
                  />
                  <button type="button" className="primary" style={{ fontSize: 12, justifySelf: "start" }} onClick={() => void completeOAuth()} disabled={busy || code.trim() === ""}>
                    {busy ? "Exchanging…" : "Complete sign-in"}
                  </button>
                </>
              )}
            </>
          )}
          <button type="button" style={{ fontSize: 12, justifySelf: "start" }} onClick={() => void clearOAuth()} disabled={busy}>
            Remove OAuth credentials
          </button>
        </div>
      )}
    </div>
  );
}
