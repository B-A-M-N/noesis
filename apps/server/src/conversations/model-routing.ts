// Model routing by responsibility (cost workstream §4): map each internal
// subtask to a configured model ref. Single responsibility: resolve the
// owner's routing table (settings.routing_json) to a concrete
// { connectionId, modelId } for one responsibility, falling back to the
// primary/default model when a responsibility is unconfigured. No consent
// bypass: every routed call still dispatches under the caller's own
// connection authorization and budget.

import type Database from "better-sqlite3";

/** The internal responsibilities that may route to a different model. */
export const ROUTING_RESPONSIBILITIES = [
  "title",
  "summarization",
  "fileClassification",
  "evidenceExtraction",
  "reasoning",
  "architecturalReview",
  "finalSynthesis",
] as const;
export type RoutingResponsibility = (typeof ROUTING_RESPONSIBILITIES)[number];

export interface RoutedModelRef {
  connectionId: string;
  modelId: string;
  /** Where the route came from (dashboard/debug). */
  source: "responsibility" | "default";
}

interface RoutingConfig {
  responsibilities?: Partial<Record<RoutingResponsibility, { connectionId: string; modelId: string }>>;
}

/** Parse the stored routing table; malformed JSON = no routing configured. */
export function parseRoutingConfig(routingJson: string | null | undefined): RoutingConfig {
  if (!routingJson) return {};
  try {
    const raw = JSON.parse(routingJson) as RoutingConfig;
    if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw;
  } catch {
    return {};
  }
}

/**
 * Resolve the model for one responsibility. `defaultConnectionId` /
 * `defaultModelId` are the caller's primary destination (the turn's
 * accepted model). A configured responsibility row wins only when BOTH IDs
 * exist and are live in the models catalog; a deleted/rerouted model falls
 * back to the default rather than blocking the run.
 */
export function routeModelForResponsibility(
  db: Database.Database,
  routingJson: string | null | undefined,
  responsibility: RoutingResponsibility,
  fallback: { connectionId: string; modelId: string },
): RoutedModelRef {
  const config = parseRoutingConfig(routingJson);
  const entry = config.responsibilities?.[responsibility];
  if (entry?.connectionId && entry?.modelId) {
    const live = db
      .prepare("SELECT 1 FROM models WHERE connection_id = ? AND model_id = ?")
      .get(entry.connectionId, entry.modelId);
    if (live) {
      return { connectionId: entry.connectionId, modelId: entry.modelId, source: "responsibility" };
    }
  }
  return { connectionId: fallback.connectionId, modelId: fallback.modelId, source: "default" };
}
