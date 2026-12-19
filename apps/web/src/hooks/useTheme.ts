import { useCallback, useEffect, useState } from "react";

const THEME_KEY = "noesis-theme";

export type ThemePreference = "system" | "light" | "dark";

/**
 * Owns the theme preference and its DOM side effect. Extracted from App.tsx
 * so the shell composition owns no theme storage details.
 */
export function useTheme() {
  const [theme, setTheme] = useState<ThemePreference>(
    () => (localStorage.getItem(THEME_KEY) as ThemePreference) || "system",
  );

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  const cycleTheme = useCallback(() => {
    setTheme((t) => (t === "system" ? "dark" : t === "dark" ? "light" : "system"));
  }, []);

  return { theme, cycleTheme };
}
