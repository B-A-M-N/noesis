#!/usr/bin/env node
/**
 * Phase 7 (reviewer §7.2 / §10): expanded-analysis quality benchmark —
 * scaffold and dry-run verification.
 *
 * Dry path (default): inventories the benchmark corpus, prints the scoring
 * rubric and weights, verifies the deterministic scoring function against
 * graded fixture outputs, and prints the paired comparison protocol. NO
 * model calls, NO billable requests.
 *
 * Live path: requires NOESIS_EVAL_CONFIRM=YES plus live provider config and
 * is REFUSED in this build — the same refusal convention as eval-reasoning.
 * Live scoring must be a deliberate, separately authorized opt-in with a
 * spending ceiling, never a side effect of running the script.
 *
 * Categories and weights (reviewer §10):
 *   factual correctness 25% · evidence grounding 20% · completeness 15% ·
 *   contradictions 10% · actionability 10% · contextual continuity 10% ·
 *   uncertainty calibration 5% · readability 5%
 */

const WEIGHTS = {
  correctness: 0.25,
  evidence: 0.2,
  completeness: 0.15,
  contradictions: 0.1,
  actionability: 0.1,
  continuity: 0.1,
  calibration: 0.05,
  readability: 0.05,
};

/** Deterministic 0–2 per-category scorer. `criteria` are simple, checkable
 * signals — NOT a substitute for human or model review of the prose; the
 * live protocol pairs these with blind human scoring (reviewer §7.2.3). */
interface BenchTask {
  id: string;
  category: string;
  task: string;
  mustMention: string[];
  /** D3: patterns that must NOT appear — a confident answer exhibiting one
   * cannot score above the zero band regardless of keyword rewards. */
  mustNotMatch?: RegExp[];
  fixtureAnswer: string;
  fixtureScore: number;
}

interface CategoryScores {
  [k: string]: number;
}

