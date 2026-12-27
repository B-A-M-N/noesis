import type { WorkScope } from "@noesis/contracts";
import type { TaskCharacteristics } from "./reasoning-resolver.js";

/** Explicit depth cues: the user asked for deep, broad, or adversarial analysis. */
const DEEP_CUES = [
  "deep dive",
  "in depth",
  "in-depth",
  "thorough",
  "comprehensive",
  "audit",
  "tradeoffs",
  "trade-offs",
  "trade off",
  "first principles",
  "think carefully",
  "think hard",
  "edge cases",
  "failure modes",
  "architecture",
  "architectural",
  "root cause",
  "exhaustive",
  "risks and",
];

/** Explicit format/brevity constraints: the user pinned the answer shape. */
const FORMAT_CUES = [
  "in 1 bullet",
  "in 2 bullets",
  "in 3 bullets",
  "in 4 bullets",
  "in 5 bullets",
  "one sentence",
  "two sentences",
  "one paragraph",
  "single paragraph",
  "bullet points",
  "bullets only",
  "tl;dr",
  "tldr",
  "json only",
  "only json",
  "just json",
  "in one word",
  "yes or no",
  "no explanation",
  "briefly",
  "be brief",
  "be concise",
  "keep it short",
  "short answer",
  "table only",
];

/** Comparison prompts: multi-option reasoning benefits from elevated effort. */
const COMPARISON_CUES = [
  "compare",
  "comparison",
  "versus",
  " vs ",
  "vs.",
  "which is better",
  "pros and cons",
  "alternatives",
  "tradeoff",
  "trade-off",
];

/** Extraction shapes: short bounded lookups. */
const EXTRACTION_CUES = [
  "what is the value",
  "which line",
  "find the",
  "list the",
  "extract",
  "quote the",
  "where is",
  "how many",
  "count the",
  "copy the",
  "give me the exact",
];

const COMPLEXITY_MARKERS = [
  " and then ",
  "; ",
  "first ",
  "second ",
  "third ",
  "also ",
  "additionally",
  "furthermore",
  "step by step",
  "walk me through",
  "explain why",
  "explain how",
  "why does",
  "how does",
];

export interface ClassifyTaskInput {
  /** The current request text (user prompt). Empty = no signal. */
  text: string;
  workScope: WorkScope;
  /** Whether attached evidence or sources are in scope. */
  evidenceInScope: boolean;
  /** Number of prior conversation turns included in context. */
  historyTurns: number;
}

/**
 * Deterministic, zero-LLM task classification for Auto reasoning (audit
 * Edit 1.1). Pure function of its inputs: same text always produces the same
 * characteristics, no clock, no network, no model call. Cue matching is
 * lowercase substring based — cheap and conservative; an unmatched request
 * falls through to scope/evidence defaults.
 */
export function classifyTask(input: ClassifyTaskInput): TaskCharacteristics {
  const text = input.text.toLowerCase();
  const words = text.split(/\s+/).filter((w) => w.length > 0).length;

  const explicitFormat = FORMAT_CUES.some((cue) => text.includes(cue));
  const explicitDeep = DEEP_CUES.some((cue) => text.includes(cue));
  const comparison = COMPARISON_CUES.some((cue) => text.includes(cue));
  const extraction = !explicitDeep && !comparison && EXTRACTION_CUES.some((cue) => text.includes(cue));

  const multiPart = COMPLEXITY_MARKERS.filter((cue) => text.includes(cue)).length >= 2;
  const substantialEvidence = input.evidenceInScope && words > 120;
  const multiClause = words > 80 && (text.includes(" if ") || text.includes(" when ") || text.includes(" because "));

  const complex =
    input.workScope !== "chat" ||
    explicitDeep ||
    comparison ||
    multiPart ||
    multiClause ||
    substantialEvidence ||
    (input.evidenceInScope && input.historyTurns >= 2 && words > 40);

  // A bounded explanation: not extraction-short, not complex, but more than a
  // bare lookup — simple Q&A lands here.
  const explanation = !extraction && !complex && words > 12;

  return {
    extraction,
    explanation,
    complex,
    explicitDeep,
    explicitFormat,
    evidenceInScope: input.evidenceInScope,
  };
}
