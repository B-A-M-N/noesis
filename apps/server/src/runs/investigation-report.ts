import type { ValidatedEvidencePacket } from "./evidence-store.js";

/**
 * §4.3: shared pure coverage-summary formatter used by BOTH the assistant
 * response and the saved document, so a published document carries the same
 * limitations disclosure the chat shows.
 */
export function formatCoverageSummary(parts: {
  inaccessibleSources: string[];
  coverageLimits: string[];
  stopReason: string | null;
  partial: boolean;
}): string {
  const lines: string[] = [];
  if (parts.inaccessibleSources.length > 0) {
    lines.push(`Inaccessible sources: ${parts.inaccessibleSources.join(", ")}`);
  }
  for (const limit of parts.coverageLimits) lines.push(`- ${limit}`);
  if (parts.partial && parts.stopReason && !parts.coverageLimits.some((c) => c.includes(parts.stopReason!))) {
    lines.push(`Stopping reason: ${parts.stopReason}`);
  }
  return lines.join("\n");
}

/**
 * Deterministic user-facing report renderer for investigation runs.
 * Machine-readable stage records stay in the database; this renders the
 * durable assistant message with evidence and coverage limits. Extracted
 * verbatim from `investigation.ts` — behavior-preserving extraction only.
 */
export function renderInvestigationAnswer(
  workScope: "investigate" | "review" | "write",
  parts: {
    question: string;
    evidenceJson: string[];
    evidencePackets: ValidatedEvidencePacket[];
    inaccessibleSources: string[];
    coverageLimits: string[];
    comparisonJson: string | null;
    critiqueJson: string | null;
    frameJson: string | null;
    synthesisRaw?: string | null;
    editsRaw?: string | null;
  },
  stopReason: string | null,
  partial: boolean,
): string {
  const lines: string[] = [];
  if (workScope === "review" && parts.critiqueJson) {
    lines.push("## Independent review", "", "```json", parts.critiqueJson, "```");
  } else if (workScope === "write") {
    if (parts.synthesisRaw) {
      try {
        const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
        if (synth.answer) lines.push(synth.answer, "");
      } catch {
        lines.push(parts.synthesisRaw, "");
      }
    }
    if (parts.editsRaw) {
      lines.push("## Exact edits", "", "```json", parts.editsRaw, "```", "");
    }
  } else if (parts.comparisonJson) {
    lines.push("## Comparison", "", "```json", parts.comparisonJson, "```");
    if (parts.synthesisRaw) {
      try {
        const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
        if (synth.answer) lines.push("", synth.answer, "");
      } catch {
        /* keep comparison only */
      }
    }
  } else if (parts.synthesisRaw) {
    // §R06/§G honesty fix: an investigate run whose comparison stage did
    // not verify must still render the synthesis ANSWER. The old branch
    // gated the answer on comparison succeeding, so a valid synthesis was
    // replaced by "No supported answer could be produced" even when the
    // model produced one. Coverage limitations below still disclose the
    // unverified stages.
    try {
      const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
      if (synth.answer) lines.push(synth.answer, "");
      else lines.push(parts.synthesisRaw, "");
    } catch {
      lines.push(parts.synthesisRaw, "");
    }
  }
  if (parts.evidencePackets.length > 0) {
    lines.push(
      "",
      "## Evidence",
      "",
      ...parts.evidencePackets.map((p) => `- \`${p.id}\` (${p.sourceLocator}): ${p.claim || p.excerpt.slice(0, 120)}`),
    );
  }
  if (parts.inaccessibleSources.length > 0 || parts.coverageLimits.length > 0) {
    lines.push("", "## Coverage limitations", "");
    for (const src of parts.inaccessibleSources) {
      lines.push(`- Inaccessible source: \`${src}\``);
    }
    for (const lim of parts.coverageLimits) {
      lines.push(`- ${lim}`);
    }
  }
  if (stopReason) {
    lines.push("", `> Stopped: ${stopReason}${partial ? " (partial report from stored findings)" : ""}`);
  }
  if (lines.length === 0) {
    lines.push("No supported answer could be produced within the authorized budget. See the run events for what was attempted.");
  }
  return lines.join("\n");
}
