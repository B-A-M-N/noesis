import { useEffect, useRef, useState } from "react";
import { api } from "../../api.js";

// "Auto" here means "no owner default saved": nothing is transmitted for
// plain Default sends and the provider's own behavior applies. Distinct from
// the composer's "Default" (inherit what this control saves).
const EFFORT_OPTIONS = [
  { value: "", label: "Auto (no saved default)" },
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Max" },
] as const;

/** §behavioral: owner default profile options (composer mirrors these). */
const PROFILE_OPTIONS = [
  { value: "default", label: "Default (core doctrine only)" },
  { value: "engineering_standard", label: "Engineering Standard" },
  { value: "evidence_first", label: "Evidence First" },
  { value: "adversarial_review", label: "Adversarial Review" },
  { value: "implementation_delivery", label: "Implementation Delivery" },
] as const;

interface GeneralProps {
  onError: (msg: string | null) => void;
  onSettingsChanged?: () => void;
}

/**
 * Settings → General: the owner-wide Default reasoning preference.
 *
 * One save path (PUT /api/v1/settings with defaultEffort) through the
 * canonical scoped preference store. Chat/model preferences and one-turn
 * composer overrides take priority; this is the fallback for a plain
 * "Default" selection. The composer stays the single source of the
 * per-turn choice — this only changes what "Default" inherits.
 */
