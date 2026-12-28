/**
 * P1-01/P2-02 companion icon for the permission tool rows. Kept separate
 * so the dialog stays lean; the chip renders its own status inline.
 *
 * Review A3: the null-only placeholder gave rows no visual anchor. A tiny
 * monochrome glyph keyed by the tool's name shape keeps rows scannable in
 * a 185-tool catalog without adding palette dependencies.
 */
import type React from "react";

function glyphFor(toolName: string): string {
  const n = toolName.toLowerCase();
  if (/(write|create|edit|update|delete|remove|submit|approve|revoke|run|exec|send|post|deploy)/.test(n)) return "✎";
  if (/(search|find|list|query|read|get|fetch|show|describe)/.test(n)) return "⌕";
  if (/(wait|poll|await|monitor|watch|stream)/.test(n)) return "◷";
  return "▸";
}

/** Mutating, waiting and read-shaped tools get distinct glyphs; the title
 * carries the full name for assistive tech. */
export function McpPermissionToolRowIcon({ toolName }: { toolName: string }): React.ReactElement {
  return (
    <span className="permission-tool-icon" aria-hidden="true" title={toolName}>
      {glyphFor(toolName)}
    </span>
  );
}
