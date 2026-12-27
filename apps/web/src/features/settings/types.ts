/**
 * Settings workspace section model (audit: Settings UX redesign, phase 1).
 *
 * One shared union + navigation metadata; App state and the shell both
 * import from here so the section list can never drift between surfaces.
 * Groups follow the audit's three-category hierarchy; descriptions double
 * as search text.
 */

/** Runtime tabs that already exist behind the old 640px dialog. "memory"
 * is deliberately absent from the ACTIVE union: the old Memory tab was
 * replaced by the dedicated "instructions" and "prompts" sections. It
 * remains a valid INPUT to sectionFromLegacyTab for old callers/URL state. */
export type LegacyTab = "general" | "connections" | "subagents" | "mcp" | "sources" | "routing" | "automations" | "usage";

/** Legacy-only tab ids accepted at the conversion boundary. */
export type LegacyTabInput = LegacyTab | "memory" | SettingsSection;

/** Full settings workspace sections: overview + legacy tabs + new sections. */
export type SettingsSection =
  | "overview"
  | LegacyTab
  | "instructions"
  | "prompts"
  | "security";

export interface SettingsSectionMeta {
  id: SettingsSection;
  label: string;
  group: "Personalization" | "Workspace" | "Account";
  description: string;
  /** Extra search keywords beyond label/description. */
  keywords?: string[];
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: "overview",
    label: "Overview",
    group: "Personalization",
    description: "Summary of active configuration: model, project, instructions and limits.",
    keywords: ["summary", "start", "home"],
  },
  {
    id: "general",
    label: "General",
    group: "Personalization",
    description: "Default reasoning, response detail, behavioral profile, composer behavior and appearance.",
    keywords: ["theme", "reasoning", "detail", "enter", "profile", "appearance"],
  },
  {
    id: "instructions",
    label: "Instructions & memory",
    group: "Personalization",
    description: "Persistent instructions, project instructions, pins and saved memories by scope.",
    keywords: ["prompt", "pin", "memory", "project instructions", "personal instructions"],
  },
  {
    id: "prompts",
    label: "Prompt library",
    group: "Personalization",
    description: "Reusable prompt templates inserted into any draft on demand.",
    keywords: ["preset", "template", "snippet", "presets"],
  },
  {
    id: "connections",
    label: "Models & connections",
    group: "Workspace",
    description: "Providers, model catalog, capabilities and defaults.",
    keywords: ["provider", "api key", "model", "endpoint"],
  },
  {
    id: "subagents",
    label: "Subagents",
    group: "Workspace",
    description: "Default model and limits for delegated investigation work.",
    keywords: ["delegation", "child", "parallel"],
  },
  {
    id: "routing",
    label: "Routing",
    group: "Workspace",
    description: "Which connection handles architectural review and final synthesis.",
    keywords: ["model routing", "review model", "synthesis model"],
  },
  {
    id: "mcp",
    label: "MCP servers",
    group: "Workspace",
    description: "Model Context Protocol servers, tools and connection status.",
    keywords: ["tools", "integration", "server", "grants"],
  },
  {
    id: "sources",
    label: "Sources",
    group: "Workspace",
    description: "Uploaded documents, ingested snapshots and evidence corpora.",
    keywords: ["files", "documents", "uploads", "corpus"],
  },
  {
    id: "automations",
    label: "Automations",
    group: "Workspace",
    description: "Scheduled work, per-schedule models, execution limits and occurrence history.",
    keywords: ["schedule", "cron", "recurring", "history"],
  },
  {
    id: "usage",
    label: "Usage & limits",
    group: "Account",
    description: "Daily token cap, spending caps, usage ledger and unresolved liabilities.",
    keywords: ["tokens", "spend", "cost", "budget", "liability"],
  },
  {
    id: "security",
    label: "Security & access",
    group: "Account",
    description: "API tokens and active sessions for this account.",
    keywords: ["api token", "session", "logout", "access"],
  },
] as const;

/** Ordered group labels for the sidebar. */
export const SETTINGS_GROUPS = ["Personalization", "Workspace", "Account"] as const;

export function sectionMeta(id: SettingsSection): SettingsSectionMeta {
  return SETTINGS_SECTIONS.find((s) => s.id === id)!;
}

/** Case-insensitive search over label, description and keywords. */
export function searchSections(query: string): SettingsSectionMeta[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return SETTINGS_SECTIONS.filter((s) =>
    s.label.toLowerCase().includes(q) ||
    s.description.toLowerCase().includes(q) ||
    (s.keywords ?? []).some((k) => k.includes(q)),
  );
}

/** Map a legacy tab (old callers/URL state) onto the new section space.
 * "memory" -> "instructions": the old combined Memory & Presets tab now
 * lives under Instructions & memory (prompt presets live under "prompts"). */
export function sectionFromLegacyTab(tab: LegacyTabInput | null | undefined): SettingsSection {
  if (tab === "memory") return "instructions";
  return tab ?? "overview";
}