export function General({ onError, onSettingsChanged }: GeneralProps) {
  const [loaded, setLoaded] = useState(false);
  const [saved, setSaved] = useState<string>(""); // persisted value ("")
  const [choice, setChoice] = useState<string>(""); // editable value ("")
  const [saving, setSaving] = useState(false);
  const loadSeq = useRef(0);
  // Remaining owner-wide settings (audit P1: exposed here instead of placebo
  // — each control drives the real PUT /settings field).
  const [personalInstructions, setPersonalInstructions] = useState("");
  const [piSaved, setPiSaved] = useState("");
  const [defaultDetail, setDefaultDetail] = useState("adaptive");
  const [detailSaved, setDetailSaved] = useState("adaptive");
  // §behavioral: owner default profile; "default" = core doctrine only.
  const [behavioralProfile, setBehavioralProfile] = useState("default");
  const [profileSaved, setProfileSaved] = useState("default");
  const [sendOnEnter, setSendOnEnter] = useState(true);
  const [enterSaved, setEnterSaved] = useState(true);
  const [usageCap, setUsageCap] = useState("");
  const [capSaved, setCapSaved] = useState("");

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await api.getSettings();
      if (seq !== loadSeq.current) return; // stale load from a previous session/view
      const raw = res.settings?.["defaultEffort"];
      const value = typeof raw === "string" && EFFORT_OPTIONS.some((o) => o.value === raw) ? raw : "";
      setSaved(value);
      setChoice(value);
      // The other owner-wide fields (real backend contract, audit P1).
      setPersonalInstructions(typeof res.settings?.["personalInstructions"] === "string" ? (res.settings["personalInstructions"] as string) : "");
      setPiSaved(typeof res.settings?.["personalInstructions"] === "string" ? (res.settings["personalInstructions"] as string) : "");
      const detailRaw = res.settings?.["defaultDetail"];
      const detail = detailRaw === "brief" || detailRaw === "standard" || detailRaw === "comprehensive" ? detailRaw : "adaptive";
      setDefaultDetail(detail);
      setDetailSaved(detail);
      // §behavioral: unknown ids fall back to "default" (never crash on a
      // registry the UI predates).
      const profileRaw = res.settings?.["behavioralProfile"];
      const profile = typeof profileRaw === "string" && PROFILE_OPTIONS.some((o) => o.value === profileRaw) ? profileRaw : "default";
      setBehavioralProfile(profile);
      setProfileSaved(profile);
      setSendOnEnter(res.settings?.["sendOnEnter"] !== false);
      setEnterSaved(res.settings?.["sendOnEnter"] !== false);
      const capRaw = res.settings?.["usageCapTokensPerDay"];
      setUsageCap(typeof capRaw === "number" ? String(capRaw) : "");
      setCapSaved(typeof capRaw === "number" ? String(capRaw) : "");
      setLoaded(true);
      onError(null);
    } catch {
      if (seq !== loadSeq.current) return;
      onError("Could not load settings. Check your connection and retry.");
      setLoaded(true);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dirty = choice !== saved;

  /** Save one owner-wide field (or a small patch); refresh saved mirrors
   * from the response-less PUT by re-reading settings. */
  const saveField = async (patch: Record<string, unknown>) => {
    if (saving) return;
    setSaving(true);
    try {
      await api.updateSettings(patch);
      await load();
      onError(null);
      onSettingsChanged?.();
    } catch {
      onError("Saving the setting failed. Your previous value is still active — retry.");
    } finally {
      setSaving(false);
    }
  };

  const save = async (next: string) => {
    if (saving) return;
    setSaving(true);
    try {
      await api.updateSettings({ defaultEffort: next === "" ? null : next });
      setSaved(next);
      setChoice(next);
      onError(null);
      onSettingsChanged?.();
    } catch {
      // Keep the prior active value and the editable choice; no false "Saved".
      onError("Saving the default reasoning failed. Your previous setting is still active — retry.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <h2 style={{ fontSize: 16, margin: "0 0 4px" }}>Default reasoning</h2>
      <p style={{ margin: "0 0 12px", color: "var(--muted, #9a9a9a)", fontSize: 13 }}>
        Applies when the composer is left on <strong>Default</strong>. A chat-specific or model-specific preference, or an
        explicit choice for one message, always wins. Higher effort allows deeper analysis; simple questions can still get
        concise answers.
      </p>
      {!loaded ? (
        <p style={{ color: "var(--muted, #9a9a9a)", fontSize: 13 }}>Loading…</p>
      ) : (
        <>
          <label htmlFor="default-effort-select" style={{ display: "block", marginBottom: 4, fontSize: 13 }}>
            Default reasoning effort
          </label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              id="default-effort-select"
              value={choice}
              onChange={(e) => setChoice(e.target.value)}
              disabled={saving}
              style={{ minWidth: 160 }}
            >
              {EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <button className="btn primary" onClick={() => void save(choice)} disabled={saving || !dirty}>
              {saving ? "Saving…" : "Save"}
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                setChoice("");
                void save("");
              }}
              disabled={saving || (choice === "" && !dirty)}
              aria-label="Reset to Auto"
            >
              Reset to Auto
            </button>
          </div>
          {!dirty && saved !== "" && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--muted, #9a9a9a)" }}>Saved: {saved}</p>}
          {saving && <p style={{ margin: "8px 0 0", fontSize: 12 }} role="status">Saving…</p>}

          <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Response detail</h2>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--muted, #9a9a9a)" }}>Default response length for plain sends (adaptive lets the model decide).</p>
          <select
            aria-label="Default response detail"
            value={defaultDetail}
            onChange={(e) => setDefaultDetail(e.target.value)}
            disabled={saving}
            style={{ minWidth: 160 }}
          >
            <option value="adaptive">Adaptive</option>
            <option value="brief">Brief</option>
            <option value="standard">Standard</option>
            <option value="comprehensive">Comprehensive</option>
          </select>{" "}
          <button className="btn primary" onClick={() => void saveField({ defaultDetail })} disabled={saving || defaultDetail === detailSaved}>
            Save detail
          </button>

          <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Behavioral profile</h2>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--muted, #9a9a9a)" }}>
            How models approach work — Noesis's methodology, independent of provider. The composer can override this per turn.
          </p>
          <select
            aria-label="Default behavioral profile"
            value={behavioralProfile}
            onChange={(e) => setBehavioralProfile(e.target.value)}
            disabled={saving}
            style={{ minWidth: 240 }}
          >
            {PROFILE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>{" "}
          <button
            className="btn primary"
            onClick={() => void saveField({ behavioralProfile })}
            disabled={saving || behavioralProfile === profileSaved}
          >
            Save profile
          </button>

          <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Composer</h2>
          <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={sendOnEnter}
              onChange={(e) => setSendOnEnter(e.target.checked)}
            />
            Enter submits the message
          </label>{" "}
          <button className="btn primary" onClick={() => void saveField({ sendOnEnter })} disabled={saving || sendOnEnter === enterSaved}>
            Save composer
          </button>

          <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Daily token cap</h2>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--muted, #9a9a9a)" }}>
            Owner-wide daily input-token cap enforced from UTC midnight. Empty = no cap.
          </p>
          <input
            type="number"
            min={0}
            aria-label="Daily token cap"
            placeholder="no cap"
            value={usageCap}
            onChange={(e) => setUsageCap(e.target.value)}
            style={{ width: 160, marginRight: 8 }}
          />
          <button className="btn primary" onClick={() => void saveField({ usageCapTokensPerDay: usageCap.trim() === "" ? null : Number(usageCap) })} disabled={saving || usageCap === capSaved}>
            Save cap
          </button>

          <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Personal instructions</h2>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--muted, #9a9a9a)" }}>
            Owner-wide instructions appended to every conversation (≤50k chars).
          </p>
          <textarea
            aria-label="Personal instructions"
            value={personalInstructions}
            onChange={(e) => setPersonalInstructions(e.target.value)}
            rows={4}
            maxLength={50_000}
            style={{ width: "100%" }}
          />
          <div style={{ marginTop: 8 }}>
            <button className="btn primary" onClick={() => void saveField({ personalInstructions })} disabled={saving || personalInstructions === piSaved}>
              Save instructions
            </button>
          </div>
          {saving && <p style={{ margin: "8px 0 0", fontSize: 12 }} role="status">Saving…</p>}

          <SessionsSection onError={onError} />

          <TokensSection />
        </>
      )}
    </div>
  );
}

/** Personal access tokens: headless API access. Secret shown exactly once. */
function TokensSection() {
  const [tokens, setTokens] = useState<Array<Record<string, unknown>> | null>(null);
  const [name, setName] = useState("");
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
      const res = await api.createToken({ name: name.trim() });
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
      <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--muted, #9a9a9a)" }}>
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
      <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Token name (e.g. CI script)" aria-label="Token name" maxLength={200} style={{ flex: 1, maxWidth: 260 }} />
        <button type="button" className="btn primary" onClick={() => void create()} disabled={busy || name.trim() === ""}>
          {busy ? "Creating…" : "Create token"}
        </button>
      </div>
      {tokens === null && <p role="status">Loading…</p>}
      {tokens?.length === 0 && <p style={{ fontSize: 13 }}>No API tokens.</p>}
      {tokens?.map((t) => (
        <div key={String(t["id"])} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, padding: "4px 0" }}>
          <span style={{ flex: 1 }}>{String(t["name"])}</span>
          <code style={{ color: "var(--muted, #9a9a9a)" }}>{String(t["prefix"])}…</code>
          <span style={{ color: "var(--muted, #9a9a9a)" }}>
            {typeof t["lastUsedAt"] === "string" ? `last used ${new Date(t["lastUsedAt"] as string).toLocaleDateString()}` : "never used"}
          </span>
          <button type="button" onClick={() => void revoke(String(t["id"]))} aria-label={`Revoke token ${String(t["name"])}`}>
            Revoke
          </button>
        </div>
      ))}
      {error && <div className="error-banner" role="alert">{error}</div>}
    </>
  );
}

