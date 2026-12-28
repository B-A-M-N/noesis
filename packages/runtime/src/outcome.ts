/**
 * Executor-owned investigation outcome (reviewer Phase 3 / §6).
 *
 * Every field here is derived by the RUNTIME from what it can prove —
 * step completion rows, the actual stage destinations, the evidence
 * validator's results and the coverage collectors. The model contributes
 * findings and interpretations; it is never authoritative over whether
 * review occurred, what was inspected, or whether the investigation is
 * complete.
 *
 * Ownership boundaries:
 * - Whether a tool executed           → tool runtime
 * - Whether a file was inspected      → evidence collector
 * - Whether a stage completed         → stage executor (steps rows)
 * - Whether review occurred           → investigation executor (planned + ran)
 * - Whether evidence supports a claim → validated evidence relationships
 * - Final explanation                 → synthesis model
 * - Whether the run is complete       → executor settlement policy
 */
export interface InvestigationOutcome {
  status: "completed" | "partial" | "failed" | "cancelled";

  review: {
    /** skipped-by-plan | ran-but-unverified | failed | completed. */
    status: "completed" | "partial" | "skipped" | "failed";
    /** Derived from the ACTUAL critique vs. synthesis destinations. */
    independence: "same-model" | "different-model" | "none" | "unknown";
    /** Stage kinds that completed with validated output. */
    completedChecks: string[];
    /** Objections the critique left unresolved (from the critique record). */
    unresolvedObjections: string[];
  };

  coverage: {
    /** Files in the prepared material inventory. */
    requestedSources: number;
    /** Evidence packets accepted + authorized tool receipts (inspected). */
    inspectedSources: number;
    inaccessibleSources: string[];
    truncatedSources: string[];
  };

  limitations: string[];
}
