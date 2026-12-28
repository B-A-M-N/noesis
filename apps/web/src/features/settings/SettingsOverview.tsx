import { useEffect, useState } from "react";
import { api } from "../../api.js";
import { sectionMeta, type SettingsSection } from "./types.js";

interface SettingsOverviewProps {
  onNavigate: (id: SettingsSection) => void;
  /** Increments whenever General/Instructions save, forcing a re-read. */
  settingsVersion: number;
}

/**
 * Settings overview (audit phase 1): a few useful summaries with direct
 * navigation — never a dump of every control.
 *
 * Fetches live settings itself (mount + on every settingsVersion bump) so the
 * cards always reflect actual persisted state instead of a fresh useSession()
 * instance that never loaded anything (P0 fake-defaults fix).
 */
export function SettingsOverview({ onNavigate, settingsVersion }: SettingsOverviewProps) {
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    void (async () => {
      try {
        const res = await api.getSettings();
        if (cancelled) return;
        setSettings(res.settings ?? {});
        setLoaded(true);
      } catch {
        if (cancelled) return;
        // Keep the previous values on failure; mark loaded so we don't
        // render a permanent Loading state over stale-but-real data.
        setSettings((prev) => prev ?? {});
        setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [settingsVersion]);

  // Keys match the actual settings store (General.tsx + useSession load).
  const effort = settings?.["defaultEffort"];
  const detail = settings?.["defaultDetail"];
  const profile = settings?.["behavioralProfile"];
  const sendOnEnter = settings?.["sendOnEnter"];

  // P3: live provider / MCP / spend status (UI audit P3: the overview only
  // mirrored four General fields and said nothing about the rest of the
  // installation).
  const [live, setLive] = useState<{
    connectionsEnabled: number;
    connectionsTotal: number;
    mcpEnabled: number;
    mcpTotal: number;
    capValue: number | null;
    todayTokens: number;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [conns, mcps, usage] = await Promise.all([api.listConnections(), api.listMcpServers(), api.getUsage()]);
        if (cancelled) return;
        const connRows = conns.connections ?? [];
        const mcpRows = mcps.servers ?? [];
        const capRaw = settings?.["usageCapTokensPerDay"];
        setLive({
          connectionsEnabled: connRows.filter((c) => c["enabled"] === 1 || c["enabled"] === true).length,
          connectionsTotal: connRows.length,
          mcpEnabled: mcpRows.filter((s) => s["enabled"] === 1 || s["enabled"] === true).length,
          mcpTotal: mcpRows.length,
          capValue: typeof capRaw === "number" ? capRaw : null,
          todayTokens: usage.usage?.inputTokens ?? 0,
        });
      } catch {
        if (cancelled) return;
        setLive(null); // status cards are best-effort; never block the overview
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [settingsVersion, settings]);

  const items: Array<{ section: SettingsSection; label: string; value: string }> = [
    {
      section: "general",
      label: "Default reasoning",
      value: typeof effort === "string" && effort !== "" ? effort : "Auto (inherit)",
    },
    {
      section: "general",
      label: "Response detail",
      value: typeof detail === "string" && detail !== "" ? detail : "Adaptive",
    },
    {
      section: "general",
      label: "Behavioral profile",
      value: typeof profile === "string" && profile !== "" ? profile : "Inherit (core doctrine)",
    },
    {
      section: "general",
      label: "Enter submits message",
      value: sendOnEnter === true ? "On" : "Off",
    },
    // Live installation status (best-effort fetch above).
    {
      section: "connections",
      label: "Provider connections",
      value: live ? `${live.connectionsEnabled}/${live.connectionsTotal} enabled` : "—",
    },
    {
      section: "mcp",
      label: "MCP servers",
      value: live ? `${live.mcpEnabled}/${live.mcpTotal} enabled` : "—",
    },
    {
      section: "usage",
      label: "Tokens today (input)",
      value: live ? (live.capValue !== null ? `${live.todayTokens.toLocaleString()} / ${live.capValue.toLocaleString()} cap` : live.todayTokens.toLocaleString()) : "—",
    },
  ];
  return (
    <div>
      <h2 style={{ margin: "0 0 4px" }}>Overview</h2>
      <p style={{ marginTop: 0, color: "var(--text-muted)" }}>{sectionMeta("overview").description}</p>
      {!loaded ? (
        <p style={{ color: "var(--text-muted)" }}>Loading…</p>
      ) : (
        <>
          <div className="settings-overview-grid">
            {items.map((it) => (
              <button key={it.label} className="settings-overview-card" onClick={() => onNavigate(it.section)}>
                <div className="settings-overview-value">{it.value}</div>
                <div className="settings-overview-label">{it.label}</div>
              </button>
            ))}
          </div>
          <p style={{ color: "var(--text-muted)" }}>
            Persistent instructions, memories and reusable prompts live under{" "}
            <button className="link-btn" onClick={() => onNavigate("instructions")}>Instructions &amp; memory</button>.
          </p>
        </>
      )}
    </div>
  );
}
