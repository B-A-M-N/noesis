/**
 * One reusable accessible separator (§4) for the navigation width and the
 * left work-pane width.
 *
 * Pointer capture (mouse/pen/touch) coalesced into at most one pending
 * requestAnimationFrame; each frame writes ONLY a CSS custom property.
 * React preference state commits once at release. Keyboard: arrows 10px,
 * Shift+arrows 40px, Home/End to safe limits, Escape cancels to the
 * gesture-start value, double-click resets.
 */
import { useEffect, useRef } from "react";

export interface DividerProps {
  label: string;
  /** aria-valuenow (current effective px). */
  value: number;
  min: number;
  max: number;
  /** Commit the clamped px during drag (writes the CSS var, no React state). */
  onResize: (px: number) => void;
  /** Final commit at release. */
  onCommit: (px: number) => void;
  /** Cancel back to the gesture-start px. */
  onCancel: (startPx: number) => void;
  /** Double-click reset to the default px. */
  onReset: () => void;
  /** Grid/flex position of the visual rule: "left" puts the rule at the divider's right edge. */
  ruleSide?: "left" | "right";
}

export function WorkspaceDivider({
  label,
  value,
  min,
  max,
  onResize,
  onCommit,
  onCancel,
  onReset,
  ruleSide = "left",
}: DividerProps) {
  const clamped = Math.min(max, Math.max(min, value));
  const drag = useRef<{ pointerId: number; startX: number; startPx: number; frame: number; pending: number; cancelled: boolean } | null>(
    null,
  );
  const cb = useRef({ onResize, onCommit, onCancel });
  cb.current = { onResize, onCommit, onCancel };

  // P1 §4 (Escape during drag): a capture-phase window listener — focus
  // may sit anywhere (or nowhere) mid-gesture. Escape cancels the drag:
  // state clears BEFORE the capture release, the pending frame is dropped,
  // and the start value is restored with zero persistence writes.
  useEffect(() => {
    const cancelIfDragging = (e: KeyboardEvent) => {
      const d = drag.current;
      if (!d || d.cancelled) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      d.cancelled = true;
      if (d.frame) cancelAnimationFrame(d.frame);
      drag.current = null;
      document.documentElement.classList.remove("ws-resizing");
      document.body.style.userSelect = "";
      cb.current.onCancel(d.startPx);
    };
    window.addEventListener("keydown", cancelIfDragging, { capture: true });
    return () => window.removeEventListener("keydown", cancelIfDragging, { capture: true });
  }, []);

  useEffect(() => {
    return () => {
      // Unmount during a drag: treat as cancellation — restore the start
      // value, never commit a width the user did not release.
      const d = drag.current;
      if (d) {
        if (d.frame) cancelAnimationFrame(d.frame);
        document.documentElement.classList.remove("ws-resizing");
        document.body.style.userSelect = "";
        if (!d.cancelled) cb.current.onCancel(d.startPx);
      }
      drag.current = null;
    };
  }, []);

  const flush = () => {
    const d = drag.current;
    if (!d) return;
    d.frame = 0;
    cb.current.onResize(d.pending);
  };

  const schedule = (px: number) => {
    const d = drag.current;
    if (!d) return;
    d.pending = Math.min(max, Math.max(min, px));
    if (!d.frame) d.frame = requestAnimationFrame(flush);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={clamped}
      tabIndex={0}
      className="ws-divider"
      data-rule-side={ruleSide}
      title={`${label} · Drag to resize · Double-click to reset · Arrow keys move 10px (Shift 40px)`}
      onPointerDown={(e) => {
        if (e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointerId: e.pointerId, startX: e.clientX, startPx: clamped, frame: 0, pending: clamped, cancelled: false };
        document.documentElement.classList.add("ws-resizing");
        document.body.style.userSelect = "none";
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        schedule(Math.round(d.startPx + (e.clientX - d.startX)));
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        if (d.frame) cancelAnimationFrame(d.frame);
        drag.current = null;
        document.documentElement.classList.remove("ws-resizing");
        document.body.style.userSelect = "";
        // Escape already cancelled and restored the start value: a late
        // pointer-up after cancellation must NOT commit.
        if (!d.cancelled) cb.current.onCommit(d.pending);
      }}
      onLostPointerCapture={(e) => {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        if (d.frame) cancelAnimationFrame(d.frame);
        drag.current = null;
        document.documentElement.classList.remove("ws-resizing");
        document.body.style.userSelect = "";
        // Escape already cancelled and restored the start value: a capture
        // loss following cancellation must NOT commit.
        if (!d.cancelled) cb.current.onCommit(d.pending);
      }}
      onPointerCancel={(e) => {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        if (d.frame) cancelAnimationFrame(d.frame);
        drag.current = null;
        document.documentElement.classList.remove("ws-resizing");
        document.body.style.userSelect = "";
        cb.current.onCancel(d.startPx);
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 40 : 10;
        const cur = clamped;
        let next: number | null = null;
        switch (e.key) {
          case "ArrowLeft":
            next = cur - step;
            break;
          case "ArrowRight":
            next = cur + step;
            break;
          case "Home":
            next = min;
            break;
          case "End":
            next = max;
            break;
          case "Escape":
            return; // no active pointer drag; nothing to cancel
          default:
            return;
        }
        e.preventDefault();
        cb.current.onResize(Math.min(max, Math.max(min, next)));
        cb.current.onCommit(Math.min(max, Math.max(min, next)));
      }}
      onDoubleClick={onReset}
    />
  );
}
