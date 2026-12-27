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
  // — each control drives the real PUT /settings field). Personal
  // instructions are edited ONLY in Instructions & memory — one authoritative
  // editor per setting (UI audit P1: duplicate General/Security editors).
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
      <p style={{ margin: "0 0 12px", color: "var(--text-muted)", fontSize: 13 }}>
        Applies when the composer is left on <strong>Default</strong>. A chat-specific or model-specific preference, or an
        explicit choice for one message, always wins. Higher effort allows deeper analysis; simple questions can still get
        concise answers.
      </p>
      {!loaded ? (
        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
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
          {!dirty && saved !== "" && <p style={{ margin: "8px 0 0", fontSize: 12, color: "var(--text-muted)" }}>Saved: {saved}</p>}
          {saving && <p style={{ margin: "8px 0 0", fontSize: 12 }} role="status">Saving…</p>}

          <h2 style={{ fontSize: 16, margin: "20px 0 4px" }}>Response detail</h2>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>Default response length for plain sends (adaptive lets the model decide).</p>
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
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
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
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
            Owner-wide daily input-token cap enforced from UTC midnight. Empty = no cap.
          </p>
          {/* text + inputMode, NOT type=number: malformed number input reports
              "" which would silently send null (cap wipe). Errors surface via
              onError instead. */}
          <input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            aria-label="Daily token cap"
            placeholder="no cap"
            value={usageCap}
            onChange={(e) => setUsageCap(e.target.value)}
            style={{ width: 160, marginRight: 8 }}
          />
          <button
            className="btn primary"
            onClick={() => {
              const trimmed = usageCap.trim();
              if (trimmed === "") {
                void saveField({ usageCapTokensPerDay: null });
                return;
              }
              if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
                onError("Daily token cap must be a whole non-negative number, or empty for no cap.");
                return;
              }
              void saveField({ usageCapTokensPerDay: Number(trimmed) });
            }}
            disabled={saving || usageCap === capSaved}
          >
            Save cap
          </button>

          {/* Personal instructions: edited ONLY in Instructions & memory.
              API tokens/sessions: edited ONLY in Security & access. */}
        </>
      )}
    </div>
  );
}
