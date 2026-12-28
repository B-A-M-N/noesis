/** Phase 4 follow-up candidate extraction (G-1). Pure. The permission loop
 * (budget reserve, round cap, no-progress, lease fencing) stays in the
 * orchestrator: it mutates ~10 run accumulators and reads ~20 closure
 * bindings; a context-object contract there adds regression risk on the
 * lease-fencing path for zero behavior gain. */
export function collectFollowUps(checksJson: string | null): string[] {
  if (!checksJson) return [];
  try {
    const parsed = JSON.parse(checksJson) as { checks?: Array<{ uncertainty?: string; expectedSource?: string; boundedAction?: string }> };
    return (parsed.checks ?? [])
      .map((c) => [c.uncertainty, c.expectedSource, c.boundedAction].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" — "))
      .filter((s) => s.length > 0)
      .slice(0, 4);
  } catch {
    return [];
  }
}
