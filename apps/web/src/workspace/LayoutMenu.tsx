/**
 * Layout menu (§4): conversation width segments, reading text size,
 * spacing, navigation width, work-pane width and Reset. Compact-friendly.
 */
import { useEffect, useRef } from "react";
import type { LayoutPrefs } from "./layoutPrefs.js";

interface LayoutMenuProps {
  prefs: LayoutPrefs;
  /** Live effective pane maximum (safe width) so the slider matches reality. */
  paneMax: number;
  open: boolean;
  onClose: () => void;
  update: (patch: Partial<Omit<LayoutPrefs, "version">>) => void;
  reset: () => void;
}

const WIDTHS: Array<{ value: number; label: string }> = [
  { value: 680, label: "Narrow" },
  { value: 860, label: "Default" },
  { value: 1080, label: "Wide" },
  { value: 0, label: "Fill" },
];

export function LayoutMenu({ prefs, paneMax, open, onClose, update, reset }: LayoutMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || toggleRef.current?.contains(t)) return;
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
  const paneWidthClamped = Math.min(prefs.paneWidth, Math.max(300, paneMax));

  return (
    <div ref={ref} className="layout-menu" role="dialog" aria-label="Layout settings">
      <div className="layout-menu-row">
        <strong>Layout</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close layout settings">
          ✕
        </button>
      </div>

      <span className="popover-label">Conversation width</span>
      <div className="layout-width-segments" role="group" aria-label="Conversation width">
        {WIDTHS.map((w) => (
          <button
            key={w.value}
            className={prefs.readingWidth === w.value ? "active" : ""}
            aria-pressed={prefs.readingWidth === w.value}
            onClick={() => update({ readingWidth: w.value })}
          >
            {w.label}
          </button>
        ))}
      </div>

      <label htmlFor="layout-text-size">Reading text ({prefs.textSize}px)</label>
      <input
        id="layout-text-size"
        type="range"
        min={14}
        max={22}
        step={1}
        value={prefs.textSize}
        onChange={(e) => update({ textSize: Number(e.target.value) })}
      />

      <span className="popover-label">Spacing</span>
      <div className="layout-width-segments" role="group" aria-label="Spacing">
        <button
          className={prefs.spacing === "comfortable" ? "active" : ""}
          aria-pressed={prefs.spacing === "comfortable"}
          onClick={() => update({ spacing: "comfortable" })}
        >
          Comfortable
        </button>
        <button
          className={prefs.spacing === "compact" ? "active" : ""}
          aria-pressed={prefs.spacing === "compact"}
          onClick={() => update({ spacing: "compact" })}
        >
          Compact
        </button>
      </div>

      <label htmlFor="layout-nav-width">Navigation ({prefs.navWidth}px)</label>
      <input
        id="layout-nav-width"
        type="range"
        min={200}
        max={340}
        step={2}
        value={prefs.navWidth}
        onChange={(e) => update({ navWidth: Number(e.target.value) })}
      />

      <label htmlFor="layout-pane-width">Document / context pane ({paneWidthClamped}px)</label>
      <input
        id="layout-pane-width"
        type="range"
        min={300}
        max={Math.max(300, Math.round(paneMax))}
        step={10}
        value={paneWidthClamped}
        onChange={(e) => update({ paneWidth: Number(e.target.value) })}
      />

      <hr />
      <button className="btn ghost" style={{ width: "100%" }} onClick={reset}>
        ⟲ Reset layout
      </button>
      <p className="layout-menu-note">
        Reset changes layout only — chats and other settings are untouched.
      </p>
    </div>
  );
}
