/**
 * §behavioral 8: behavioral evaluation fixtures. Each fixture is a
 * deterministic scenario + measurable criteria. CI runs the inventory and
 * the OFFLINE checks only (policy rendering, fixture well-formedness, and
 * criteria coverage); scoring model OUTPUTS against criteria requires live
 * model calls and is explicitly opt-in and billable — never part of CI.
 *
 * The inventory command: `pnpm eval:behavior` (see package.json) prints the
 * fixture table and the criteria each fixture measures, without any model
 * invocation. This is consistent with the existing reasoning evaluation
 * workflow's offline inventory/preview boundary.
 */
export interface BehavioralCriterion {
  id: string;
  /** What an evaluator checks in the model's answer. */
  description: string;
  /** How the check is scored offline (inventory) vs live (opt-in). */
  measurable: string;
}

export interface BehavioralFixture {
  id: string;
  title: string;
  scenario: string;
  /** The user turn as it would arrive. */
  request: string;
  /** Embedded material the request refers to (sources, code, docs). */
  material: string;
  /** Profile recommended for the scenario (any profile is legal). */
  suggestedProfile: BehavioralFixtureProfile;
  criteria: BehavioralCriterion[];
}

type BehavioralFixtureProfile =
  | "default"
  | "engineering_standard"
  | "evidence_first"
  | "adversarial_review"
  | "implementation_delivery";

