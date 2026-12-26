/**
 * Accessible menu (§4) for toggling navigation and the left work pane when
 * the header cannot fit them as buttons (compact header).
 */
import { useEffect, useRef } from "react";

export interface HeaderOverflowProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  sidePanel: null | "context" | "documents" | "decisions";
  onToggleSidePanel: (panel: "context" | "documents" | "decisions") => void;
  open: boolean;
  onClose: () => void;
}

export function HeaderOverflow({ sidebarOpen, onToggleSidebar, sidePanel, onToggleSidePanel, open, onClose }: HeaderOverflowProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocPointer = (e: PointerEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onDocPointer, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocPointer, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div ref={ref} className="layout-menu" role="menu" aria-label="More header actions">
      <button role="menuitem" onClick={() => { onToggleSidebar(); onClose(); }}>
        {sidebarOpen ? "Hide navigation" : "Show navigation"}
      </button>
      <button role="menuitem" onClick={() => { onToggleSidePanel("context"); onClose(); }}>
        {sidePanel === "context" ? "Close Context" : "Open Context"}
      </button>
      <button role="menuitem" onClick={() => { onToggleSidePanel("documents"); onClose(); }}>
        {sidePanel === "documents" ? "Close Docs" : "Open Docs"}
      </button>
      <button role="menuitem" onClick={() => { onToggleSidePanel("decisions"); onClose(); }}>
        {sidePanel === "decisions" ? "Close Decisions" : "Open Decisions"}
      </button>
    </div>
  );
}
