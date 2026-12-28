/** Subagent configuration resolution (G-3): consent, budget, model and
 * tool-allowlist resolution for child runs. Extracted verbatim from
 * execute-turn.ts; re-exported there. */
import { createAdapter } from "@noesis/providers";
import type { ConnectionKind, EffortRequest, EffortSelection, ProviderAdapter } from "@noesis/contracts";
import type { Repository } from "../../db/repository.js";
import { resolveModelEffort } from "../../conversations/resolve-model-settings.js";
import type { SubagentConfig } from "../subagents.js";

interface DepsSubset {
  db: import("better-sqlite3").Database;
  vault: { decrypt(ref: string): string };
}

interface FrozenSubagentsInput {
  enabled?: boolean;
  modelRefId?: string | null;
  effort?: string | null;
  /** Named role requested for the spawn. Its modelRefId/effort, when set,
   * override the global child model/effort for THIS dispatch — and are
   * validated against the same accepted childBindings (fail closed). */
  roleId?: string;
  roleModelRefId?: string | null;
  roleEffort?: string | null;
  maxChildren?: number;
  crossProviderConsent?: boolean;
  allowedReadTools?: string[];
  childBindings?: Array<{
    modelRefId: string; connectionId: string; connectionConfigRevision: number;
    protocol: ConnectionKind; modelId: string; crossProvider: boolean; consentAtAcceptance: boolean;
  }>;
}

export function resolveSubagentConfig(params: {
  deps: DepsSubset;
  repo: Repository;
  chatId: string;
  parentAdapter: ProviderAdapter;
  parentConnectionId: string | null;
  acceptedConnectionRevision?: number | null;
  parentKind: ConnectionKind;
  parentModelId: string;
  parentEffort: EffortSelection;
  detail: "adaptive" | "brief" | "standard" | "comprehensive";
  maxOutputTokens: number;
  frozenSubagents?: FrozenSubagentsInput;
  liveCrossProviderConsent: boolean;
  delegationEnabled: boolean;
  maxChildren: number;
}): SubagentConfig {
  let adapter = params.parentAdapter;
  let connectionId = params.parentConnectionId;
  let kind: ConnectionKind = params.parentKind;
  let modelId = params.parentModelId;
  // The child dispatches against the revision accepted FOR THE CHILD. When a
  // different child connection is resolved below, its own current revision is
  // captured here; otherwise the parent's accepted revision applies (§1).
  let acceptedChildRevision = params.acceptedConnectionRevision;
  let unavailableReason: string | undefined;

  // Child destination comes ONLY from the binding frozen at acceptance (§A).
  // Live configuration may SHRINK authority (disabled/rotated/consent
  // withdrawn); it can never expand or redirect it. No live revision
  // substitution: the accepted revision must still be current at dispatch
  // (the reservation re-verifies it) — a drifted revision is a decline, not
  // a redirect to today's config.
  // A role's own model reference (when configured) takes precedence over
  // the global child model for this dispatch, but binds identically: it
  // MUST resolve against the childBindings frozen at acceptance, or the
  // dispatch declines (fail closed) — a role can never redirect the child
  // to a destination the parent job did not accept.
  const roleModelRefId = params.frozenSubagents?.roleModelRefId ?? null;
  const effectiveModelRefId = roleModelRefId ?? params.frozenSubagents?.modelRefId ?? null;
  const acceptedBinding = params.frozenSubagents?.childBindings?.find((b) => b.modelRefId === effectiveModelRefId);
  if (params.delegationEnabled && effectiveModelRefId) {
    if (!acceptedBinding) {
      unavailableReason = roleModelRefId
        ? `Role model reference "${roleModelRefId}" was not bound at acceptance; no child destination was bound.`
        : `Configured subagent model reference "${params.frozenSubagents?.modelRefId}" was not resolvable at acceptance; no child destination was bound.`;
    } else {
      // Consent may only shrink: cross-provider requires consent at acceptance AND now.
      const consentedNow = !acceptedBinding.crossProvider
        || (acceptedBinding.consentAtAcceptance && params.liveCrossProviderConsent);
      if (!consentedNow) {
        unavailableReason = "Cross-provider subagent dispatch requires explicit durable owner consent in Settings → Subagents.";
      } else {
        const childConn = params.repo.catalog.getConnection(acceptedBinding.connectionId) as Record<string, unknown> | null;
        if (!childConn || childConn["enabled"] === 0) {
          unavailableReason = "Configured subagent connection is disabled or unavailable.";
        } else {
          kind = acceptedBinding.protocol as ConnectionKind;
          const childKey = childConn["secret_ref"] ? params.deps.vault.decrypt(String(childConn["secret_ref"])) : undefined;
          adapter = createAdapter(kind, { baseUrl: String(childConn["base_url"]), apiKey: childKey }, params.chatId);
          connectionId = acceptedBinding.connectionId;
          modelId = acceptedBinding.modelId;
          acceptedChildRevision = acceptedBinding.connectionConfigRevision;
        }
      }
    }
  }

  // Independently resolve child effort against the child's own catalog capability & protocol (§2.2).
  let childEffortSelection = params.parentEffort;
  let childMaxOut = params.maxOutputTokens;
  if (params.delegationEnabled && !unavailableReason) {
    // A role's effort (when configured) overrides the global child effort;
    // it is validated against the actual child destination below — an
    // incompatible effort is a decline, never a silent fallback.
    const requestedChildEffort = (params.frozenSubagents?.roleEffort ?? params.frozenSubagents?.effort ?? params.parentEffort.requested ?? "auto") as EffortRequest;
    const childEffortRes = resolveModelEffort({
      db: params.deps.db,
      connectionId,
      modelId,
      connectionKind: kind,
      requestedEffort: requestedChildEffort,
      detail: params.detail,
      workScope: "chat",
      responseAllowance: params.maxOutputTokens,
    });
    if (!childEffortRes.ok) {
      unavailableReason = `Child model "${modelId}" cannot satisfy effort "${requestedChildEffort}": ${childEffortRes.message}`;
    } else {
      childEffortSelection = childEffortRes.selection;
      childMaxOut = childEffortRes.maxOutputTokens;
    }
  }

  return {
    enabled: params.delegationEnabled,
    maxChildren: params.maxChildren,
    adapter,
    connectionId,
    connectionConfigRevision: acceptedChildRevision,
    modelId,
    effortSelection: childEffortSelection,
    detail: params.detail,
    maxOutputTokens: childMaxOut,
    windowTokens: (() => {
      const row = params.deps.db
        .prepare("SELECT context_tokens FROM models WHERE connection_id = ? AND model_id = ?")
        .get(connectionId, modelId) as { context_tokens: number | null } | undefined;
      return row?.context_tokens ?? null;
    })(),
    allowedReadTools: params.frozenSubagents?.allowedReadTools ?? [],
    unavailableReason,
  };
}