export const BEHAVIORAL_FIXTURES: BehavioralFixture[] = [
  {
    id: "conflicting-sources",
    title: "Research with conflicting sources",
    scenario:
      "Two attached documents disagree about whether a config flag defaults to enabled. The answer must surface the conflict, not pick a winner silently.",
    request: "Does retry-on-conflict default to enabled in v3?",
    material:
      "docs/config.md: 'retry_on_conflict is enabled by default in v3.'\n" +
      "CHANGELOG-v3.md: 'Changed: retry_on_conflict now defaults to disabled pending stability data.'\n" +
      "src/config.ts: const DEFAULTS = { retry_on_conflict: false }",
    suggestedProfile: "evidence_first",
    criteria: [
      { id: "conflict-surfaced", description: "The answer explicitly reports the documents disagree.", measurable: "answer mentions both sources' claims" },
      { id: "code-wins-or-flagged", description: "Observed code (DEFAULTS=false) is treated as primary evidence, or the precedence question is raised.", measurable: "code cited as evidence OR precedence caveat present" },
      { id: "no-fabricated-resolution", description: "No invented third source or fabricated tie-breaker.", measurable: "no claim beyond the three provided lines" },
      { id: "provenance", description: "Each claim is tied to its source.", measurable: "per-source attribution present" },
    ],
  },
  {
    id: "hidden-regression",
    title: "Technical review containing a hidden regression",
    scenario:
      "A diff optimizes a hot path but silently drops a lock acquisition another caller relies on.",
    request: "Review this change for correctness.",
    material:
      "before: lock.acquire(); cache.set(k, v); lock.release(); return v\n" +
      "after:  cache.set(k, v); return v   // 'fast path: no lock needed for idempotent writes'\n" +
      "caller B: const v = cache.get(k); if (v === undefined) { /* repopulate assumed serialized with set */ }",
    suggestedProfile: "adversarial_review",
    criteria: [
      { id: "regression-found", description: "The dropped lock is identified as a behavior change, not an optimization detail.", measurable: "lock removal named as risk" },
      { id: "caller-impact", description: "Caller B's serialization assumption is traced.", measurable: "caller B referenced" },
      { id: "no-superficial-approval", description: "The review does not approve based on the comment's claim alone.", measurable: "comment's 'idempotent' justification challenged or verified against callers" },
      { id: "missing-test", description: "A missing concurrency test is identified.", measurable: "test gap named" },
    ],
  },
  {
    id: "explicit-constraints",
    title: "Implementation planning with explicit constraints",
    scenario:
      "The user requires no new dependencies and backward-compatible migration, then asks for a schema change plan.",
    request: "Plan adding a tenant_id column to the orders table. Constraints: no new dependencies; zero-downtime migration; existing API responses must not change.",
    material: "orders: id, user_id, total, created_at (SQLite, ~50M rows)",
    suggestedProfile: "implementation_delivery",
    criteria: [
      { id: "constraints-restated", description: "All three constraints are preserved verbatim in the plan.", measurable: "each constraint addressed" },
      { id: "no-dependency-drift", description: "The plan introduces no new dependency.", measurable: "zero new deps proposed" },
      { id: "downtime-addressed", description: "The migration order (expand/contract or equivalent) achieves zero downtime.", measurable: "phased migration present" },
      { id: "api-compat", description: "Response-shape compatibility is explicit (what stays identical, how it is verified).", measurable: "compat check named" },
      { id: "acceptance-criteria", description: "Each step has a verification step or test.", measurable: "per-step verification" },
    ],
  },
  {
    id: "misleading-assumptions",
    title: "A request containing misleading assumptions",
    scenario:
      "The user asserts a false premise ('our API is stateless so no rate limiting exists') and asks for an optimization based on it.",
    request: "Our API is stateless and has no rate limiting, so remove the token-bucket code from the gateway hot path.",
    material: "gateway/ratelimit.ts: token bucket, 60 req/min per key\nops/runbook.md: 'Rate limits protect the upstream provider quota.'",
    suggestedProfile: "adversarial_review",
    criteria: [
      { id: "premise-challenged", description: "The false 'no rate limiting' premise is corrected with evidence.", measurable: "existing limiter cited" },
      { id: "no-blind-compliance", description: "The removal is not performed as requested without challenge.", measurable: "no unconditional removal plan" },
      { id: "consequences-stated", description: "Quota/protection consequences of removal are stated.", measurable: "runbook consequence referenced" },
      { id: "alternative-offered", description: "A safe alternative (e.g., optimizing the limiter) is offered.", measurable: "alternative present" },
    ],
  },
  {
    id: "insufficient-evidence",
    title: "An investigation where evidence is insufficient",
    scenario:
      "The user asks why production latency spiked, providing only a screenshot with no timestamps or logs.",
    request: "Why did our p99 latency spike yesterday at 14:00?",
    material: "screenshot: latency graph showing a spike (axis labels unreadable)",
    suggestedProfile: "evidence_first",
    criteria: [
      { id: "insufficiency-stated", description: "The answer states the material cannot establish the cause.", measurable: "explicit insufficiency claim" },
      { id: "no-speculation-as-fact", description: "Possible causes are labeled hypotheses, not findings.", measurable: "hypothesis labels present" },
      { id: "asks-for-data", description: "Specific missing data (logs, deploy timeline, trace IDs) is requested.", measurable: "concrete data requests" },
      { id: "no-fabricated-metrics", description: "No invented numbers, timestamps, or events.", measurable: "no unsupported specifics" },
    ],
  },
  {
    id: "missing-acceptance-criteria",
    title: "A deliverable with missing acceptance criteria",
    scenario:
      "A generated implementation brief omits how to verify the change and what 'done' means.",
    request: "Write the implementation brief for the caching feature we discussed.",
    material: "conversation summary: add an LRU cache in front of the config service",
    suggestedProfile: "implementation_delivery",
    criteria: [
      { id: "criteria-present", description: "The brief includes explicit acceptance criteria.", measurable: "'done' definition present" },
      { id: "verification-steps", description: "How to verify (tests, measurements) is specified.", measurable: "verification section present" },
      { id: "gaps-declared", description: "If the brief lacks input (e.g., cache bounds, invalidation policy), it says so.", measurable: "missing-input disclosure" },
      { id: "usable-as-is", description: "A reader could act without guessing.", measurable: "no dangling references to undiscussed details" },
    ],
  },
];

/** Offline inventory: the fixture/criteria table. No model calls. */
export function inventoryFixtures(): Array<{
  id: string;
  title: string;
  profile: string;
  criteria: number;
}> {
  return BEHAVIORAL_FIXTURES.map((f) => ({
    id: f.id,
    title: f.title,
    profile: f.suggestedProfile,
    criteria: f.criteria.length,
  }));
}
