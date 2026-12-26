import { useCallback, useEffect, useState } from "react";
import { Connections } from "./Connections.js";
import { General } from "./General.js";
import { Subagents } from "./Subagents.js";
import { Memory } from "./Memory.js";
import { MCP } from "./MCP.js";
import { Usage } from "./Usage.js";
import { ModelRouting } from "./ModelRouting.js";
import { Automations } from "./Automations.js";
import { Sources } from "./Sources.js";

interface SettingsPanelProps {
  /** Navigate to a chat (e.g. "Open chat" from an automation occurrence). */
  onOpenChat?: (chatId: string, branchId?: string) => void;
  onClose: () => void;
  onModelsChanged?: () => void;
  onSettingsChanged?: () => void;
  /** P1 §3.1: open directly on this tab (e.g. "mcp" from the composer). */
  initialTab?: Tab;
  /** P1 §3.1: open the MCP connect dialog immediately (composer "Add MCP…"). */
  autoOpenMcpDialog?: boolean;
}

type Tab = "general" | "connections" | "subagents" | "memory" | "mcp" | "sources" | "routing" | "automations" | "usage";

/**
 * Dialog shell composing the five independent settings tabs.
 * Each tab owns its own form state and resource loader; keeping tabs mounted
 * behind `hidden` guarantees switching tabs or mutating an unrelated resource
 * never resets unsaved edits in another tab.
 */
export function SettingsPanel({
  onOpenChat, onClose, onModelsChanged, onSettingsChanged, initialTab, autoOpenMcpDialog }: SettingsPanelProps) {
  const [tab, setTab] = useState<Tab>(initialTab ?? "connections");
  const [error, setError] = useState<string | null>(null);
  const [modelRows, setModelRows] = useState<Array<Record<string, unknown>>>([]);

  const handleError = useCallback((msg: string | null) => setError(msg), []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.5)",
        zIndex: 200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
    >
      <div className="centered-card" style={{ maxWidth: 640, width: "100%", maxHeight: "85vh", overflowY: "auto", margin: 0 }}>
        <div style={{ display: "flex", alignItems: "center", marginBottom: 16 }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>Settings</h1>
          <div style={{ flex: 1 }} />
          <button className="icon-btn" onClick={onClose} aria-label="Close settings">✕</button>
        </div>

        <div style={{ display: "flex", gap: 6, marginBottom: 16, flexWrap: "wrap" }}>
          {(["general", "connections", "subagents", "memory", "mcp", "sources", "routing", "automations", "usage"] as Tab[]).map((t) => (
            <button
              key={t}
              className={`btn ${tab === t ? "primary" : "ghost"}`}
              onClick={() => setTab(t)}
            >
              {t === "general"
                ? "General"
                : t === "connections"
                  ? "Connections"
                  : t === "subagents"
                    ? "Subagents"
                    : t === "memory"
                      ? "Memory & Presets"
                      : t === "mcp"
                        ? "MCP"
                        : t === "sources"
                          ? "Sources"
                          : t === "routing"
                          ? "Routing"
                          : t === "automations"
                            ? "Automations"
                            : "Usage"}
            </button>
          ))}
        </div>

        {error && <div className="error-banner" role="alert">{error}</div>}

        <div hidden={tab !== "general"}>
          <General onError={handleError} onSettingsChanged={onSettingsChanged} />
        </div>
        <div hidden={tab !== "connections"}>
          <Connections onModelsChanged={onModelsChanged} onError={handleError} onModelRowsLoaded={setModelRows} />
        </div>
        <div hidden={tab !== "subagents"}>
          <Subagents modelRows={modelRows} onSettingsChanged={onSettingsChanged} onError={handleError} />
        </div>
        <div hidden={tab !== "memory"}>
          <Memory onError={handleError} />
        </div>
        <div hidden={tab !== "mcp"}>
          <MCP onError={handleError} autoOpenDialog={autoOpenMcpDialog} />
        </div>
        <div hidden={tab !== "sources"}>
          <Sources onError={handleError} />
        </div>
        <div hidden={tab !== "routing"}>
          <ModelRouting onError={handleError} onSettingsChanged={onSettingsChanged} />
        </div>
        <div hidden={tab !== "automations"}>
          <Automations onError={handleError} onOpenChat={onOpenChat} />
        </div>
        <div hidden={tab !== "usage"}>
          <Usage />
        </div>
      </div>
    </div>
  );
}
