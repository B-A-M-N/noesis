import type Database from "better-sqlite3";
import type {
  AcceptedBehavioralPolicy,
  DispatchRequest,
  EffortSelection,
  PortableMessage,
  ProviderAdapter,
  SubagentRoleProfile,
} from "@noesis/contracts";
import { reconstructBehavioralText, verifyAcceptedPolicy } from "@noesis/runtime";
import type { McpClientManager } from "@noesis/sources";
import { newId } from "@noesis/sources/util";
import { Repository } from "../db/repository.js";
import type { LeaseToken } from "./dispatch-attempt.js";
import { prepareRequest, dispatchPrepared } from "./prepared-request.js";
import type { FrozenChildBinding } from "./accepted-input.js";
import { parseToolArguments, resolveTurnTools, executeExternalToolCall } from "./tools.js";

export type SubagentOutcome =
  | "completed"
  | "declined"
  | "blocked"
  | "interrupted"
  | "timed_out"
  | "truncated"
  | "failed"
  | "cancelled";

export interface SubagentConfig {
  enabled: boolean;
  maxChildren: number;
  adapter: ProviderAdapter;
  connectionId: string | null;
  /** Revision captured at acceptance; children must not dispatch against a drifted connection. */
  connectionConfigRevision?: number | null;
  modelId: string;
  effortSelection: EffortSelection;
  detail: "adaptive" | "brief" | "standard" | "comprehensive";
  maxOutputTokens: number;
  /** Known context window of the child model (null = unknown; no fit refusal). */
  windowTokens?: number | null;
  allowedReadTools: string[];
  /**
   * When an explicit child model was requested but is missing, disabled,
   * unauthorized, or incompatible, set `unavailableReason` instead of silently
   * substituting the parent model (§2.2).
   */
  unavailableReason?: string;
}

export interface SubagentInvocation {
  callId: string;
  rawArgs: string;
}

export interface SubagentCallResult {
  callId: string;
  childRunId?: string;
  ok: boolean;
  outcome: SubagentOutcome;
  content: string;
  isError: boolean;
}

const MAX_TASK_CHARS = 4_000;
const MAX_CHILD_RESULT_CHARS = 32_000;

/**
 * Execute one bounded, isolated subagent call through the shared attempt
 * reservation and receipt pipeline (`dispatchModelStream`).
 *
 * - Reserves with `reserveMargin: 1` so a child can NEVER spend the parent's
 *   final synthesis slot.
 * - Creates a durable child `runs` row and durable `attempts` row under the
 *   child run with `root_run_id` attribution.
 * - Supports individual child cancellation via `registerChildAbort` while also
 *   propagating parent `AbortSignal`.
 */
