/** Global keyboard shortcut hook (G-5): command palette toggle (Ctrl/Cmd+K).
 * Extracted verbatim from App.tsx; identical listener lifecycle. */
import { useEffect } from "react";

export function useCommandPaletteHotkey(setOpen: (updater: (v: boolean) => boolean) => void): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setOpen]);
}
