#!/usr/bin/env node
/**
 * Reasoning evaluation: dry-run inventory and cost preview by default.
 * Explicit live mode runs the blinded protocol from Part II §10.
 *
 * The frozen corpus is 24 tasks: eight each for simple questions,
 * architectural investigations, and edit specifications. Each task runs
 * twice at normal and high effort on the same model with equal evidence,
 * authorized tools, and sufficient output headroom.
 *
 * Quality gate: 96 response runs per evaluated model (24 tasks × 2 effort
 * levels × 2 repetitions) before any additional calls. Until the threshold
 * is met, keep High manually available and avoid claiming Auto has a
 * demonstrated benefit.
 *
 * Dry-run (default): prints the inventory and cost preview. Makes no calls.
 * Live: requires NOESIS_EVAL_CONFIRM=YES and live provider config.
 */

import { resolveReasoning } from "../packages/runtime/src/index.js";
import type { ReasoningCapability } from "../packages/contracts/src/index.js";

interface EvalTask {
  id: string;
  category: "simple" | "architectural" | "edit_spec";
  prompt: string;
  expectedEffort: "low" | "medium" | "high";
}

const CORPUS: EvalTask[] = [
  // Simple questions (8)
  { id: "S1", category: "simple", prompt: "What port is configured in the server config?", expectedEffort: "low" },
  { id: "S2", category: "simple", prompt: "List the three required fields for a chat message.", expectedEffort: "low" },
  { id: "S3", category: "simple", prompt: "What does the FTS5 index store?", expectedEffort: "low" },
  { id: "S4", category: "simple", prompt: "How many migration versions exist?", expectedEffort: "low" },
  { id: "S5", category: "simple", prompt: "What is the default work scope?", expectedEffort: "low" },
  { id: "S6", category: "simple", prompt: "Which adapter handles Chat Completions?", expectedEffort: "low" },
  { id: "S7", category: "simple", prompt: "What is the session TTL?", expectedEffort: "low" },
  { id: "S8", category: "simple", prompt: "Name the two MCP transports supported.", expectedEffort: "low" },
  // Architectural investigations (8)
  { id: "A1", category: "architectural", prompt: "Can retries duplicate an export? Explain the failure window.", expectedEffort: "high" },
  { id: "A2", category: "architectural", prompt: "What breaks if the process dies after upload but before acknowledgment?", expectedEffort: "high" },
  { id: "A3", category: "architectural", prompt: "Compare two approaches to caching conversation context.", expectedEffort: "high" },
  { id: "A4", category: "architectural", prompt: "Should the run worker use event-driven or polling dispatch?", expectedEffort: "high" },
  { id: "A5", category: "architectural", prompt: "What are the tradeoffs of in-memory vs persisted source state?", expectedEffort: "high" },
  { id: "A6", category: "architectural", prompt: "How should context overflow be handled across model switches?", expectedEffort: "high" },
  { id: "A7", category: "architectural", prompt: "What guarantees does the budget ledger provide under concurrency?", expectedEffort: "high" },
  { id: "A8", category: "architectural", prompt: "Should evidence be stored per-branch or globally?", expectedEffort: "high" },
  // Edit specifications (8)
  { id: "E1", category: "edit_spec", prompt: "Produce exact edit notes for adding deduplication to the export service.", expectedEffort: "high" },
  { id: "E2", category: "edit_spec", prompt: "Specify the changes needed to add streaming cancellation.", expectedEffort: "high" },
  { id: "E3", category: "edit_spec", prompt: "Write edit notes for adding a new MCP transport.", expectedEffort: "high" },
  { id: "E4", category: "edit_spec", prompt: "Specify how to add reasoning effort presets to the composer.", expectedEffort: "high" },
  { id: "E5", category: "edit_spec", prompt: "Produce edit notes for adding document export in JSON format.", expectedEffort: "high" },
  { id: "E6", category: "edit_spec", prompt: "Specify the changes to support multiple reviewer models.", expectedEffort: "high" },
  { id: "E7", category: "edit_spec", prompt: "Write edit notes for adding a context usage indicator.", expectedEffort: "high" },
  { id: "E8", category: "edit_spec", prompt: "Specify how to add idempotency to the compare endpoint.", expectedEffort: "high" },
];

