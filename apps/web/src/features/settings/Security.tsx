import { useEffect, useState } from "react";
import { api } from "../../api.js";

interface SecurityProps {
  onError: (msg: string | null) => void;
}

/**
 * Security & access — API tokens and active sessions (audit phase 5).
 *
 * Extracted verbatim from General.tsx so each underlying setting has exactly
 * one authoritative editor: tokens/sessions live here and nowhere else;
 * behavioral/reasoning/composer settings stay in General.
 */
export function Security({ onError }: SecurityProps) {
  return (
    <div>
      <h2 style={{ margin: "0 0 4px" }}>Security &amp; access</h2>
      <p style={{ marginTop: 0, color: "var(--text-muted)", fontSize: 13 }}>
        Bearer tokens for headless access and the devices currently signed in to this account.
      </p>
      <TokensSection />
      <SessionsSection onError={onError} />
      <GrantsSection onError={onError} />
    </div>
  );
}

/** D1 (review §D1): the previously referenced "grant management surface"
 * did not exist. MCP tool-authority grants are listed here with their
 * subject, scope and revocation — the one authoritative manager for the
 * rows the composer's permission dialog creates. */
function GrantsSection({ onError }: { onError: (msg: string | null) => void }) {
  const [grants, setGrants] = useState<Array<Record<string, unknown>> | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (): void => {
    void api
      .listGrants()
      .then((res) => setGrants(res.grants))
      .catch((err: unknown) => onError(err instanceof Error ? err.message : "Could not load grants"));
  };
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const revoke = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      await api.revokeGrant(id);
      load();
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : "Revoke failed");
    } finally {
      setBusy(false);
    }
  };

  const scopeLabel = (g: Record<string, unknown>): string => {
    const scope = String(g["scope"] ?? "?");
    if (scope === "global") return "global";
    if (scope === "turn") return `turn (run ${String(g["scope_id"] ?? "").slice(0, 12)})`;
    return `${scope} · ${String(g["scope_id"] ?? "")}`;
  };

  return (
    <div style={{ marginTop: 24 }}>
      <h3 style={{ marginBottom: 4 }}>MCP tool grants</h3>
      <p style={{ marginTop: 0, color: "var(--text-muted)", fontSize: 13 }}>
        Server-level tool authority created from the composer's permission dialog. Revoking a standing grant takes effect immediately — accepted runs keep their frozen authority.
      </p>
      {grants === null ? (
        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
      ) : grants.length === 0 ? (
        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>No grants yet. Approving a tool in a chat creates one here.</p>
      ) : (
        <table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ textAlign: "left", color: "var(--text-muted)" }}>
              <th style={{ padding: "4px 8px 4px 0" }}>Server</th>
              <th style={{ padding: "4px 8px" }}>Scope</th>
              <th style={{ padding: "4px 8px" }}>Granted</th>
              <th style={{ padding: "4px 8px" }}>Note</th>
              <th style={{ padding: "4px 8px" }}></th>
            </tr>
          </thead>
          <tbody>
            {grants
              .filter((g) => g["revoked_at"] == null)
              .map((g) => (
                <tr key={String(g["id"])} style={{ borderTop: "1px solid var(--border)" }}>
                  <td style={{ padding: "6px 8px 6px 0" }}>{String(g["subject_id"] ?? "")}</td>
                  <td style={{ padding: "6px 8px" }}>{scopeLabel(g)}</td>
                  <td style={{ padding: "6px 8px" }}>{String(g["granted_at"] ?? "").slice(0, 19).replace("T", " ")}</td>
                  <td style={{ padding: "6px 8px", color: "var(--text-muted)" }}>{String(g["note"] ?? "")}</td>
                  <td style={{ padding: "6px 8px" }}>
                    <button type="button" className="btn ghost" disabled={busy} onClick={() => void revoke(String(g["id"]))}>
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Personal access tokens: headless API access. Secret shown exactly once. */
export function TokensSection() {
  type ExpirationChoice = "15m" | "1h" | "24h" | "7d" | "30d" | "never";

const EXPIRATION_LABELS: Array<{ value: ExpirationChoice; label: string }> = [
  { value: "15m", label: "15 minutes" },
  { value: "1h", label: "1 hour" },
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "never", label: "Never expires" },
];

const [tokens, setTokens] = useState<Array<Record<string, unknown>> | null>(null);
  const [name, setName] = useState("");
  // P2-01: expiration presets — the API and client already accepted
  // expiresAt; the UI just never exposed it. "never" stays an explicit
  // choice, not a silent default.
  const [expiration, setExpiration] = useState<ExpirationChoice>("30d");
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await api.listTokens();
      setTokens(res.tokens);
    } catch {
      setError("Could not load tokens.");
    }
  };

  useEffect(() => { void load(); }, []);

  const create = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const minutes: Record<ExpirationChoice, number | null> = {
        "15m": 15,
        "1h": 60,
        "24h": 24 * 60,
        "7d": 7 * 24 * 60,
        "30d": 30 * 24 * 60,
        never: null,
      };
      const effectiveMinutes = minutes[expiration];
      const expiresAt = effectiveMinutes === null ? null : new Date(Date.now() + effectiveMinutes * 60_000).toISOString();
      const res = await api.createToken({ name: name.trim(), expiresAt });
      setCreatedSecret(res.secret);
      setName("");
      await load();
    } catch {
      setError("Could not create the token.");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    try {
      await api.revokeToken(id);
      await load();
    } catch {
      setError("Could not revoke the token.");
    }
  };

  return (
    <>
      <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>API tokens</h2>
      <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
        Bearer tokens for headless access: <code>Authorization: Bearer npat_…</code>. The secret is shown once at creation — store it immediately.
      </p>
      {createdSecret && (
        <div style={{ border: "1px solid var(--warning, orange)", borderRadius: 6, padding: 8, marginBottom: 8 }}>
          <p style={{ margin: "0 0 4px", fontSize: 12, fontWeight: 600 }}>Copy this token now — it will not be shown again:</p>
          <code style={{ fontSize: 12, wordBreak: "break-all" }}>{createdSecret}</code>
          <div style={{ marginTop: 6 }}>
            <button type="button" style={{ fontSize: 12 }} onClick={() => { void navigator.clipboard.writeText(createdSecret); setCreatedSecret(null); }}>
              Copy and dismiss
            </button>
          </div>
        </div>
      )}
      <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap", alignItems: "center" }}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Token name (e.g. CI script)" aria-label="Token name" maxLength={200} style={{ flex: 1, maxWidth: 260 }} />
        <select value={expiration} onChange={(e) => setExpiration(e.target.value as ExpirationChoice)} aria-label="Token expiration" style={{ fontSize: 12 }}>
          {EXPIRATION_LABELS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <button type="button" className="btn primary" onClick={() => void create()} disabled={busy || name.trim() === ""}>
          {busy ? "Creating…" : "Create token"}
        </button>
      </div>
      {tokens === null && <p role="status">Loading…</p>}
      {tokens?.length === 0 && <p style={{ fontSize: 13 }}>No API tokens.</p>}
      {tokens?.map((t) => {
        const expires = typeof t["expiresAt"] === "string" ? new Date(t["expiresAt"] as string) : null;
        const expired = expires !== null && expires.getTime() <= Date.now();
        return (
          <div key={String(t["id"])} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, padding: "4px 0" }}>
            <span style={{ flex: 1 }}>{String(t["name"])}</span>
            <code style={{ color: "var(--text-muted)" }}>{String(t["prefix"])}…</code>
            <span style={{ color: expired ? "var(--error, #c33)" : "var(--text-muted)" }}>
              {expires === null
                ? "no expiration"
                : expired
                  ? `expired ${expires.toLocaleDateString()}`
                  : `expires ${expires.toLocaleString()}`}
            </span>
            <span style={{ color: "var(--text-muted)" }}>
              {typeof t["lastUsedAt"] === "string" ? `last used ${new Date(t["lastUsedAt"] as string).toLocaleDateString()}` : "never used"}
            </span>
            <button type="button" onClick={() => void revoke(String(t["id"]))} aria-label={`Revoke token ${String(t["name"])}`}>
              Revoke
            </button>
          </div>
        );
      })}
      {error && <div className="error-banner" role="alert">{error}</div>}
    </>
  );
}

