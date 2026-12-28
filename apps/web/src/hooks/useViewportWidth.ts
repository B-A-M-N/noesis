/** Workspace layout hook (G-5): viewport-width tracking for pane sizing.
 * Extracted verbatim from App.tsx; identical listener lifecycle. */
import { useEffect, useState } from "react";

export function useViewportWidth(): number {
  const [availableWidth, setAvailableWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  useEffect(() => {
    const onResize = () => setAvailableWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return availableWidth;
}