const REPS = 2;
const EFFORT_LEVELS = ["medium", "high"] as const;

function estimateCost(task: EvalTask, effort: (typeof EFFORT_LEVELS)[number]): number {
  // Rough estimate: input ~500 tokens, output varies by effort.
  const inputTokens = 500;
  const outputTokens = effort === "high" ? 2000 : 800;
  // Assume $3/M input, $15/M output (placeholder; real pricing from connection).
  return (inputTokens / 1_000_000) * 3 + (outputTokens / 1_000_000) * 15;
}

console.log("=== Noesis Reasoning Evaluation ===");
console.log(`Corpus: ${CORPUS.length} tasks (${CORPUS.filter((t) => t.category === "simple").length} simple, ${CORPUS.filter((t) => t.category === "architectural").length} architectural, ${CORPUS.filter((t) => t.category === "edit_spec").length} edit specs)`);
console.log(`Effort levels: ${EFFORT_LEVELS.join(", ")}`);
console.log(`Repetitions: ${REPS}`);
console.log(`Total response runs per model: ${CORPUS.length * EFFORT_LEVELS.length * REPS}`);
console.log("");

let totalCost = 0;
for (const level of EFFORT_LEVELS) {
  let levelCost = 0;
  for (const task of CORPUS) {
    levelCost += estimateCost(task, level) * REPS;
  }
  totalCost += levelCost;
  console.log(`  ${level}: ~$${levelCost.toFixed(2)} (estimate)`);
}
console.log(`\nTotal estimated cost per model: ~$${totalCost.toFixed(2)}`);
console.log("Note: estimates use placeholder pricing. Actual cost depends on the configured provider.");
console.log("");

// Verify the resolver produces expected efforts for the corpus.
console.log("=== Resolver verification ===");
const cap: ReasoningCapability = { kind: "enum", levels: ["low", "medium", "high", "max"] };
let mismatches = 0;
for (const task of CORPUS) {
  const resolution = resolveReasoning({
    capability: cap,
    workScope: task.category === "simple" ? "chat" : task.category === "architectural" ? "investigate" : "write",
    detail: "adaptive",
    task: {
      extraction: task.category === "simple",
      explanation: task.category === "simple",
      complex: task.category !== "simple",
      explicitDeep: task.category === "architectural",
      evidenceInScope: task.category !== "simple",
    },
    responseAllowance: 4096,
  });
  const expected = task.expectedEffort;
  const actual = resolution.effective;
  if (actual !== expected) {
    mismatches++;
    console.log(`  MISMATCH ${task.id}: expected ${expected}, got ${actual}`);
  }
}
if (mismatches === 0) {
  console.log("  All corpus tasks resolve to expected effort levels.");
} else {
  console.log(`  ${mismatches} mismatches found.`);
}

console.log("");
if (process.env["NOESIS_EVAL_CONFIRM"] === "YES" && process.env["NOESIS_LIVE_BASE_URL"] && process.env["NOESIS_LIVE_API_KEY"] && process.env["NOESIS_LIVE_MODEL"]) {
  console.error("ERROR: The live blinded evaluation protocol is not implemented in this build.");
  console.error("Requested: NOESIS_EVAL_CONFIRM=YES with live provider config.");
  console.error("Refusing to claim live coverage from fixtures. Nothing was run; no calls were made.");
  console.error("Track implementation of the blinded 24-task protocol before enabling live mode.");
  process.exit(1);
} else {
  console.log("Dry-run complete. Set NOESIS_EVAL_CONFIRM=YES and provide live provider config to run.");
  console.log("No model calls were made.");
}
