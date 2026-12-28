import { useEffect, useState } from "react";
import { api } from "../../api.js";

// One inherit option ("Default") plus explicit levels. A separate composer
// "Auto" would have no independent semantics: the server treats omitted and
// "auto" identically (inherit the saved preference chain), so it was removed.
// The Settings surface keeps "Auto" (Reset to Auto = clear the saved default).
const EFFORT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "max", label: "Maximum" },
];
/** Explicit levels only — the slider's scale. "Default" is off the bar. */
const EXPLICIT_EFFORT_OPTIONS = EFFORT_OPTIONS.slice(1);

const DETAIL_OPTIONS = [
  // value "" = untouched: inherits the saved default (§6). Picking Adaptive
  // below is an explicit per-turn choice.
  { value: "", label: "Default" },
  { value: "adaptive", label: "Adaptive" },
  { value: "brief", label: "Brief" },
  { value: "standard", label: "Standard" },
  { value: "comprehensive", label: "Comprehensive" },
];

const SCOPE_OPTIONS = [
  { value: "chat", label: "Chat" },
  { value: "workflow", label: "Workflow" },
  { value: "investigate", label: "Investigate" },
  { value: "review", label: "Review" },
  { value: "write", label: "Write" },
];

/** B1: Write deliverable presets — the same enum the API contract accepts
 * (`packages/contracts` WriteFormat). "Generic" = omit the field entirely. */
const WRITE_FORMAT_OPTIONS = [
  { value: null, label: "Generic" },
  { value: "design", label: "Design" },
  { value: "decision_record", label: "Decision record" },
  { value: "implementation_brief", label: "Implementation brief" },
  { value: "exact_edits", label: "Exact edits" },
  { value: "custom", label: "Custom" },
];

/** §behavioral: value "" = INHERIT the owner default (§6 semantics, same as
 * detail); value "default" = explicitly pick the core-doctrine-only profile
 * for this turn (review P1: the two are distinct — an explicit "default" is
 * recorded as a real selection, not an inheritance). The profile adjusts HOW
 * the model works; any provider executes any profile. Names describe
 * engineering emphasis, not model brands. */
const PROFILE_OPTIONS = [
  { value: "", label: "Inherit owner default" },
  { value: "default", label: "Core doctrine only" },
  { value: "engineering_standard", label: "Engineering Standard" },
  { value: "evidence_first", label: "Evidence First" },
  { value: "adversarial_review", label: "Adversarial Review" },
  { value: "implementation_delivery", label: "Implementation Delivery" },
];

export interface ComposerControlsProps {
  effort: string;
  onEffortChange: (v: string) => void;
  /** Owner-wide Default reasoning (canonical preference); shown on the "Default" trigger. */
  ownerDefaultEffort?: string | null;
  /** Saved default detail shown in the inheritance hint (§6). */
  ownerDefaultDetail?: string | null;
  /** null/"" = inherits the saved default (§6). */
  detail: string | null;
  onDetailChange: (v: string) => void;
  workScope: string;
  onWorkScopeChange: (v: string) => void;
  /** B1: Write-only deliverable preset; shown only for workScope=write. */
  writeFormat?: string | null;
  onWriteFormatChange?: (v: string | null) => void;
  /** §behavioral: null/"" = inherit the owner default. */
  behavioralProfile: string | null;
  onBehavioralProfileChange: (v: string) => void;
  /** Owner default profile for the inheritance hint. */
  ownerDefaultProfile?: string | null;
  subagentsAvailable: boolean;
  subagents: boolean;
  onToggleSubagents: () => void;
  onCaptureCaret: () => void;
  onInsertPreset: (content: string) => void;
  closePopoversSeq: number;
  trailing: React.ReactNode;
}

/**
 * Renders the composer's floating popovers as direct children of `.composer`
 * (outside the horizontally scrolling `.composer-controls` strip so they are
 * never clipped at 360px) along with the control triggers and trailing actions.
 */
