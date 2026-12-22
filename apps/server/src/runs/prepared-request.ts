/**
 * PreparedRequest — content and its dependencies constructed together (§B).
 *
 * The one construction path for every provider-bound request: chat rounds,
 * structured stages, child subagents, validation retries, comparisons and
 * continuations. A request carries the exact resource identities whose bytes
 * or authorization it depends on, so the dispatch-side reservation
 * transaction can verify live liveness at the last moment. Dependencies
 * union mechanically when requests compose (tool rounds, child objectives).
 *
 * Public invariants:
 * - `resourceDeps` is REQUIRED and typed; a caller with genuinely no
 *   protected content passes `none()` and the empty list remains verifiable
 *   at the reservation. No optional parameter, no hand-built arrays at
 *   dispatch sites, no unchecked casts.
 * - Every real model dispatch in production flows through
 *   `dispatchPrepared`, which owns the final authorization + accounting
 *   transition. Raw `dispatchModelStream` stays private to this module.
 */
import type { DispatchRequest, PortableMessage } from "@noesis/contracts";
import {
  dispatchModelStream,
  type LeaseToken,
  type AttemptUsage,
  type PendingToolCall,
  type RejectedToolCall,
  type StreamDispatchResult,
} from "./dispatch-attempt.js";
import type Database from "better-sqlite3";

export type ResourceDep = { kind: "attachment"; id: string } | { kind: "source"; id: string };

/**
 * §R13/R02: there is deliberately NO exported empty-dependency helper. A
 * caller with genuinely no protected content derives its dep list from the
 * materialization that produced the request (independence proven by
 * construction); a fabricated empty set is exactly the bypass the mutation
 * checks must catch.
 */
/** Mechanical union when composing requests (round N carries round N−1's deps). */
export function unionDeps(...sets: Array<Iterable<ResourceDep>>): ResourceDep[] {
  const seen = new Set<string>();
  const out: ResourceDep[] = [];
  for (const set of sets) {
    for (const dep of set) {
      const key = `${dep.kind}:${dep.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(dep);
      }
    }
  }
  return out;
}

export interface PreparedRequest {
  /** The exact immutable payload about to be serialized. */
  request: DispatchRequest;
  executingRunId: string;
  connectionId: string | null;
  modelId: string | null;
  /** Revision captured at acceptance. Mandatory for executable jobs. */
  acceptedConnectionRevision: number | null;
  /** Resource identities bound to THIS payload — required, possibly empty. */
  resourceDeps: ResourceDep[];
  /** Known model context window (null = unknown; no fit refusal possible). */
  windowTokens: number | null;
}

/**
 * Construct a prepared request. Callers must derive `resourceDeps` from the
 * materialization that produced `request.messages` — the builder refuses a
 * null/undefined dep list so a forgotten derivation fails at construction,
 * not silently at dispatch.
 */
export function prepareRequest(params: {
  request: DispatchRequest;
  executingRunId: string;
  connectionId: string | null;
  modelId: string | null;
  acceptedConnectionRevision: number | null;
  resourceDeps: ResourceDep[];
  windowTokens: number | null;
}): PreparedRequest {
  return { ...params };
}

/**
 * The single dispatch path: final authorization and accounting happen inside
 * `dispatchModelStream`'s reservation transaction with THIS prepared
 * request's bound identity and dependencies.
 */
export async function dispatchPrepared(
  db: Database.Database,
  prepared: PreparedRequest,
  rest: {
    userId: string;
    adapter: import("@noesis/contracts").ProviderAdapter;
    signal: AbortSignal;
    lease?: LeaseToken;
    reserveMargin?: number;
    onDelta?: (text: string) => void;
  },
): Promise<StreamDispatchResult> {
  return dispatchModelStream({
    db,
    executingRunId: prepared.executingRunId,
    userId: rest.userId,
    connectionId: prepared.connectionId,
    modelId: prepared.modelId,
    adapter: rest.adapter,
    request: prepared.request,
    signal: rest.signal,
    lease: rest.lease,
    reserveMargin: rest.reserveMargin,
    acceptedConnectionRevision: prepared.acceptedConnectionRevision,
    resourceDeps: prepared.resourceDeps,
    windowTokens: prepared.windowTokens,
    onDelta: rest.onDelta,
  });
}

/** Re-exported for type positions in executors. */
export type { LeaseToken, AttemptUsage, PendingToolCall, RejectedToolCall, StreamDispatchResult };
export type { DispatchRequest, PortableMessage };
