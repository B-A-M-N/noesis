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
  fallback: { connectionId: string; modelId: string; userId?: string | null },
): RoutedModelRef {
  const config = parseRoutingConfig(routingJson);
  const entry = config.responsibilities?.[responsibility];
  if (entry?.connectionId && entry?.modelId) {
    // Liveness includes the CONNECTION being enabled and owner-scoped
    // (P0-5): a disabled or foreign-owned destination must fall back
    // entirely, never send this turn's modelId over someone else's
    // connection or a dead one.
    // When no userId is supplied (direct resolver calls, single-operator
    // setups) owner scoping is not applied — the check only filters when
    // an owning identity is actually known.
    const live = fallback.userId == null
      ? db
          .prepare(
            `SELECT 1 FROM models m JOIN connections c ON c.id = m.connection_id
             WHERE m.connection_id = ? AND m.model_id = ? AND c.enabled != 0`,
          )
          .get(entry.connectionId, entry.modelId)
      : db
          .prepare(
            `SELECT 1 FROM models m JOIN connections c ON c.id = m.connection_id
             WHERE m.connection_id = ? AND m.model_id = ? AND c.enabled != 0
               AND (c.owner_user_id IS NULL OR c.owner_user_id = ?)`,
          )
          .get(entry.connectionId, entry.modelId, fallback.userId);
    if (live) {
      return { connectionId: entry.connectionId, modelId: entry.modelId, source: "responsibility" };
    }
  }
  return { connectionId: fallback.connectionId, modelId: fallback.modelId, source: "default" };
}