export function ComposerControls({
  effort,
  onEffortChange,
  ownerDefaultEffort,
  ownerDefaultDetail,
  detail,
  onDetailChange,
  workScope,
  onWorkScopeChange,
  writeFormat,
  onWriteFormatChange,
  behavioralProfile,
  onBehavioralProfileChange,
  ownerDefaultProfile,
  subagentsAvailable,
  subagents,
  onToggleSubagents,
  onCaptureCaret,
  onInsertPreset,
  closePopoversSeq,
  trailing,
}: ComposerControlsProps) {
  const [showReasoning, setShowReasoning] = useState(false);
  const [showScope, setShowScope] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [showWriteFormat, setShowWriteFormat] = useState(false);
  const [presets, setPresets] = useState<Array<{ id: string; name: string; content: string }>>([]);

  useEffect(() => {
    if (closePopoversSeq > 0) {
      setShowReasoning(false);
      setShowScope(false);
      setShowPresets(false);
      setShowProfile(false);
    }
  }, [closePopoversSeq]);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".reasoning-popover") && !target.closest(".reasoning-trigger")) setShowReasoning(false);
      if (!target.closest(".scope-popover") && !target.closest(".scope-trigger")) setShowScope(false);
      if (!target.closest(".presets-popover") && !target.closest(".presets-trigger")) setShowPresets(false);
      if (!target.closest(".profile-popover") && !target.closest(".profile-trigger")) setShowProfile(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  return (
    <>
      {showReasoning && (
        <div className="popover reasoning-popover" role="dialog" aria-label="Reasoning settings">
          <div className="popover-row">
            <span className="popover-label">Effort</span>
            <select value={effort} onChange={(e) => onEffortChange(e.target.value)} aria-label="Reasoning effort">
              {EFFORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
          {/* Draggable effort bar (§6): a 5-stop range over the discrete
              ladder — drag OR arrow keys; "Default" sits off the bar because
              it is the inherit-preference state, not a level. Keep the select
              alongside for accessibility parity. */}
          {effort !== "default" && (
            <div className="popover-row" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="range"
                min={0}
                max={EXPLICIT_EFFORT_OPTIONS.length - 1}
                step={1}
                value={Math.max(0, EXPLICIT_EFFORT_OPTIONS.findIndex((o) => o.value === effort))}
                onChange={(e) => onEffortChange(EXPLICIT_EFFORT_OPTIONS[Number(e.target.value)]?.value ?? "medium")}
                aria-label="Reasoning effort level"
                aria-valuetext={EXPLICIT_EFFORT_OPTIONS[Math.max(0, EXPLICIT_EFFORT_OPTIONS.findIndex((o) => o.value === effort))]?.label}
                style={{ flex: 1, accentColor: "var(--accent, #c0392b)" }}
              />
              <span style={{ fontSize: 12, minWidth: 68, textAlign: "right" }}>
                {EXPLICIT_EFFORT_OPTIONS.find((o) => o.value === effort)?.label ?? "Low"}
              </span>
            </div>
          )}
          <div className="popover-row">
            <span className="popover-label">Response detail</span>
            <select value={detail ?? ""} onChange={(e) => onDetailChange(e.target.value)} aria-label="Response detail">
              {DETAIL_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
          {effort === "default" && (
            <p style={{ fontSize: 12, margin: "8px 0 0" }}>
              Inherits the Default reasoning from Settings{ownerDefaultEffort ? ` (owner default: ${ownerDefaultEffort} — a chat or model preference may override it)` : " (no owner default saved; the provider's own behavior applies unless a chat or model preference is set)"}.
              A choice made here for one message still wins.
            </p>
          )}
          {(detail ?? "") === "" && (
            <p style={{ fontSize: 12, margin: "8px 0 0" }}>
              Response detail inherits the saved owner default{ownerDefaultDetail ? ` (${ownerDefaultDetail})` : " (Adaptive when nothing is saved)"} until you pick one here.
            </p>
          )}
          <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "8px 0 0" }}>
            Higher effort explores more but may cost more. Work scope is independent.
          </p>
        </div>
      )}

      {showScope && (
        <div className="popover scope-popover" role="dialog" aria-label="Work scope">
          {SCOPE_OPTIONS.map((o) => (
            <button
              key={o.value}
              className="btn ghost"
              style={{ width: "100%", justifyContent: "flex-start" }}
              onClick={() => {
                onWorkScopeChange(o.value);
                setShowScope(false);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}

      {showWriteFormat && (
        <div className="popover scope-popover" role="dialog" aria-label="Write format">
          {WRITE_FORMAT_OPTIONS.map((o) => (
            <button
              key={o.value ?? "generic"}
              className="btn ghost"
              style={{ width: "100%", justifyContent: "flex-start" }}
              onClick={() => {
                onWriteFormatChange?.(o.value);
                setShowWriteFormat(false);
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}

      {showPresets && (
        <div className="popover presets-popover" role="dialog" aria-label="Insert prompt preset" style={{ minWidth: 220 }}>
          {presets.length === 0 ? (
            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 4 }}>
              No prompt presets saved yet. Add one in Settings → Memory.
            </p>
          ) : (
            presets.map((p) => (
              <button
                key={p.id}
                className="btn ghost"
                style={{ width: "100%", justifyContent: "flex-start" }}
                onClick={() => {
                  onInsertPreset(p.content);
                  setShowPresets(false);
                }}
              >
                {p.name}
              </button>
            ))
          )}
        </div>
      )}

      {showProfile && (
        <div className="popover profile-popover" role="dialog" aria-label="Behavioral profile">
          <div className="popover-row">
            <span className="popover-label">Profile</span>
            <select value={behavioralProfile ?? ""} onChange={(e) => onBehavioralProfileChange(e.target.value)} aria-label="Behavioral profile">
              {PROFILE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
          {(behavioralProfile ?? "") === "" && (
            <p style={{ fontSize: 12, margin: "8px 0 0" }}>
              {/* Review P1: the inherited default is whatever the owner saved —
              which may itself be the doctrine-only "default" profile, but is
              not assumed to be. The label shows the actual profile. */}
              Inherits the owner default{ownerDefaultProfile ? ` (${PROFILE_OPTIONS.find((o) => o.value === ownerDefaultProfile)?.label ?? ownerDefaultProfile})` : " (no owner default saved — the server resolves its effective default)"} until you pick one here.
            </p>
          )}
          <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "8px 0 0" }}>
            Adjusts how the model works — any model can run any profile. Work scope stays independent.
          </p>
        </div>
      )}

      <div className="composer-controls">
        <div className="composer-options">
          <button
            className="selector reasoning-trigger"
            onClick={() => {
              setShowReasoning((v) => !v);
              setShowScope(false);
              setShowPresets(false);
            }}
            aria-label={`Reasoning: ${effort}`}
            aria-expanded={showReasoning}
          >
            <span className="composer-label-full">Reasoning · </span>
            {effort === "default" ? (
              <>
                <span>Default</span>
                <span className="composer-label-wide-suffix"> · {ownerDefaultEffort ?? "Auto"}</span>
              </>
            ) : (
              EFFORT_OPTIONS.find((o) => o.value === effort)?.label ?? effort
            )}
          </button>

          <button
            className="selector scope-trigger"
            onClick={() => {
              setShowScope((v) => !v);
              setShowReasoning(false);
              setShowPresets(false);
            }}
            aria-label={`Work scope: ${workScope}`}
            aria-expanded={showScope}
          >
            {SCOPE_OPTIONS.find((o) => o.value === workScope)?.label ?? workScope}
          </button>

          {/* B1: Write preset — only meaningful in write scope. Mirrors the
              scope trigger's popover pattern; null = generic (no format). */}
          {workScope === "write" && onWriteFormatChange && (
            <button
              className="selector write-format-trigger"
              onClick={() => {
                setShowWriteFormat((v) => !v);
                setShowReasoning(false);
                setShowPresets(false);
                setShowProfile(false);
              }}
              aria-label={`Write format: ${writeFormat ?? "generic"}`}
              aria-expanded={showWriteFormat}
              title="Deliverable preset: shapes the section structure of the written document"
            >
              {WRITE_FORMAT_OPTIONS.find((o) => o.value === writeFormat)?.label ?? "Generic"}
            </button>
          )}

          <button
            className="selector profile-trigger"
            onClick={() => {
              setShowProfile((v) => !v);
              setShowReasoning(false);
              setShowScope(false);
              setShowPresets(false);
            }}
            aria-label={`Behavioral profile: ${behavioralProfile || "default"}`}
            aria-expanded={showProfile}
            title="How the model should work: methodology profile, independent of provider"
          >
            <span className="composer-label-full">Profile · </span>
            {(behavioralProfile ?? "") === ""
              ? "Default"
              : PROFILE_OPTIONS.find((o) => o.value === behavioralProfile)?.label ?? behavioralProfile}
          </button>

          {subagentsAvailable && (
            <button
              className={"selector" + (subagents ? " subagents-on" : "")}
              onClick={onToggleSubagents}
              aria-pressed={subagents}
              aria-label={`Subagents: ${subagents ? "on" : "off"}`}
              title="Allow this turn to spawn independent subagent investigations"
            >
              <span className="composer-label-full">Subagents · </span>
              {subagents ? "On" : "Off"}
            </button>
          )}

          <button
            className="selector presets-trigger"
            onMouseDown={onCaptureCaret}
            onClick={() => {
              const next = !showPresets;
              setShowPresets(next);
              setShowReasoning(false);
              setShowScope(false);
              if (next) {
                void api
                  .listPromptPresets()
                  .then((r) =>
                    setPresets(
                      (r.presets ?? []).map((p) => ({
                        id: String(p["id"]),
                        name: String(p["name"]),
                        content: String(p["content"]),
                      })),
                    ),
                  )
                  .catch(() => {});
              }
            }}
            aria-label="Prompt presets"
            aria-expanded={showPresets}
            title="Insert a saved prompt preset without sending"
          >
            Presets
          </button>

          <div className="composer-spacer" />
        </div>
        {trailing}
      </div>
    </>
  );
}
