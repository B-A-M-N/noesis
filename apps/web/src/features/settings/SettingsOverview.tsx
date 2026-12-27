import { useSession } from "../../hooks/useSession.js";
import { sectionMeta, type SettingsSection } from "./types.js";

interface SettingsOverviewProps {
  onNavigate: (id: SettingsSection) => void;
}

/**
 * Settings overview (audit phase 1): a few useful summaries with direct
 * navigation — never a dump of every control. Reads the session hook's
 * owner-settings state; it is the same source General.tsx edits.
 */
export function SettingsOverview({ onNavigate }: SettingsOverviewProps) {
  const session = useSession();
  const items: Array<{ section: SettingsSection; label: string; value: string }> = [
    { section: "general", label: "Default reasoning", value: session.ownerDefaultEffort === "" ? "Auto (inherit)" : session.ownerDefaultEffort },
    { section: "general", label: "Response detail", value: session.ownerDefaultDetail === "" ? "Adaptive" : session.ownerDefaultDetail },
    { section: "general", label: "Behavioral profile", value: session.ownerDefaultProfile === "" ? "Inherit (core doctrine)" : session.ownerDefaultProfile },
    { section: "general", label: "Enter submits message", value: session.ownerSendOnEnter ? "On" : "Off" },
  ];
  return (
    <div>
      <h2 style={{ margin: "0 0 4px" }}>Overview</h2>
      <p style={{ marginTop: 0, color: "var(--muted, #888)" }}>{sectionMeta("overview").description}</p>
      <div className="settings-overview-grid">
        {items.map((it) => (
          <button key={it.label} className="settings-overview-card" onClick={() => onNavigate(it.section)}>
            <div className="settings-overview-value">{it.value}</div>
            <div className="settings-overview-label">{it.label}</div>
          </button>
        ))}
      </div>
      <p style={{ color: "var(--muted, #888)" }}>
        Persistent instructions, memories and reusable prompts live under{" "}
        <button className="link-btn" onClick={() => onNavigate("instructions")}>Instructions &amp; memory</button> and{" "}
        <button className="link-btn" onClick={() => onNavigate("prompts")}>Prompt library</button>.
      </p>
    </div>
  );
}
