/**
 * Device-local, versioned layout preferences (§4).
 *
 * Only validated layout values are ever persisted — never messages,
 * document text, filenames, credentials or selected server details.
 * Invalid or unavailable storage falls back to defaults without throwing.
 */

export interface LayoutPrefs {
  version: 1;
  /** Conversation reading width: 680 | 860 | 1080, or 0 for fill. */
  readingWidth: number;
  /** Reading text size in px (14–22). */
  textSize: number;
  /** Spacing density. */
  spacing: "comfortable" | "compact";
  /** Expanded navigation width (200–340). */
  navWidth: number;
  /** Whether the owner collapsed navigation to the rail. */
  navCollapsed: boolean;
  /** Preferred work-pane width (300–880). */
  paneWidth: number;
}

export const LAYOUT_DEFAULTS: LayoutPrefs = {
  version: 1,
  readingWidth: 860,
  textSize: 16,
  spacing: "comfortable",
  navWidth: 244,
  navCollapsed: false,
  paneWidth: 420,
};

export const LAYOUT_STORAGE_KEY = "noesis.layout.v1";

const clamp = (v: number, lo: number, hi: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;

/** Validate an untrusted stored value; every field falls back independently. */
export function validateLayoutPrefs(raw: unknown): LayoutPrefs {
  const d = LAYOUT_DEFAULTS;
  if (typeof raw !== "object" || raw === null) return { ...d };
  const r = raw as Record<string, unknown>;
  const spacing = r.spacing === "compact" ? "compact" : "comfortable";
  return {
    version: 1,
    readingWidth: r.readingWidth === 0 ? 0 : clamp(r.readingWidth as number, 680, 1080, d.readingWidth),
    textSize: clamp(r.textSize as number, 14, 22, d.textSize),
    spacing,
    navWidth: clamp(r.navWidth as number, 200, 340, d.navWidth),
    navCollapsed: typeof r.navCollapsed === "boolean" ? r.navCollapsed : d.navCollapsed,
    paneWidth: clamp(r.paneWidth as number, 300, 880, d.paneWidth),
  };
}

export function loadLayoutPrefs(storage: Storage | null): LayoutPrefs {
  if (!storage) return { ...LAYOUT_DEFAULTS };
  try {
    const raw = storage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return { ...LAYOUT_DEFAULTS };
    return validateLayoutPrefs(JSON.parse(raw));
  } catch {
    return { ...LAYOUT_DEFAULTS };
  }
}

export function saveLayoutPrefs(storage: Storage | null, prefs: LayoutPrefs): void {
  if (!storage) return;
  try {
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Storage unavailable (private mode, quota): prefs stay session-only.
  }
}
