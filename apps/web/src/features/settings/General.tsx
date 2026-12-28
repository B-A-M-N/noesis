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

const THEME_OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

const DETAIL_OPTIONS = [
  { value: "adaptive", label: "Adaptive" },
  { value: "brief", label: "Brief" },
  { value: "standard", label: "Standard" },
  { value: "comprehensive", label: "Comprehensive" },
] as const;

interface GeneralProps {
  onError: (msg: string | null) => void;
  onSettingsChanged?: () => void;
}

/**
 * Settings → General: owner-wide defaults — reasoning, detail, behavioral
 * profile, composer behavior, appearance and the daily token cap.
 *
 * P3 UX audit: every control AUTOSAVES on change (no per-section Save
 * buttons). Persistence goes through the canonical PUT /api/v1/settings
 * scoped store; a subtle inline "Saved ✓" indicator confirms each write.
 * The composer stays the single source of the per-turn choice — this only
 * changes what "Default" inherits. The theme control mirrors the same
 * persistence path App.tsx's cycle button uses (api.updateSettings({theme}));
 * the running app's DOM side effect is owned by useTheme, which adopts the
 * server value on settings refetch (onSettingsChanged triggers that refetch).
 */
export function General({ onError, onSettingsChanged }: GeneralProps) {
  const [loaded, setLoaded] = useState(false);
  const [choice, setChoice] = useState<string>(""); // editable value ("")
  const [saving, setSaving] = useState(false);
  const loadSeq = useRef(0);
  // Remaining owner-wide settings (audit P1: exposed here instead of placebo
  // — each control drives the real PUT /settings field). Personal
  // instructions are edited ONLY in Instructions & memory — one authoritative
  // editor per setting (UI audit P1: duplicate General/Security editors).
  const [defaultDetail, setDefaultDetail] = useState("adaptive");
  // §behavioral: owner default profile; "default" = core doctrine only.
  const [behavioralProfile, setBehavioralProfile] = useState("default");
  const [sendOnEnter, setSendOnEnter] = useState(true);
  const [usageCap, setUsageCap] = useState("");
  // Server-side truth mirrors for cap-blur change detection (autosave made
  // the old per-section saved mirrors unnecessary; the cap keeps one to
  // avoid re-writing an unchanged value on every blur).
  const capSavedRef = useRef<string>("");
  const [theme, setTheme] = useState<"system" | "light" | "dark">("system");

  // P3 autosave: which field just persisted, so the UI can flash "Saved ✓"
  // next to it. Cleared on the next edit of that field.
  const [savedField, setSavedField] = useState<string | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashSaved = (field: string) => {
    setSavedField(field);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSavedField((f) => (f === field ? null : f)), 2000);
  };

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await api.getSettings();
      if (seq !== loadSeq.current) return; // stale load from a previous session/view
      const raw = res.settings?.["defaultEffort"];
      const value = typeof raw === "string" && EFFORT_OPTIONS.some((o) => o.value === raw) ? raw : "";
      setChoice(value);
      // The other owner-wide fields (real backend contract, audit P1).
      const detailRaw = res.settings?.["defaultDetail"];
      const detail = detailRaw === "brief" || detailRaw === "standard" || detailRaw === "comprehensive" ? detailRaw : "adaptive";
      setDefaultDetail(detail);
      // §behavioral: unknown ids fall back to "default" (never crash on a
      // registry the UI predates).
      const profileRaw = res.settings?.["behavioralProfile"];
      const profile = typeof profileRaw === "string" && PROFILE_OPTIONS.some((o) => o.value === profileRaw) ? profileRaw : "default";
      setBehavioralProfile(profile);
      setSendOnEnter(res.settings?.["sendOnEnter"] !== false);
      const capRaw = res.settings?.["usageCapTokensPerDay"];
      setUsageCap(typeof capRaw === "number" ? String(capRaw) : "");
      capSavedRef.current = typeof capRaw === "number" ? String(capRaw) : "";
      const themeRaw = res.settings?.["theme"];
      const t = themeRaw === "light" || themeRaw === "dark" ? themeRaw : "system";
      setTheme(t);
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

  /** Autosave one owner-wide field; refresh saved mirrors from the
   * response-less PUT by re-reading settings. Errors keep the prior active
   * value and surface through onError. */
  const saveField = async (field: string, patch: Record<string, unknown>) => {
    if (saving) return;
    setSaving(true);
    try {
      await api.updateSettings(patch);
      await load();
      onError(null);
      onSettingsChanged?.();
      flashSaved(field);
    } catch {
      onError("Saving the setting failed. Your previous value is still active — retry.");
    } finally {
      setSaving(false);
    }
  };

  const savingIndicator = (field: string) =>
    savedField === field ? (
      <span style={{ fontSize: 12, color: "var(--success, #2a7)", marginLeft: 8 }} role="status">
        Saved ✓
      </span>
    ) : null;

  return (
    <div>
      <h2 style={{ fontSize: 16, margin: "0 0 4px" }}>General</h2>
      <p style={{ margin: "0 0 12px", color: "var(--text-muted)", fontSize: 13 }}>
        Owner-wide defaults. Changes apply immediately; the composer can override reasoning, detail and profile per turn.
      </p>
      {!loaded ? (
        <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
      ) : (
        <>
          <h3 style={{ fontSize: 14, margin: "0 0 4px" }}>Appearance</h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 4 }}>
            <select
              aria-label="Theme"
              value={theme}
              onChange={(e) => {
                const next = e.target.value as "system" | "light" | "dark";
                setTheme(next);
                void saveField("theme", { theme: next });
              }}
              disabled={saving}
              style={{ minWidth: 160 }}
            >
              {THEME_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {savingIndicator("theme")}
          </div>

          <h3 style={{ fontSize: 14, margin: "20px 0 4px" }}>Default reasoning</h3>
          <p style={{ margin: "0 0 8px", color: "var(--text-muted)", fontSize: 13 }}>
            Applies when the composer is left on <strong>Default</strong>. A chat-specific or model-specific preference, or an
            explicit choice for one message, always wins.
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              aria-label="Default reasoning effort"
              value={choice}
              onChange={(e) => {
                const next = e.target.value;
                setChoice(next);
                void saveField("effort", { defaultEffort: next === "" ? null : next });
              }}
              disabled={saving}
              style={{ minWidth: 220 }}
            >
              {EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {savingIndicator("effort")}
          </div>

          <h3 style={{ fontSize: 14, margin: "20px 0 4px" }}>Response detail</h3>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>Default response length for plain sends (adaptive lets the model decide).</p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              aria-label="Default response detail"
              value={defaultDetail}
              onChange={(e) => {
                const next = e.target.value;
                setDefaultDetail(next);
                void saveField("detail", { defaultDetail: next });
              }}
              disabled={saving}
              style={{ minWidth: 160 }}
            >
              {DETAIL_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {savingIndicator("detail")}
          </div>

          <h3 style={{ fontSize: 14, margin: "20px 0 4px" }}>Behavioral profile</h3>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
            How models approach work — Noesis's methodology, independent of provider.
          </p>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              aria-label="Default behavioral profile"
              value={behavioralProfile}
              onChange={(e) => {
                const next = e.target.value;
                setBehavioralProfile(next);
                void saveField("profile", { behavioralProfile: next });
              }}
              disabled={saving}
              style={{ minWidth: 240 }}
            >
              {PROFILE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
            {savingIndicator("profile")}
          </div>

          <h3 style={{ fontSize: 14, margin: "20px 0 4px" }}>Composer</h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
              <input
                type="checkbox"
                checked={sendOnEnter}
                onChange={(e) => {
                  const next = e.target.checked;
                  setSendOnEnter(next);
                  void saveField("enter", { sendOnEnter: next });
                }}
              />
              Enter submits the message
            </label>
            {savingIndicator("enter")}
          </div>

          <h3 style={{ fontSize: 14, margin: "20px 0 4px" }}>Daily token cap</h3>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "var(--text-muted)" }}>
            Owner-wide daily input-token cap enforced from UTC midnight. Empty = no cap.
          </p>
          {/* Debounced autosave (600 ms) + explicit blur commit: malformed
              input reports inline here instead of the panel-wide error bar. */}
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-label="Daily token cap"
              placeholder="no cap"
              value={usageCap}
              onChange={(e) => setUsageCap(e.target.value)}
              onBlur={() => {
                if (usageCap === capSavedRef.current) return;
                const trimmed = usageCap.trim();
                if (trimmed === "") {
                  void saveField("cap", { usageCapTokensPerDay: null });
                  return;
                }
                if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
                  onError("Daily token cap must be a whole non-negative number, or empty for no cap.");
                  return;
                }
                void saveField("cap", { usageCapTokensPerDay: Number(trimmed) });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              style={{ width: 160 }}
            />
            {savingIndicator("cap")}
          </div>

          {/* Personal instructions: edited ONLY in Instructions & memory.
              API tokens/sessions: edited ONLY in Security & access. */}
        </>
      )}
    </div>
  );
}