/** Active sessions (this owner) with revoke. Backed by GET /sessions and
 * DELETE /sessions/:id — previously read-only-at-best (no UI at all). */
export function SessionsSection({ onError }: { onError: (msg: string | null) => void }) {
  const [sessions, setSessions] = useState<Array<Record<string, unknown>> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await api.listSessions();
      setSessions(res.sessions);
      onError(null);
    } catch {
      setError("Could not load sessions.");
      onError("Could not load sessions.");
    }
  };

  useEffect(() => { void load(); }, [onError]);

  const revoke = async (id: string) => {
    try {
      await api.revokeSession(id);
      await load();
      onError(null);
    } catch {
      setError("Could not revoke the session.");
      onError("Could not revoke the session.");
    }
  };

  return (
    <>
      <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Active sessions</h2>
      <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
        Signed-in devices for this account. Revoking a session signs that device out (revoking the current one signs you out here).
      </p>
      {sessions === null && <p role="status">Loading…</p>}
      {sessions?.length === 0 && <p style={{ fontSize: 13 }}>No active sessions.</p>}
      {/* Contract: the endpoint returns raw DB row fields — id, created_at,
          last_used_at, expires_at, user_agent, revoked_at (auth.ts). The
          endpoint does not expose which row is the CURRENT session, so the UI
          does not claim to identify it. */}
      {sessions?.map((s) => {
        const revoked = typeof s["revoked_at"] === "string" && s["revoked_at"] !== "";
        const agent = typeof s["user_agent"] === "string" && s["user_agent"] !== "" ? s["user_agent"] : String(s["id"]);
        return (
          <div key={String(s["id"])} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, padding: "4px 0", opacity: revoked ? 0.55 : undefined }}>
            <span style={{ flex: 1 }}>
              {agent}
              {revoked && <span style={{ color: "var(--text-muted)" }}> (revoked)</span>}
            </span>
            {typeof s["created_at"] === "string" && (
              <span style={{ color: "var(--text-muted)" }}>since {new Date(s["created_at"] as string).toLocaleDateString()}</span>
            )}
            {typeof s["last_used_at"] === "string" && (
              <span style={{ color: "var(--text-muted)" }}>last used {new Date(s["last_used_at"] as string).toLocaleDateString()}</span>
            )}
            <button
              type="button"
              onClick={() => void revoke(String(s["id"]))}
              aria-label={revoked ? "Session already revoked" : "Revoke session"}
              disabled={revoked}
              title={revoked ? "This session is already revoked" : "Revoke session"}
            >
              Revoke
            </button>
          </div>
        );
      })}
      {error && <div className="error-banner" role="alert">{error}</div>}
    </>
  );
}
