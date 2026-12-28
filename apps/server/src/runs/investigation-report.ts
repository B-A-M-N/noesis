import type { ValidatedEvidencePacket } from "./evidence-store.js";

/** Loose shapes of the structured stage records (parsed defensively). */
interface SynthesisShape {
  answer?: string;
  strongestSupport?: string;
  consequentialUncertainties?: string[];
  conditions?: string[];
  coverageSummary?: string;
  reviewStatus?: "completed" | "failed" | "omitted";
  observedFacts?: string[];
  hypotheses?: string[];
  userSelections?: string[];
  recommendations?: string[];
}
interface ComparisonShape {
  alternatives?: Array<{
    name?: string;
    userFacingBehavior?: string;
    feasibility?: string;
    existingConstraints?: string;
    operationalBurden?: string;
    failureRecovery?: string;
    migration?: string | null;
    reversalCondition?: string | null;
  }>;
  recommendation?: string;
  rationale?: string;
}
interface CritiqueShape {
  independentFindings?: string[];
  strongestObjection?: string;
  disagreementsResolved?: string[];
  disagreementsUnresolved?: string[];
  sameModelReview?: boolean;
}
interface EditShape {
  id?: string;
  requires?: string[];
  targetPath?: string;
  targetKind?: string;
  symbol?: string | null;
  anchor?: string | null;
  currentBehavior?: string;
  requiredChange?: string;
  rationale?: string;
  affectedCallers?: string[];
  unchangedInvariants?: string[];
  expectedFailureHandling?: string;
  tests?: Array<{ id?: string; given?: string; when?: string; expect?: string }>;
}
type EditsShape = { edits?: EditShape[] };

function parseOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as T;
    return null;
  } catch {
    return null;
  }
}

