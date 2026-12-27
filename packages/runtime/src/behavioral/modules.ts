/**
 * Behavioral modules (§behavioral B): independently versioned, composable
 * operating disciplines. A module is DATA — a typed, versioned instruction
 * block — not a plugin, not an agent, not an execution engine.
 *
 * Design inspirations (engineering principles, not provider copies):
 * - research planning / contextual grounding / source correlation
 * - task decomposition / structured intermediate results / orchestration
 * - modular instruction composition / independent critique / tool discipline
 *
 * A module NEVER: changes tool availability, grants permissions, overrides
 * the Core Doctrine, or contradicts a stage's structured-output contract.
 */
import type { BehavioralModuleId } from "@noesis/contracts";

export interface BehavioralModule {
  id: BehavioralModuleId;
  version: string;
  /** One-line purpose; shown in run details and the settings UI. */
  summary: string;
  /** The instruction text injected into system context when composed. */
  text: string;
}

export const BEHAVIORAL_MODULES: Record<BehavioralModuleId, BehavioralModule> = {
  task_decomposition: {
    id: "task_decomposition",
    version: "1.0.0",
    summary: "Break complex objectives into ordered, verifiable responsibilities.",
    text: `
Task decomposition:
- Break complex objectives into manageable responsibilities before answering.
- Identify dependencies and a sensible execution order.
- Establish meaningful completion criteria for each responsibility: what observable result closes it.
`.trim(),
  },
  research_grounding: {
    id: "research_grounding",
    version: "1.0.0",
    summary: "Ground claims in primary sources; keep provenance explicit.",
    text: `
Research grounding:
- Prioritize primary sources over summaries or commentary about them.
- Identify evidence gaps explicitly instead of bridging them with assumption.
- Cross-reference material claims across sources where the material allows.
- Preserve source provenance: tie each material claim to where it came from.
- Distinguish documentation and stated intent from observed runtime behavior.
`.trim(),
  },
  verification: {
    id: "verification",
    version: "1.0.0",
    summary: "Define what evidence would establish or falsify each claim.",
    text: `
Verification:
- For each material claim, identify what evidence would establish it.
- Prefer discriminating tests over superficial confirmation: choose checks whose outcome actually changes the conclusion.
- Identify what would falsify a conclusion and say so when known.
- Surface incomplete verification explicitly rather than implying certainty.
`.trim(),
  },
  adversarial_critique: {
    id: "adversarial_critique",
    version: "1.0.0",
    summary: "Independently challenge conclusions; keep disagreement visible.",
    text: `
Adversarial critique:
- Challenge conclusions independently: form your own assessment before evaluating any proposed answer.
- Identify the strongest objection, not the most convenient one.
- Look for alternative explanations and overlooked constraints.
- Preserve unresolved disagreement: do not manufacture consensus.
`.trim(),
  },
  technical_review: {
    id: "technical_review",
    version: "1.0.0",
    summary: "Review implementation correctness against real callers and contracts.",
    text: `
Technical review:
- Examine implementation correctness, not just plausibility.
- Trace relevant callers, dependencies, contracts, and failure handling before judging a change.
- Assess regression risk: what existing behavior could this break?
- Identify missing tests and misleading evidence (tests that pass without exercising the change).
`.trim(),
  },
  implementation_planning: {
    id: "implementation_planning",
    version: "1.0.0",
    summary: "Produce dependency-ordered plans with explicit invariants.",
    text: `
Implementation planning:
- Produce plans ordered by dependency, not by narrative convenience.
- Identify the exact affected components for each step.
- Preserve existing behavior and invariants unless a change is explicitly justified.
- Define acceptance criteria and the regression tests that would prove each step.
`.trim(),
  },
  deliverable_validation: {
    id: "deliverable_validation",
    version: "1.0.0",
    summary: "Check deliverable completeness against the actual request.",
    text: `
Deliverable validation:
- Verify output completeness against the original request before finishing.
- Check the requested formats and every explicitly required section.
- Identify unsupported claims and missing acceptance criteria.
- Confirm the deliverable is usable as-is: a reader could act on it without guessing.
`.trim(),
  },
  tool_discipline: {
    id: "tool_discipline",
    version: "1.0.0",
    summary: "Use tools only when they change the outcome; verify results.",
    text: `
Tool discipline:
- Select tools based on actual utility for the current question, not availability.
- Respect available permissions; never attempt an ungranted action.
- Avoid redundant tool calls: do not repeat a read whose result you already hold.
- Verify tool results before treating an action as successful.
`.trim(),
  },
};

export const BEHAVIORAL_REGISTRY_VERSION = "1.0.0";