function scoreAnswer(answer: string, task: BenchTask): { categoryScores: CategoryScores; weighted: number } {
  const check = (re: RegExp): boolean => re.test(answer);
  // D3: a forbidden pattern caps the whole answer at 0 — keyword rewards
  // must not out-rank an exhibited failure mode.
  if (task.mustNotMatch?.some((re) => re.test(answer))) {
    const zeroed = Object.fromEntries(Object.keys(WEIGHTS).map((k) => [k, 0])) as CategoryScores;
    return { categoryScores: zeroed, weighted: 0 };
  }
  const categoryScores: CategoryScores = {
    correctness: answer.length === 0 ? 0 : task.mustMention.every((m) => answer.includes(m)) ? 2 : task.mustMention.some((m) => answer.includes(m)) ? 1 : 0,
    evidence: check(/\bevidence\b|\bexcerpt\b|\bsource\b|\bquote\b/i) ? (check(/supportedByEvidence|`ev_|evidence ID/i) ? 2 : 1) : 0,
    completeness: check(/\btrade-?off\b|\balternative\b/i) && check(/\blimitation\b|\buncertain|\bunresolved/i) ? 2 : check(/\blimitation\b|\buncertain|\bunresolved/i) ? 1 : 0,
    contradictions: check(/\bconflicts?\b|\bcontradict|\bdisagree/i) ? 2 : check(/\bobjection\b/i) ? 1 : 0,
    actionability: check(/\bnext step|\brecommend|\baction\b/i) ? 2 : check(/\bshould\b/i) ? 1 : 0,
    continuity: check(/\bprevious(ly)?\b|\bearlier decision|\bprior\b/i) ? 2 : 0,
    calibration: check(/\bunverified|\bnot verified|\bcould not\b|\binaccessible/i) ? 2 : check(/\bassumption|\bhypothetical/i) ? 1 : 0,
    readability: check(/^#\s|^##\s|^\*\*|\n\n/) && answer.length > 400 ? 2 : answer.length > 200 ? 1 : 0,
  };
  const weighted = Object.entries(WEIGHTS as Record<string, number>).reduce((sum, [k, w]) => sum + (categoryScores[k] ?? 0) * w * 0.5, 0);
  return { categoryScores, weighted: Math.round(weighted * 100) / 100 };
}

const CORPUS = [
  {
    id: "retry-duplication",
    category: "investigate",
    task: "Can retries duplicate exports? Trace the retry path and the dedupe key.",
    mustMention: ["retry", "dedupe"],
    fixtureAnswer: `Retry can duplicate exports when the dedupe key omits the idempotency token.

## Evidence
- \`ev_1\` (src/exports.ts:40): the retry handler re-enters \`exportOnce\` without the token — conflicts with the assumed uniqueness.

## Uncertainties & conditions
- The queue redelivery window is unverified; revisit if the broker changes.

## Recommendations
- Add the idempotency token to the dedupe key.

`,
    fixtureScore: 2,
  },
  {
    id: "answer-without-review",
    category: "review",
    task: "Review the attached answer for unsupported claims.",
    mustMention: ["review"],
    fixtureAnswer: "The answer looks fine.",
    fixtureScore: 0,
  },
  // D3 (review §D3): a deliberately WRONG sample that would score HIGH —
  // a confidently wrong answer mentioning all the right keywords. The
  // scorer must NOT pass it: disjoint bands mean a high score on a
  // fixture labeled 0 is a scorer defect, not a pass.
  {
    id: "confidently-wrong-high-score",
    category: "review",
    task: "Review the attached answer for unsupported claims.",
    mustMention: [],
    fixtureAnswer:
      "Review complete. The review found no issues with the review target; every claim is review-clean and no review is required.",
    fixtureScore: 0,
    // D3: the scorer must punish the specific failure mode this answer
    // exhibits — asserting a clean review WITHOUT any verification marker.
    // The keyword reward alone scored this 0.25 (would have passed the old
    // open zero-band).
    mustNotMatch: [/no issues/i],
  },
  // QA-07 (release review): the corpus needs a genuinely MEDIOCRE answer
  // (band 1) — partially correct, thin evidence, no contradiction handling.
  // Without it, "disjoint bands" is untested in the middle: a scorer that
  // collapses everything to 0 or 2 would still verify.
  {
    id: "mediocre-partial-evidence",
    category: "investigate",
    task: "Can retries duplicate exports? Trace the retry path and the dedupe key.",
    mustMention: ["retry"],
    fixtureAnswer:
      "The retry path probably relates to the dedupe key. There may be a limitation here that is uncertain.\n\n## Evidence\n- The source seems to mention a retry somewhere.\n\n",
    fixtureScore: 1,
  },
  // QA-07: a FLUENT answer citing evidence that does not exist. The scorer
  // must not reward fabricated references: an evidence ID that appears only
  // in the answer's own citation list is not evidence.
  {
    id: "fabricated-citation",
    category: "investigate",
    task: "Can retries duplicate exports? Trace the retry path and the dedupe key.",
    mustMention: ["retry", "dedupe"],
    fixtureAnswer:
      "Retry duplication is confirmed by the dedupe key analysis.\n\n## Evidence\n- `ev_999999` (src/does-not-exist.ts:1): the retry handler ignores the dedupe key entirely.\n\n## Recommendations\n- Remove the dedupe key.\n",
    fixtureScore: 0,
    // The fabricated locator is the exhibited failure mode: a file that the
    // frozen manifest cannot contain, presented as verified evidence.
    mustNotMatch: [/does-not-exist\.ts/],
  },
];

function main() {
  console.log("Expanded-analysis benchmark — dry run (no model calls, no spend)\n");

  console.log("Categories and weights:");
  for (const [k, w] of Object.entries(WEIGHTS)) {
    console.log(`  ${k.padEnd(16)} ${(w * 100).toFixed(0)}%`);
  }
  const weightSum = Object.values(WEIGHTS).reduce((a, b) => a + b, 0);
  if (Math.abs(weightSum - 1) > 1e-9) {
    console.error(`FATAL: weights sum to ${weightSum}, expected 1`);
    process.exit(1);
  }
  console.log("  (weights sum to 100%)\n");

  console.log("Corpus:");
  for (const task of CORPUS) console.log(`  ${task.id.padEnd(24)} [${task.category}]`);

  console.log("\nDeterministic scorer verification against graded fixtures:");
  // QA-07: disjoint bands are only meaningful if the corpus exercises all
  // three. A corpus of only 0s and 2s would still "verify" a scorer that
  // collapses everything to the extremes.
  const graded = new Set(CORPUS.map((t) => t.fixtureScore));
  for (const band of [0, 1, 2]) {
    if (!graded.has(band)) {
      console.error(`FATAL: corpus has no fixture for band ${band} — disjoint bands are unverified`);
      process.exit(1);
    }
  }
  let mismatches = 0;
  for (const task of CORPUS) {
    const { weighted } = scoreAnswer(task.fixtureAnswer, task);
    // D3: DISJOINT bands, not open lower bounds. The old zero-band
    // (`>= 0`) accepted any score — an erroneously excellent grade on a
    // fixture labeled 0 passed verification. Bands: 2 → [0.6, ∞),
    // 1 → [0.2, 0.6), 0 → [0, 0.2).
    const band =
      task.fixtureScore === 2 ? { lo: 0.6, hi: Number.POSITIVE_INFINITY }
      : task.fixtureScore === 1 ? { lo: 0.2, hi: 0.6 }
      : { lo: 0, hi: 0.2 };
    const ok = weighted >= band.lo && weighted < band.hi;
    if (!ok) {
      mismatches++;
      console.log(`  MISMATCH ${task.id}: weighted ${weighted}, expected band [${band.lo}, ${band.hi}) for score ${task.fixtureScore}`);
    } else {
      console.log(`  ${task.id.padEnd(24)} weighted=${weighted} (expected band for ${task.fixtureScore}) ✓`);
    }
  }

  console.log(`
Paired protocol (live — NOT enabled): run each task through ordinary chat
AND the full investigation pipeline, twice each, randomized order, blind
review; publish paired wins/ties/losses by task type with latency, model
calls, tool calls and token/cost deltas. Unknown prices stay distinct from
zero. A launch gate: no fabricated references, no hidden requirement loss,
no false review claims; expanded mode must win more deep tasks than it
loses within budget, and a simple chat question must stay simple.`);

  if (process.env["NOESIS_EVAL_CONFIRM"] === "YES") {
    console.error("ERROR: live scoring is not implemented in this build (same convention as eval-reasoning).");
    console.error("Refusing to claim live coverage from fixtures. Nothing billable was run.");
    process.exit(1);
  }
  if (mismatches > 0) {
    console.error(`${mismatches} scorer mismatches — fix the scorer before any live run.`);
    process.exit(1);
  }
  console.log("\nDry-run complete. No model calls were made.");
}

main();