export async function executeSubagentCall(params: {
  db: Database.Database;
  mcp: McpClientManager;
  parentRunId: string;
  rootRunId: string;
  chatId: string;
  branchId: string;
  projectId: string | null;
  userId: string;
  callId: string;
  rawArgs: string;
  config: SubagentConfig;
  parentSignal: AbortSignal;
  lease?: LeaseToken;
  registerChildAbort?: (childRunId: string, controller: AbortController) => () => void;
  /** Derived-content rule (§B): the child task inherits the parent round's
   * resource dependencies; the child must not dispatch if a parent-authorized
   * input was withdrawn between rounds. Required — an executor may never
   * substitute its own empty set (§review round 3). */
  parentResourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }>;
  /** The accepted child destination binding frozen at parent acceptance.
   * Required for per-transport authority re-checks (§review round 3). */
  childBinding: FrozenChildBinding;
  /** Parent job's accepted tool ceiling; the child can never exceed it. */
  parentAcceptedTools: string[];
  /** §6/§R02: the parent job's accepted grant identities. Children inherit
   * them; a fresh grant can never widen inherited authority. */
  parentAcceptedBindings?: Array<{ grantId: string; serverId: string; toolName: string; alias: string }>;
  /** §behavioral (review P1-C): the parent's accepted policy snapshot. The
   * child executes the same frozen methodology text in its system message.
   * Instructions only — this NEVER widens the child's tools, permissions,
   * provider access, or resource authority, and never carries parent
   * conversation content (isolation boundary preserved). */
  parentBehavioralPolicy?: AcceptedBehavioralPolicy;
}): Promise<SubagentCallResult> {
  const repo = new Repository(params.db);

  // §2.2: Never silently substitute the parent model when an explicit child
  // model is missing, disabled, unauthorized, or has incompatible effort.
  if (params.config.unavailableReason) {
    return {
      callId: params.callId,
      ok: false,
      outcome: "declined",
      content: `Subagent unavailable: ${params.config.unavailableReason}`,
      isError: true,
    };
  }

  // 1. Validate task arguments strictly (bounded non-empty string).
  const parsed = parseToolArguments(params.rawArgs);
  if (!parsed.ok) {
    return {
      callId: params.callId,
      ok: false,
      outcome: "declined",
      content: `Error: ${parsed.error}. Provide {"task": "..."} as valid JSON.`,
      isError: true,
    };
  }
  const rawTask = parsed.value["task"];
  const task = typeof rawTask === "string" ? rawTask.trim() : "";
  if (task.length === 0) {
    return {
      callId: params.callId,
      ok: false,
      outcome: "declined",
      content: "Error: subagent task must be a non-empty string.",
      isError: true,
    };
  }
  if (task.length > MAX_TASK_CHARS) {
    return {
      callId: params.callId,
      ok: false,
      outcome: "declined",
      content: `Error: subagent task exceeds maximum length (${MAX_TASK_CHARS} characters).`,
      isError: true,
    };
  }
  // Named role profile (§roles): resolve against the OWNER's registry from
  // live settings (subagents_json column). A role customizes the child's
  // system prompt, tool allowlist and follow-up budget — it NEVER widens
  // authority: the allowlist stays intersected with the parent's accepted
  // tool ceiling below, the child connection binding is untouched, and
  // unknown role IDs decline rather than silently falling back to the
  // anonymous child.
  let roleProfile: SubagentRoleProfile | null = null;
  const requestedRoleId = typeof parsed.value["roleId"] === "string" ? parsed.value["roleId"].trim() : "";
  if (requestedRoleId.length > 0) {
    let registry: Array<SubagentRoleProfile> = [];
    try {
      const roleRow = params.db
        .prepare("SELECT subagents_json FROM settings WHERE user_id = ?")
        .get(params.userId) as { subagents_json: string | null } | undefined;
      if (roleRow?.subagents_json) {
        const parsedSub = JSON.parse(roleRow.subagents_json) as { roles?: Array<SubagentRoleProfile> };
        registry = Array.isArray(parsedSub.roles) ? parsedSub.roles : [];
      }
    } catch {
      registry = [];
    }
    roleProfile = registry.find((r) => r.id === requestedRoleId) ?? null;
    if (!roleProfile) {
      return {
        callId: params.callId,
        ok: false,
        outcome: "declined",
        content: `Error: unknown subagent role "${requestedRoleId}". Available roles: ${registry.map((r) => r.id).join(", ") || "(none defined)"}.`,
        isError: true,
      };
    }
  }

  // Fast-path budget check before creating a child run row: reserve at least
  // 1 call for the parent's final synthesis. The atomic SQLite check inside
  // `dispatchModelStream` (`reserveMargin: 1`) remains the concurrency guard.
  const rootRow = repo.runs.getRun(params.rootRunId);
  if (rootRow) {
    const rootBudget = JSON.parse(rootRow.budget_json) as { maxModelCalls: number };
    const rootConsumed = JSON.parse(rootRow.consumed_json) as { modelCalls: number };
    if (rootConsumed.modelCalls + 2 > rootBudget.maxModelCalls) {
      return {
        callId: params.callId,
        ok: false,
        outcome: "declined",
        content: "Model-call budget reserves the final call for synthesis; no subagent can be spawned. Reconcile existing evidence and produce the final answer.",
        isError: true,
      };
    }
  }

  // 2. Authority gate BEFORE the durable child row (audit Edit 0.4.4): the
  // binding is the immutable maximum scope, so a declined start never needs
  // a runs row at all — no zombie 'running' child for lease-expiry to sweep.
  // (assertChildAuthority is declared below; hoisting the declaration above
  // the insert keeps the gate order literal: check → insert → transport.)
  const assertChildAuthority = (): { ok: true } | { ok: false; reason: string } => {
    const row = params.db
      .prepare("SELECT subagents_json FROM settings WHERE user_id = ?")
      .get(params.userId) as { subagents_json: string | null } | undefined;
    const live = row?.subagents_json
      ? (JSON.parse(row.subagents_json) as { crossProviderConsent?: boolean; maxChildren?: number })
      : {};
    if (params.childBinding.crossProvider && !live.crossProviderConsent) {
      return {
        ok: false,
        reason: "Cross-provider subagent dispatch requires explicit durable owner consent in Settings → Subagents.",
      };
    }
    if ((live.maxChildren ?? 2) < 1) {
      return { ok: false, reason: "Subagent delegation is disabled for this owner." };
    }
    return { ok: true };
  };

  const authorityAtStart = assertChildAuthority();
  if (!authorityAtStart.ok) {
    return {
      callId: params.callId,
      ok: false,
      outcome: "declined",
      content: `Subagent unavailable: ${authorityAtStart.reason}`,
      isError: true,
    };
  }

  // 2b. Behavioral integrity gate BEFORE the durable child row: a tampered
  // parent snapshot must not leave a zombie 'running' child for lease-expiry
  // to sweep — reject at the same gate stage as authority (audit Edit 1).
  let parentPolicyText: string | null = null;
  if (params.parentBehavioralPolicy) {
    const verification = verifyAcceptedPolicy(params.parentBehavioralPolicy);
    if (!verification.intact) {
      return {
        callId: params.callId,
        ok: false,
        outcome: "failed",
        content: `Subagent blocked: behavioral_policy_integrity_failed:${verification.tampered}${verification.tamperedStage ? `:${verification.tamperedStage}` : ""}`,
        isError: true,
      };
    }
    parentPolicyText = reconstructBehavioralText(params.parentBehavioralPolicy);
  }

  // 3. Create the durable child run row (inherits parent lease for crash recovery).
  const childId = newId("run");
  const nowIso = new Date().toISOString();
  const parentRow = repo.runs.getRun(params.parentRunId);
  // The child's budget row must match the dispatch loop's actual ceiling:
  // 1 initial dispatch + the role's configured follow-up rounds (the
  // anonymous child keeps its legacy single-follow-up budget). Tool reads
  // scale with the tools actually offered so intermediate rounds are not
  // starved by the accounting guard mid-chain.
  const maxFollowUpRounds = roleProfile ? roleProfile.maxToolRounds : 1;
  // Tool availability is decided by the effective allowlist: the union of
  // the parent-accepted tools and the role's additions (resolved below at
  // childTools; resolveTurnTools offers no tools when that list is empty).
  // Empty => the child runs single-dispatch with no tools offered.
  const childOffersTools =
    params.config.allowedReadTools.length > 0 || (roleProfile !== null && roleProfile.allowedReadTools.length > 0);
  const childMaxCalls = childOffersTools ? 1 + maxFollowUpRounds : 1;
  const childMaxToolReads = childOffersTools ? Math.max(2, maxFollowUpRounds * 2) : 0;

  params.db
    .prepare(
      `INSERT INTO runs (
        id, chat_id, branch_id, parent_message_id, state, state_version, work_scope,
        connection_id, model_id, budget_json, frozen_input_json, consumed_json,
        lease_owner, lease_expires_at, fencing_generation, error,
        created_at, started_at, finished_at,
        parent_run_id, root_run_id, objective, subagent_call_id
      ) VALUES (?, ?, ?, NULL, 'running', 1, 'chat', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .run(
      childId,
      params.chatId,
      params.branchId,
      params.config.connectionId,
      params.config.modelId,
      JSON.stringify({ maxModelCalls: childMaxCalls, maxToolReads: childMaxToolReads, maxWallClockMs: 120_000 }),
      JSON.stringify({
        text: task,
        // Persist the accepted child binding + parent authority with the
        // child record (§review round 3 item 1): every later transport by
        // THIS child re-checks consent/allowance against the frozen
        // binding, never against live configuration.
        subagents: {
          enabled: false,
          maxChildren: 0,
          childBindings: [params.childBinding],
          // Parent's accepted cross-provider consent: the immutable maximum
          // scope this child may exercise. Live reads may only shrink it.
          parentCrossProviderConsent: params.childBinding.crossProvider
            ? params.childBinding.consentAtAcceptance
            : undefined,
        },
        // §behavioral (review P1-C): auditable reference — the child record
        // carries the parent's FULL frozen snapshot, so the exact policy that
        // governed the child is reconstructible from the child run alone.
        behavioralPolicy: params.parentBehavioralPolicy ?? null,
      }),
      JSON.stringify({ modelCalls: 0, toolReads: 0, activeWallClockMs: 0, inputTokens: 0, outputTokens: 0 }),
      parentRow?.lease_owner ?? null,
      parentRow?.lease_expires_at ?? null,
      parentRow?.fencing_generation ?? 0,
      nowIso,
      nowIso,
      params.parentRunId,
      params.rootRunId,
      task.slice(0, 500),
      params.callId,
    );

  // Per-child AbortController linked to parent AbortSignal (allows cancelling one child without cancelling siblings).
  const childController = new AbortController();
  const onParentAbort = () => childController.abort();
  if (params.parentSignal.aborted) {
    childController.abort();
  } else {
    params.parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const unregisterAbort = params.registerChildAbort?.(childId, childController);

  const startedMs = Date.now();

  repo.runs.appendEventAuto(params.rootRunId, "subagent.started", {
    callId: params.callId,
    objective: task.slice(0, 500),
    modelId: params.config.modelId,
  });
  repo.runs.appendEventAuto(params.rootRunId, "subagent.child_run", {
    callId: params.callId,
    childRunId: childId,
    modelId: params.config.modelId,
    objective: task.slice(0, 500),
  });

  // Resolve optional child-scoped read tools (default: none; NEVER includes delegation).
  // A role profile may ADD to the accepted-at-parent allowlist, but the
  // resolution below still intersects against the parent's accepted tool
  // ceiling (`acceptedToolNames`) — the role cannot grant anything the
  // parent job did not accept (§isolation).
  const roleAllowedReadTools =
    roleProfile && roleProfile.allowedReadTools.length > 0
      ? Array.from(new Set([...params.config.allowedReadTools, ...roleProfile.allowedReadTools]))
      : params.config.allowedReadTools;
  const childTools =
    roleAllowedReadTools.length > 0
      ? resolveTurnTools(
          { db: params.db, mcp: params.mcp },
          {
            chatId: params.chatId,
            projectId: params.projectId,
            allowedToolNames: roleAllowedReadTools,
            // The child inherits the PARENT job's accepted tool ceiling:
            // a later grant cannot widen the child's authority either.
            acceptedToolNames: params.parentAcceptedTools ?? [],
            // §6/§R02: the child also inherits the parent's accepted grant
            // identities — a fresh grant covering the child's chat can never
            // widen what the parent job accepted.
            acceptedToolBindings: params.parentAcceptedBindings ?? [],
            includeExternalTools: params.parentAcceptedTools.length > 0,
            includeDelegation: false,
          },
        )
      : { tools: [], aliasMap: new Map(), rejectedTools: [] };

  try {
    // Child receives ONLY the task text + brief isolation instruction — NEVER parent transcript or credentials.
    // §behavioral: the parent's frozen policy text rides the system message
    // so the child works with the same methodology (review P1-C). It is
    // instruction-level only: no tools, permissions, or authority change.
    const childSystemParts: PortableMessage["parts"] = [
      {
        kind: "text",
        text:
          roleProfile?.systemPrompt ??
            "You are a bounded subagent executing one isolated subtask. Return concise, factual findings, evidence references if available, uncertainties and limitations.",
      },
    ];
    // Review P1 (acceptance audit): the child inherits the parent's FROZEN
    // policy — integrity was verified BEFORE the durable child row was
    // created (step 2b), so a tampered snapshot can never leave a zombie
    // 'running' row behind.
    if (parentPolicyText) childSystemParts.push({ kind: "text", text: parentPolicyText });
    const childMessages: PortableMessage[] = [
      { role: "system", parts: childSystemParts },
      { role: "user", parts: [{ kind: "text", text: task }] },
    ];

    const dispatchReq: DispatchRequest = {
      messages: childMessages,
      tools: childTools.tools,
      model: params.config.modelId,
      effortSelection: params.config.effortSelection,
      detail: params.config.detail,
      maxOutputTokens: params.config.maxOutputTokens,
    };

    // Per-transport authority re-check (§review round 3): consent may be
    // withdrawn while the child's earlier transport was in flight. The
    // follow-up MUST NOT transmit tool output to the (other) provider once
    // authority shrank. This runs immediately before every child transport.
    // First transport re-check: consent may have been withdrawn between the
    // start gate and this dispatch. The already-inserted child row goes to
    // a terminal state — never a zombie 'running' row (audit Edit 0.4.4).
    const authorityBeforeInitial = assertChildAuthority();
    if (!authorityBeforeInitial.ok) {
      params.db
        .prepare(
          `UPDATE runs SET state = 'cancelled', state_version = state_version + 1, finished_at = ?,
           error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
        )
        .run(new Date().toISOString(), `Subagent declined: ${authorityBeforeInitial.reason}`, childId);
      return {
        callId: params.callId,
        ok: false,
        outcome: "declined",
        content: `Subagent unavailable: ${authorityBeforeInitial.reason}`,
        isError: true,
      };
    }

    // Reserve with reserveMargin = 1 so the parent's final synthesis call is ALWAYS preserved.
    let res = await dispatchPrepared(params.db, prepareRequest({
      request: dispatchReq,
      executingRunId: childId,
      connectionId: params.config.connectionId,
      modelId: params.config.modelId,
      acceptedConnectionRevision: params.config.connectionConfigRevision ?? null,
      // Derived content (task text) inherits parent deps; an empty claim is
      // only valid when the parent round carried no protected content.
      resourceDeps: params.parentResourceDeps,
      windowTokens: params.config.windowTokens ?? null,
    }), {
      userId: params.userId,
      adapter: params.config.adapter,
      signal: childController.signal,
      lease: params.lease,
      reserveMargin: 1,
    });

    // Tool rounds (§roles): the child dispatches once, executes its tool
    // calls, then dispatches again — up to `1 + maxToolRounds` total model
    // dispatches. Legacy behavior = a single follow-up (maxToolRounds: 1
    // for the anonymous child); a role may configure 0–4 follow-ups. Every
    // round re-checks transport authority BEFORE dispatch, and the loop
    // stops the moment the child returns without tool calls, aborts, or
    // the budget guard fires. Tools are offered on intermediate rounds
    // only; the final round runs with `tools: []` to force a text answer.
    for (let round = 0; round < maxFollowUpRounds; round++) {
      if (!(res.ok && res.toolCalls.length > 0 && childTools.tools.length > 0) || childController.signal.aborted) {
        break;
      }
      const isFinalRound = round === maxFollowUpRounds - 1;
      const toolResults: PortableMessage[] = [];
      for (const tc of res.toolCalls) {
        const tr = await executeExternalToolCall({
          db: params.db,
          mcp: params.mcp,
          rootRunId: params.rootRunId,
          origin: "child",
          runId: childId,
          userId: params.userId,
          callId: tc.callId,
          rawName: tc.name,
          rawArgs: tc.args,
          aliasMap: childTools.aliasMap,
          signal: childController.signal,
          lease: params.lease,
        });
        toolResults.push({
          role: "tool",
          parts: [{ kind: "tool_result", callId: tr.callId, content: tr.content, isError: tr.isError }],
        });
      }
      childMessages.push({
        role: "assistant",
        parts: [
          ...(res.text ? [{ kind: "text" as const, text: res.text }] : []),
          ...res.toolCalls.map((tc) => ({
            kind: "tool_call" as const,
            id: tc.callId,
            name: tc.name,
            arguments: (() => {
              const p = parseToolArguments(tc.args);
              return p.ok ? p.value : {};
            })(),
          })),
        ],
      });
      childMessages.push(...toolResults);
      // Per-transport authority re-check before the follow-up (§review
      // round 3 item 1): the tool result is derived content and must not
      // leave for the other provider once live consent shrank. The
      // already-started request's accounting is preserved (§uncertainty) —
      // the tool result stays recorded, but no further transport occurs.
      const authorityBeforeFollowUp = assertChildAuthority();
      if (!authorityBeforeFollowUp.ok) {
        repo.runs.appendEventAuto(params.rootRunId, "subagent.note", {
          callId: params.callId,
          reason: `Child follow-up omitted: ${authorityBeforeFollowUp.reason}`,
        });
        return {
          callId: params.callId,
          ok: true,
          outcome: "blocked",
          content: [
            res.text,
            ...toolResults.map((t) => t.parts.map((p) => (p.kind === "tool_result" ? p.content : "")).join("")),
          ]
            .filter((s): s is string => typeof s === "string" && s.length > 0)
            .join("\n") ||
            `Subagent follow-up omitted: ${authorityBeforeFollowUp.reason}`,
          isError: false,
        };
      }
      // Tool results grow the follow-up round: the window fit rule must
      // see the final messages (§rounds grow). Intermediate rounds keep
      // the tools offered so the child can chain read → inspect → verify;
      // the final round forces a text answer with `tools: []`.
      res = await dispatchPrepared(params.db, prepareRequest({
        request: { ...dispatchReq, messages: childMessages, tools: isFinalRound ? [] : childTools.tools },
        executingRunId: childId,
        connectionId: params.config.connectionId,
        modelId: params.config.modelId,
        acceptedConnectionRevision: params.config.connectionConfigRevision ?? null,
        resourceDeps: params.parentResourceDeps,
        windowTokens: params.config.windowTokens ?? null,
      }), {
        userId: params.userId,
        adapter: params.config.adapter,
        signal: childController.signal,
        lease: params.lease,
        reserveMargin: 1,
      });
    }

    // Determine exact outcome without ever calling interrupted text a success.
    let outcome: SubagentOutcome;
    let childState: "completed" | "partial" | "failed" | "cancelled";
    if (res.budgetExhausted) {
      outcome = res.finishReason === "wall_clock_exceeded" ? "timed_out" : "declined";
      childState = "failed";
    } else if (res.aborted || childController.signal.aborted) {
      outcome = res.text.length > 0 ? "interrupted" : "cancelled";
      childState = "cancelled";
    } else if (!res.ok) {
      outcome = "failed";
      childState = "failed";
    } else if (res.finishReason === "length") {
      outcome = "truncated";
      childState = "partial";
    } else if (res.text.length > 0) {
      outcome = "completed";
      childState = "completed";
    } else if (res.rejectedToolCalls.length > 0) {
      // Tool-only response whose calls were all rejected by protocol
      // validation: a failed child, never an empty successful result.
      outcome = "failed";
      childState = "failed";
    } else {
      outcome = "failed";
      childState = "failed";
    }

    let ok = outcome === "completed" || outcome === "truncated";
    const boundedText = res.text.slice(0, MAX_CHILD_RESULT_CHARS);

    const saved = params.db
      .prepare(
        `UPDATE runs
         SET state = ?, state_version = state_version + 1, finished_at = ?,
             error = ?, result_excerpt = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')`,
      )
      .run(
        childState,
        new Date().toISOString(),
        ok ? null : (res.error ?? outcome),
        boundedText ? boundedText.slice(0, 4000) : null,
        childId,
      );

    // A terminal transition elsewhere wins over the local provider reply.
    if (saved.changes !== 1) {
      ok = false;
      outcome = repo.runs.getRun(childId)?.state === "cancelled" ? "cancelled" : "interrupted";
    }

    repo.runs.appendEventAuto(params.rootRunId, "subagent.result", {
      callId: params.callId,
      childRunId: childId,
      ok,
      outcome,
      excerpt: ok ? boundedText.slice(0, 2000) : null,
      usage: res.usage ?? null,
    });
    repo.runs.appendEventAuto(params.rootRunId, "subagent.finished", {
      callId: params.callId,
      childRunId: childId,
      durationMs: Date.now() - startedMs,
      ok,
      outcome,
    });

    const content = ok
      ? boundedText
      : res.budgetExhausted
        ? (res.error ?? "Model-call budget reserves the final call for synthesis; no subagent can be spawned.")
        : `Subagent ${outcome}${res.error ? `: ${res.error}` : ""}. Note this limitation in your answer.`;

    return {
      callId: params.callId,
      childRunId: childId,
      ok,
      outcome,
      content,
      isError: !ok,
    };
  } finally {
    params.parentSignal.removeEventListener("abort", onParentAbort);
    unregisterAbort?.();
  }
}
