import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";

const THEME_KEY = "noesis-theme";

export type ThemePreference = "system" | "light" | "dark";

/**
 * Owns the theme preference and its DOM side effect. Extracted from App.tsx
 * so the shell composition owns no theme storage details.
 *
 * Server hydration: when `serverTheme` arrives (owner settings loaded), the
 * local state adopts it WITHOUT writing back — hydration must never clobber
 * the server value with a stale localStorage read. Persistence happens only
 * inside cycleTheme, i.e. on an explicit user click.
 */
export function useTheme(serverTheme?: ThemePreference | null, onThemePersisted?: () => void) {
  const [theme, setTheme] = useState<ThemePreference>(
    () => (localStorage.getItem(THEME_KEY) as ThemePreference) || "system",
  );

  // Adopt the server value once it arrives (and again if it changes while
  // mounted). Hydration, not a user action — no PUT.
  // GUARD: skip re-adopting a value we are about to overwrite — the race:
  // click → PUT(dark) fires; the owner settings loaded BEFORE the click
  // still say "system" and arrive as serverTheme afterwards, snapping the
  // UI back. onThemePersisted lets the session re-fetch so ownerTheme
  // converges to the clicked value instead.
  // Stale-read guard by TIMESTAMP, not arrival count: `ownerTheme` state
  // can arrive (bootstrap, settings-panel change) long after an explicit
  // click while still carrying the PRE-click value — adopting it snaps the
  // UI back. A click stamps lastLocalWriteMs; a hydration only applies if
  // the server value is provably NEWER (ownerTheme changed to something
  // different from the pre-click value we already know is stale) or the
  // user hasn't clicked since mount. The post-PUT re-fetch converges the
  // server value, after which a later hydration matching the clicked value
  // is a no-op setTheme.
  const lastLocalWriteMsRef = useRef(0);
  const lastAdoptedRef = useRef<ThemePreference | null>(null);
  // Mirror of `theme` for the imperative cycle handler — the updater
  // function must stay pure (React StrictMode double-invokes updaters,
  // which previously fired duplicate PUT /settings requests).
  const themeRef = useRef<ThemePreference>("system");
  themeRef.current = theme;
  useEffect(() => {
    if (serverTheme == null) return;
    if (serverTheme === lastAdoptedRef.current) return; // no change
    lastAdoptedRef.current = serverTheme;
    // A value that differs from what the user most recently chose locally
    // AND arrived after that choice is treated as stale pre-click data
    // UNLESS a full settings round-trip happened after it (loadOwnerSettings
    // refetch fires onThemePersisted → ownerTheme changes AGAIN, which
    // passes this check because the value now matches the click).
    if (lastLocalWriteMsRef.current > 0) return;
    setTheme(serverTheme);
  }, [serverTheme]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  const cycleTheme = useCallback(() => {
    // Pure read from the mirror ref — no side effects inside the state
    // updater (StrictMode invokes updaters twice in dev).
    const prev = themeRef.current;
    const next: ThemePreference = prev === "system" ? "dark" : prev === "dark" ? "light" : "system";
    // THE guard write: stamps the click so any later ownerTheme arrival
    // carrying the PRE-click value is refused by the hydration effect.
    // This ref was previously declared but never assigned — the guard was
    // dead and stale settings loads snapped the DOM back over the click
    // (the mobile theme-cycle flake).
    const writeStartedAt = Date.now();
    lastLocalWriteMsRef.current = writeStartedAt;
    lastAdoptedRef.current = next;
    setTheme(next);
    // Explicit user action — persist, then re-fetch owner settings so the
    // server-side value converges to the click. The latch resets once the
    // round-trip completes: a PERMANENT latch (the previous behavior)
    // ignored later theme edits made in Settings → General until reload.
    void api
      .updateSettings({ theme: next })
      .then(() => {
        onThemePersisted?.();
        // Only clear if no newer click landed while this PUT was in flight.
        if (lastLocalWriteMsRef.current <= writeStartedAt) lastLocalWriteMsRef.current = 0;
      })
      .catch(() => { /* offline or pre-auth */ });
  }, [onThemePersisted]);

  return { theme, cycleTheme };
}
