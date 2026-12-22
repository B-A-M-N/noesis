/**
 * Desktop layout preferences + transient states for the workspace shell
 * (§2, §4, §5). One source of truth for effective widths lives in App.tsx;
 * this hook owns React state transitions only.
 */
import { useCallback, useState } from "react";
import { LAYOUT_DEFAULTS, loadLayoutPrefs, saveLayoutPrefs, validateLayoutPrefs, type LayoutPrefs } from "./layoutPrefs.js";

function safeStorage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function useLayoutPrefs(): {
  prefs: LayoutPrefs;
  update: (patch: Partial<Omit<LayoutPrefs, "version">>) => void;
  reset: () => void;
} {
  const [prefs, setPrefs] = useState<LayoutPrefs>(() => {
    try {
      return loadLayoutPrefs(safeStorage());
    } catch {
      return { ...LAYOUT_DEFAULTS };
    }
  });
  const storage = safeStorage();

  const update = useCallback(
    (patch: Partial<Omit<LayoutPrefs, "version">>) => {
      setPrefs((prev) => {
        const next = validateLayoutPrefs({ ...prev, ...patch });
        saveLayoutPrefs(storage, next);
        return next;
      });
    },
    [storage],
  );

  const reset = useCallback(() => {
    const next = { ...LAYOUT_DEFAULTS };
    saveLayoutPrefs(storage, next);
    setPrefs(next);
  }, [storage]);

  return { prefs, update, reset };
}