/** ComparisonOutput as a Markdown table plus per-option recovery/reversal rows. */
function renderComparison(c: ComparisonShape): string {
  const lines: string[] = [];
  const alts = c.alternatives ?? [];
  if (alts.length > 0) {
    lines.push(
      "## Comparison",
      "",
      "| Option | User-facing behavior | Feasibility | Constraints | Operational burden |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const a of alts) {
      const cell = (s: string | undefined) => (s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      lines.push(`| ${cell(a.name)} | ${cell(a.userFacingBehavior)} | ${cell(a.feasibility)} | ${cell(a.existingConstraints)} | ${cell(a.operationalBurden)} |`);
    }
    lines.push("");
    for (const a of alts) {
      const details: string[] = [];
      if (a.failureRecovery) details.push(`Failure recovery: ${a.failureRecovery}`);
      if (a.migration) details.push(`Migration: ${a.migration}`);
      if (a.reversalCondition) details.push(`Reversal condition: ${a.reversalCondition}`);
      if (details.length > 0) lines.push(`**${a.name ?? "Option"}** — ${details.join(" · ")}`);
    }
    lines.push("");
  }
  if (c.recommendation) {
    lines.push(`**Recommendation:** ${c.recommendation}`, "");
  }
  if (c.rationale) {
    lines.push(c.rationale, "");
  }
  return lines.join("\n");
}

/** CritiqueOutput as structured sections with deterministic self-review disclosure. */
function renderCritique(c: CritiqueShape): string {
  const lines: string[] = ["## Independent review", ""];
  if (c.independentFindings?.length) {
    lines.push("### Findings", "", ...c.independentFindings.map((f) => `- ${f}`), "");
  }
  if (c.strongestObjection) {
    lines.push("### Strongest objection", "", c.strongestObjection, "");
  }
  if (c.disagreementsResolved?.length) {
    lines.push("### Resolved disagreements", "", ...c.disagreementsResolved.map((d) => `- ${d}`), "");
  }
  if (c.disagreementsUnresolved?.length) {
    lines.push("### Unresolved disagreements", "", ...c.disagreementsUnresolved.map((d) => `- ${d}`), "");
  }
  lines.push(
    c.sameModelReview
      ? "_Self-review: the reviewer ran on the same connection/model as the answer; treat independence accordingly._"
      : "_Independent review (different connection/model)._",
    "",
  );
  return lines.join("\n");
}

/** EditGenerationOutput as dependency-ordered engineering change cards. */
export function renderEdits(edits: EditShape[]): string {
  const lines: string[] = ["## Exact edits", ""];
  edits.forEach((e, i) => {
    lines.push(`### ${i + 1}. ${e.targetPath ?? "unknown path"}${e.symbol ? ` — \`${e.symbol}\`` : ""}`);
    if (e.anchor) lines.push(`Anchor: \`${e.anchor}\``);
    if (e.currentBehavior) lines.push(`Current: ${e.currentBehavior}`);
    if (e.requiredChange) lines.push(`Change: ${e.requiredChange}`);
    if (e.rationale) lines.push(`Rationale: ${e.rationale}`);
    if (e.affectedCallers?.length) lines.push(`Affected callers: ${e.affectedCallers.join(", ")}`);
    if (e.unchangedInvariants?.length) lines.push(`Unchanged invariants: ${e.unchangedInvariants.join("; ")}`);
    if (e.expectedFailureHandling) lines.push(`Failure handling: ${e.expectedFailureHandling}`);
    if (e.requires?.length) lines.push(`Depends on: ${e.requires.join(", ")}`);
    if (e.tests?.length) {
      lines.push("Verification:", ...e.tests.map((t) => `- Given ${t.given ?? ""} when ${t.when ?? ""} → expect ${t.expect ?? ""}`));
    }
    lines.push("");
  });
  return lines.join("\n");
}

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
    /** Executor-owned outcome (Phase 3). When present, its review facts
     * override the synthesis's own reviewStatus self-report. */
    outcome?: import("@noesis/runtime").InvestigationOutcome;
  },
  stopReason: string | null,
  partial: boolean,
): string {
  // Audit Edit 1.4: render every structured stage as human-readable
  // Markdown. The old renderer dumped raw ```json fences for review,
  // comparison and edits, and discarded 8 of 9 SynthesisOutput fields.
  // Machine-readable records stay in the DB (steps, settings_json); the
  // chat message is the deliverable.
  const synth = parseOrNull<SynthesisShape>(parts.synthesisRaw);
  const comparison = parseOrNull<ComparisonShape>(parts.comparisonJson);
  const critique = parseOrNull<CritiqueShape>(parts.critiqueJson);
  const edits = parseOrNull<EditsShape>(parts.editsRaw);
  const lines: string[] = [];

  if (synth?.answer) {
    lines.push(synth.answer, "");
  }
  if (synth?.observedFacts?.length) {
    lines.push("## Observed facts", "", ...synth.observedFacts.map((f) => `- ${f}`), "");
  }
  if (synth?.hypotheses?.length) {
    lines.push("## Hypotheses & working assumptions", "", ...synth.hypotheses.map((h) => `- ${h}`), "");
  }
  if (synth?.strongestSupport) {
    lines.push("## Strongest support", "", synth.strongestSupport, "");
  }
  if (synth?.consequentialUncertainties?.length || synth?.conditions?.length) {
    lines.push("## Uncertainties & conditions", "");
    for (const u of synth.consequentialUncertainties ?? []) lines.push(`- ${u}`);
    for (const c of synth.conditions ?? []) lines.push(`- Revisit if: ${c}`);
    lines.push("");
  }
  if (synth?.recommendations?.length) {
    lines.push("## Recommendations", "", ...synth.recommendations.map((r) => `- ${r}`), "");
  }

  // Comparison renders in investigate scope only: write already surfaces
  // the design decision through the document sections, and the write test
  // contract expects the raw comparison recommendation NOT to leak into
  // the chat message.
  if (comparison && workScope !== "write") {
    lines.push(renderComparison(comparison));
  }

  if (critique) {
    lines.push(renderCritique(critique));
  }

  if (workScope === "write" && edits?.edits?.length) {
    lines.push(renderEdits(edits.edits));
  }

  // Review status disclosure (audit Edit 1.4.1): an omitted critique or a
  // same-model review must stay visible next to the answer.
  if (workScope !== "write" && parts.critiqueJson && !critique) {
    lines.push("## Review status", "", "The critique stage ran but its output could not be parsed; see the run events for the raw record.", "");
  }
  // Phase 3 (reviewer §6): executor-owned review disclosure. When the
  // outcome is present the RUNTIME's facts are authoritative — the
  // synthesis model cannot claim a review happened (or hide one that
  // failed) by setting reviewStatus itself.
  const outcome = parts.outcome;
  if (outcome) {
    const reviewLines: string[] = [];
    switch (outcome.review.status) {
      case "skipped":
        reviewLines.push("No independent critique ran for this investigation (not planned for this scope/effort). The answer was not adversarially reviewed.");
        break;
      case "failed":
        reviewLines.push("A critique stage was planned but never produced a validated record. The answer was NOT adversarially reviewed despite the plan.");
        break;
      case "partial":
        reviewLines.push("The critique ran but its output could not be fully validated; treat the review as incomplete.");
        break;
      case "completed":
        // C1: three-way disclosure. The critique and the PUBLISHED SYNTHESIS
        // are the compared pair; "different destination" names the actual
        // pair, and an unestablishable identity says so instead of guessing.
        if (outcome.review.independence === "same-model") {
          reviewLines.push("The critique was produced by the SAME model that produced the final answer (same connection and model); treat its independence accordingly.");
        } else if (outcome.review.independence === "different-model") {
          reviewLines.push("The critique ran on a DIFFERENT destination than the final synthesis that published this answer.");
        } else if (outcome.review.independence === "unknown") {
          reviewLines.push("Review independence could not be established from the run's durable records (e.g. a resumed run); treat the review's independence as unverified.");
        } else {
          reviewLines.push("The critique ran with a different destination than the answer.");
        }
        break;
    }
    for (const obj of outcome.review.unresolvedObjections.slice(0, 5)) {
      reviewLines.push(`- Unresolved objection: ${obj}`);
    }
    if (reviewLines.length > 0) lines.push("## Review status", "", ...reviewLines, "");
  } else if (synth?.reviewStatus === "omitted") {
    lines.push("## Review status", "", "No independent critique ran for this investigation (effort/detail below the threshold, or the stage was skipped). The answer was not adversarially reviewed.", "");
  } else if (critique?.sameModelReview) {
    lines.push("## Review status", "", "The critique was produced by the SAME model that produced the answer (same connection and model); treat its independence accordingly.", "");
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