/** Active sessions (this owner) with revoke. Backed by GET /sessions and
 * DELETE /sessions/:id — previously read-only-at-best (no UI at all). */
function SessionsSection({ onError }: { onError: (msg: string | null) => void }) {
  const [sessions, setSessions] = useState<Array<Record<string, unknown>> | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await api.listSessions();
      setSessions(res.sessions);
      setError(null);
    } catch {
      setError("Could not load sessions.");
    }
  };

  useEffect(() => { void load(); }, []);

  const revoke = async (id: string) => {
    setBusyId(id);
    try {
      await api.revokeSession(id);
      await load();
    } catch {
      setError("Could not revoke the session.");
      onError("Could not revoke the session.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Active sessions</h2>
      <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--muted, #9a9a9a)" }}>
        Signed-in devices for this account. Revoking a session signs that device out (revoking the current one signs you out here).
      </p>
      {sessions === null && <p role="status">Loading…</p>}
      {sessions?.length === 0 && <p style={{ fontSize: 13 }}>No active sessions.</p>}
      {sessions?.map((s) => {
        const id = String(s["id"]);
        const revoked = s["revoked_at"] != null;
        return (
          <div key={id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, padding: "4px 0", opacity: revoked ? 0.5 : 1 }}>
            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }} title={String(s["user_agent"] ?? "")}>
              {String(s["user_agent"] ?? "Unknown device").slice(0, 60)}
            </span>
            <span style={{ color: "var(--muted, #9a9a9a)" }}>
              {typeof s["last_used_at"] === "string" ? new Date(s["last_used_at"] as string).toLocaleString() : ""}
            </span>
            {!revoked && (
              <button type="button" onClick={() => void revoke(id)} disabled={busyId === id} aria-label={`Revoke session ${id}`}>
                {busyId === id ? "Revoking…" : "Revoke"}
              </button>
            )}
          </div>
        );
      })}
      {error && <div className="error-banner" role="alert">{error}</div>}
    </>
  );
}
