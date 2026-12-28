import { useCallback, useEffect, useRef, useState } from "react";
import { Connections } from "./Connections.js";
import { General } from "./General.js";
import { Subagents } from "./Subagents.js";
import { Instructions } from "./Instructions.js";
import { MemoryManager } from "./MemoryManager.js";
import { PromptLibrary } from "./PromptLibrary.js";
import { MCP } from "./MCP.js";
import { Security } from "./Security.js";
import { Usage } from "./Usage.js";
import { ModelRouting } from "./ModelRouting.js";
import { Automations } from "./Automations.js";
import { Sources } from "./Sources.js";
import { SettingsNavigation } from "./SettingsNavigation.js";
import { SettingsOverview } from "./SettingsOverview.js";
import { sectionMeta, type SettingsSection } from "./types.js";

interface SettingsPanelProps {
  /** Navigate to a chat (e.g. "Open chat" from an automation occurrence). */
  onOpenChat?: (chatId: string, branchId?: string) => void;
  onClose: () => void;
  onModelsChanged?: () => void;
  onSettingsChanged?: () => void;
  /** P1 §3.1 + audit phase 1: open directly on this section. */
  initialTab?: SettingsSection;
  /** P1 §3.1: open the MCP connect dialog immediately (composer "Add MCP…"). */
  autoOpenMcpDialog?: boolean;
}

/**
 * Settings workspace (audit phase 1): full-viewport shell with grouped left
 * navigation, settings search, an overview landing screen and lazy
 * first-visit mounting. Previously visited sections stay mounted so
 * switching tabs or mutating an unrelated resource never resets unsaved
 * edits — the old `hidden`-all-tabs behavior is preserved per-section via
 * the visited set.
 */
const FOCUSABLE =
  "a[href], input:not([disabled]):not([type='hidden']), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex='-1'])";

function getVisibleFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest("[hidden]") && el.offsetParent !== null,
  );
}

export function SettingsPanel({
  onOpenChat, onClose, onModelsChanged, onSettingsChanged, initialTab, autoOpenMcpDialog }: SettingsPanelProps) {
  const [section, setSection] = useState<SettingsSection>(initialTab ?? "overview");
  const [visited, setVisited] = useState<Set<SettingsSection>>(() => new Set([initialTab ?? "overview"]));
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelRows, setModelRows] = useState<Array<Record<string, unknown>>>([]);
  // Bumped whenever any section saves, so the overview re-reads live state.
  const [settingsVersion, setSettingsVersion] = useState(0);
  const handleSettingsChanged = () => {
    setSettingsVersion((v) => v + 1);
    onSettingsChanged?.();
  };

  const handleError = useCallback((msg: string | null) => setError(msg), []);

  const select = useCallback((id: SettingsSection) => {
    setSection(id);
    setVisited((v) => new Set(v).add(id));
    setMobileNavOpen(false);
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  // Focus management (UI audit): the workspace is a modal dialog, so it must
  // (a) move focus into itself when opened — onto the first focusable
  // control, normally the search field — (b) keep Tab/Shift+Tab cycling
  // inside the workspace while open, and (c) restore focus to the element
  // that had it before Settings opened when the workspace closes.
  const workspaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const workspace = workspaceRef.current;
    if (workspace) {
      // Prefer the search field when it is actually visible (desktop layout);
      // fall back to the first visible focusable otherwise. The mobile nav
      // toggle is display:none on desktop, so a naive first-query would target
      // an unfocusable element and silently no-op.
      const search = workspace.querySelector<HTMLElement>(".settings-nav-search");
      const first =
        search && search.offsetParent !== null
          ? search
          : getVisibleFocusables(workspace)[0];
      first?.focus();
    }
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const workspace = workspaceRef.current;
      if (!workspace) return;
      const focusables = getVisibleFocusables(workspace);
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      // Focus outside the workspace (e.g. it never entered, or a programmatic
      // focus landed elsewhere): pull it back in instead of letting Tab
      // escape the modal.
      if (!workspace.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  const renderSection = (id: SettingsSection) => {
    switch (id) {
      case "overview":
        return <SettingsOverview onNavigate={select} settingsVersion={settingsVersion} />;
      case "general":
        return <General onError={handleError} onSettingsChanged={handleSettingsChanged} />;
      case "instructions":
        return (
          <>
            <Instructions onError={handleError} />
            <hr style={{ border: "none", borderTop: "1px solid var(--border, #ddd)", margin: "20px 0" }} />
            <MemoryManager onError={handleError} />
            <hr style={{ border: "none", borderTop: "1px solid var(--border, #ddd)", margin: "20px 0" }} />
            <PromptLibrary onError={handleError} />
          </>
        );
      case "connections":
        return (
          <>
            <Connections onModelsChanged={onModelsChanged} onError={handleError} onModelRowsLoaded={setModelRows} />
            <hr style={{ border: "none", borderTop: "1px solid var(--border, #ddd)", margin: "20px 0" }} />
            <ModelRouting onError={handleError} onSettingsChanged={handleSettingsChanged} />
          </>
        );
      case "subagents":
        return <Subagents modelRows={modelRows} onSettingsChanged={handleSettingsChanged} onError={handleError} />;
      case "mcp":
        return (
          <>
            <MCP onError={handleError} autoOpenDialog={autoOpenMcpDialog} />
            <hr style={{ border: "none", borderTop: "1px solid var(--border, #ddd)", margin: "20px 0" }} />
            <Sources onError={handleError} />
          </>
        );
      case "automations":
        return <Automations onError={handleError} onOpenChat={onOpenChat} />;
      case "usage":
        return <Usage />;
      case "security":
        return <Security onError={handleError} />;
    }
  };

  const meta = sectionMeta(section);

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.5)",
        zIndex: 200,
        display: "flex",
        alignItems: "stretch",
        justifyContent: "center",
        padding: 16,
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      ref={workspaceRef}
    >
      <div
        className="settings-workspace"
        style={{
          background: "var(--surface, #fff)",
          color: "inherit",
          borderRadius: 8,
          width: "100%",
          maxWidth: 980,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 8px 40px rgba(0,0,0,0.25)",
        }}
      >
        <header
          className="settings-header"
          style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px", borderBottom: "1px solid var(--border, #ddd)" }}
        >
          <button className="icon-btn settings-mobile-nav-toggle" aria-label="Sections" onClick={() => setMobileNavOpen((o) => !o)}>
            ☰
          </button>
          <h1 style={{ margin: 0, fontSize: 18 }}>Settings</h1>
          <span style={{ color: "var(--text-muted)", fontSize: 14 }}>· {meta.label}</span>
          <div style={{ flex: 1 }} />
          <button className="icon-btn" onClick={onClose} aria-label="Close settings">✕</button>
        </header>
        <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
          <div className={`settings-sidebar ${mobileNavOpen ? "open" : ""}`}>
            <SettingsNavigation active={section} onSelect={select} />
          </div>
          <main
            className="settings-content"
            style={{ flex: 1, overflowY: "auto", padding: "16px 20px", minWidth: 0 }}
            aria-label={meta.label}
          >
            {error && <div className="error-banner" role="alert">{error}</div>}
            {[...visited].map((id) => (
              <div key={id} hidden={id !== section}>
                {renderSection(id)}
              </div>
            ))}
          </main>
        </div>
      </div>
    </div>
  );
}
