import { describe, expect, it } from "vitest";
import { sectionFromLegacyTab, sectionMeta, type SettingsSection } from "../../apps/web/src/features/settings/types.js";

/** UI audit P2: legacy "memory" must map to "instructions" at the
 * conversion boundary and never reach sectionMeta() as an active section
 * (a stale "memory" section id previously produced undefined metadata and
 * a rendering failure). */
describe("settings section legacy mapping", () => {
  it("maps the removed legacy memory tab onto instructions", () => {
    expect(sectionFromLegacyTab("memory")).toBe("instructions");
  });

  it("passes through still-valid legacy tabs unchanged", () => {
    expect(sectionFromLegacyTab("general")).toBe("general");
    expect(sectionFromLegacyTab("mcp")).toBe("mcp");
    expect(sectionFromLegacyTab("usage")).toBe("usage");
  });

  it("maps null/undefined to the overview", () => {
    expect(sectionFromLegacyTab(null)).toBe("overview");
    expect(sectionFromLegacyTab(undefined)).toBe("overview");
  });

  it("resolves metadata for every mapped legacy input without crashing", () => {
    const inputs: Array<Parameters<typeof sectionFromLegacyTab>[0]> = [
      "general",
      "connections",
      "subagents",
      "memory",
      "mcp",
      "sources",
      "routing",
      "automations",
      "usage",
      null,
      undefined,
    ];
    for (const input of inputs) {
      const section = sectionFromLegacyTab(input) as SettingsSection;
      const meta = sectionMeta(section);
      expect(meta.id).toBe(section);
      expect(meta.label.length).toBeGreaterThan(0);
    }
  });
});
