import type Database from "better-sqlite3";
import type { AcceptedBehavioralPolicy, ContentPart, DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import type { McpClientManager, SourceService } from "@noesis/sources";
import { estimateTokens, newId, sha256 } from "@noesis/sources/util";
import { cropRegionPng } from "../storage/images.js";
import { TEMPLATES, validateStructured, outputContract, shouldStop, verifyAcceptedPolicy, frozenPolicyTextForExecution } from "@noesis/runtime";
import type { InvestigationOutcome, PromptTemplate } from "@noesis/runtime";
import { Repository } from "../db/repository.js";
import type { BlobStore } from "../storage/blobs.js";
import type { SecretVault } from "../storage/vault.js";
import { applicableInstructionParts, selectApplicablePins, resolveFrozenSourceRefs, type FrozenAttachmentRef, type FrozenSourceRef } from "../context/assemble-turn.js";
import { DeltaCoalescer } from "./execute-turn.js";
import type { ConnectionKind } from "@noesis/contracts";
import { createAdapter } from "@noesis/providers";
import type { LeaseToken } from "./dispatch-attempt.js";
import type { RoutingResponsibility } from "../conversations/model-routing.js";
import { prepareRequest, dispatchPrepared } from "./prepared-request.js";
import { executeExternalToolCall, parseToolArguments, resolveTurnTools, type ResolvedToolEntry } from "./tools.js";
import { executeSourceToolCall, materializeSourceFiles, SOURCE_TOOL_NAMES } from "./source-tools.js";
import {
  gatherFrozenMaterial,
  validateFrozenEvidence,
  type ValidatedEvidencePacket,
} from "./evidence-store.js";
import {
  buildStageInput,
  gatherPriorBranchHistory,
  readResourceKey,
  stableResourceArgs,
  type RemoteReceipt,
} from "./investigation-plan.js";
import type { MaterialFile } from "./evidence-store.js";

/**
 * Prove that joining page segments with "\n" reproduces line-exact source
 * text: every page must end exactly where the next begins (contiguous
 * returnedLines tiling) and the peer must have chained its own nextOffset
 * through the whole set — the tool contract's own continuity statement.
 * Without that, separator semantics are unknown and segments stay separate.
 */
function terminatesAtLineBoundary(ordered: RemoteReceipt[]): boolean {
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1]!;
    const cur = ordered[i]!;
    const prevEnd =
      prev.readMeta.returnedLines != null ? prev.readMeta.requestedOffset + prev.readMeta.returnedLines : null;
    if (prev.readMeta.nextOffset !== prevEnd || cur.readMeta.requestedOffset !== prevEnd) return false;
  }
  return true;
}

/** Parse a stored canonical stable-args JSON string; malformed input yields a marker object. */
function safeParseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { __malformed: true };
  } catch {
    return { __malformed: true };
  }
}
import { renderInvestigationAnswer, formatCoverageSummary } from "./investigation-report.js";
import { resolveModelEffort } from "../conversations/resolve-model-settings.js";

export type { MaterialFile, ValidatedEvidencePacket } from "./evidence-store.js";

export interface InvestigationFrozenInput {
  text?: string;
  detail?: string;
  /** Explicitly requested document format (Write mode), frozen at acceptance. */
  writeFormat?: string | null;
  maxOutputTokens?: number | null;
  /** Connection revision captured at acceptance (C2 pre-stage recheck). */
  connectionConfigRevision?: number | null;
  liveTools?: boolean;
  sourceRefs?: FrozenSourceRef[];
  frozenSourceRefs?: FrozenSourceRef[];
  sourceScopeIds?: string[];
  sourceVersionIds?: string[];
  attachmentRefs?: FrozenAttachmentRef[];
  attachmentIds?: string[];
  /** Accepted image region selections (crop materialization for stages). */
  imageSelections?: Array<{
    selectionId: string;
    revisionId: string;
    assetId: string;
    parentAttachmentId?: string | null;
    label: string;
    note: string;
    kind: string;
    bbox: { x: number; y: number; width: number; height: number };
    blobRef: string;
    maskBlobRef: string | null;
    delivery: "crop" | "crop_and_overview" | "full";
  }>;
  /** Instruction/pin snapshot captured at acceptance (§3). */
  frozenInstructions?: Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }>;
  /** §behavioral: policy snapshot frozen at acceptance. null = legacy row
   * (core doctrine only). Every stage request receives the reconstructed
   * text exactly once, ahead of the standing instructions. */
  behavioralPolicy?: AcceptedBehavioralPolicy | null;
}

export interface RunInvestigationParams {
  db: Database.Database;
  sources: SourceService;
  blobs?: BlobStore;
  mcp?: McpClientManager;
  runId: string;
  chatId: string;
  branchId: string;
  assistantMessageId: string;
  userId: string;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  effortSelection: EffortSelection;
  workScope: "investigate" | "review" | "write";
  frozen: InvestigationFrozenInput;
  signal: AbortSignal;
  /** True when the composed signal includes the wall-clock deadline (E). */
  hasDeadline?: boolean;
  /** Revision captured at acceptance; threaded to every per-request recheck. */
  acceptedConnectionRevision?: number | null;
  lease?: LeaseToken;
  /** Responsibility routing resolver (cost workstream §4) from the turn
   * executor: maps an investigation stage to a configured model when the
   * owner's routing table names one, falling back to the turn destination. */
  routeFor?: (responsibility: RoutingResponsibility) => { connectionId: string; modelId: string; source: "responsibility" | "default" };
  /** Credential decryption for routed-stage adapters. */
  vault: SecretVault;
}

/**
 * Persisted investigation loop for non-chat work scopes (`investigate`, `review`, `write`).
 * - Executes authorized external MCP read tool rounds inside evidence-gathering stages
 *   through the shared `executeExternalToolCall` policy boundary.
 * - Unifies frozen sources, frozen text attachments, remote MCP read receipts, and
 *   prior branch conversation history.
 * - Enforces explicit output caps, detail guidance, head+tail truncation accounting,
 *   unambiguous file/excerpt attribution, coverage-gap disclosure, and fenced document publication.
 */
export async function runInvestigation(
  params: RunInvestigationParams,
): Promise<{ state?: "paused"; stopReason?: string; partial?: boolean } | undefined> {
  const {
    db, sources, blobs, mcp, runId, chatId, branchId, assistantMessageId,
    userId, connectionId, modelId, adapter, effortSelection, workScope, frozen, signal, lease,
    routeFor, vault,
  } = params;
  const hasDeadline = params.hasDeadline === true;
  const repo = new Repository(db);
  const runRow = repo.runs.getRun(runId);
  if (!runRow) return undefined;

  const budget = JSON.parse(runRow.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
  const startedAt = Date.now();

  db.prepare(
    "UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')",
  ).run(new Date().toISOString(), runId);
  repo.runs.appendEventAuto(runId, "status", { state: "running", stateVersion: repo.runs.getRun(runId)?.state_version ?? 1 });

  const chatRow = db.prepare("SELECT project_id, temporary FROM chats WHERE id = ?").get(chatId) as { project_id: string | null; temporary: number } | undefined;
  const projectId = chatRow?.project_id ?? null;

  // D: the ONE selection rule for standing instructions, shared with the
  // chat path and the context preview. The investigation renders pins ONCE,
  // in standingInstructions (its stages never see the chat path's
  // pinnedItems) — same selectApplicablePins source, same `Pinned
  // instruction:` prefix, each ID exactly once per stage request (check 9),
  // no LIMIT truncation (check 10).
  // Accepted instructions win: when the run captured a frozen snapshot at
  // acceptance, later edits/pins/removals cannot widen or rewrite the work
  // (§3). Live resolution remains only for legacy runs without a snapshot.
  const frozenInstructions = (frozen as { frozenInstructions?: Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }> | null })
    .frozenInstructions;
  // §behavioral: the base policy text is FROZEN on the accepted snapshot
  // (immutability by content). Each investigation stage receives its own
  // frozen stage policy — frozen at acceptance alongside the base, never
  // recomputed from live module definitions at dispatch (review P0).
  // Review P1 (acceptance audit): base AND every stage digest are verified
  // BEFORE any model call; a tampered snapshot aborts the run instead of
  // executing modified instructions.
  const behavioralVerification = frozen.behavioralPolicy
    ? verifyAcceptedPolicy(frozen.behavioralPolicy)
    : null;
  if (behavioralVerification && !behavioralVerification.intact) {
    throw new Error(
      `behavioral_policy_integrity_failed:${behavioralVerification.tampered}${behavioralVerification.tamperedStage ? `:${behavioralVerification.tamperedStage}` : ""}`,
    );
  }
  const behavioralPolicyText = frozen.behavioralPolicy
    ? frozenPolicyTextForExecution(frozen.behavioralPolicy)
    : null;
  const behavioralStageTexts = new Map<string, string>(
    (frozen.behavioralPolicy?.stagePolicies ?? []).map((sp) => [sp.stage, sp.text]),
  );
  const stagePolicyText = (stage: string): string | null => behavioralStageTexts.get(stage) ?? behavioralPolicyText;
  const standingInstructions: string[] = frozenInstructions
    ? [
        ...frozenInstructions.filter((i) => i.kind === "instruction").map((i) => i.text),
        ...frozenInstructions.filter((i) => i.kind === "pin").map((p) => `Pinned instruction: ${p.text}`),
      ]
    : [
        ...applicableInstructionParts(db, userId, chatId, projectId, Boolean(chatRow?.temporary)),
        ...selectApplicablePins(db, { projectId, chatId, branchId }).map((p) => `Pinned instruction: ${p.text}`),
      ];
  // H-1: shared across the primary loop and the Phase 4 follow-up loop —
  // follow-up stages must carry Write-mode format requirements too.
  const frozenWriteFormat = (frozen.writeFormat as string | null) ?? null;
  const baseStageStanding = (): string[] =>
    workScope === "write" && frozenWriteFormat ? [...standingInstructions, ...writeFormatInstructions(frozenWriteFormat)] : standingInstructions;
  // §6 selection hint mirrors ordinary chat: accepted per-turn MCP servers
  // are presented to every structured stage from the accepted snapshot.
  const selection = (frozen as { mcpSelection?: { mode: "default" | "none" | "selected"; servers?: Array<{ serverId: string }> } | null }).mcpSelection;
  if (selection?.mode === "selected" && (selection.servers?.length ?? 0) > 0) {
    const names = selection.servers!.map((s) => mcp?.listConfigs().find((c) => c.id === s.serverId)?.name ?? s.serverId);
    standingInstructions.push(
      `The user explicitly selected these MCP servers for this task: ${names.join(", ")}. Use their available approved tools when they help; do not attempt tools from any other server.`,
    );
  } else if (selection?.mode === "none") {
    standingInstructions.push("No external MCP tools are available for this task; answer from the provided material alone.");
  }

  const sourceRefs = resolveFrozenSourceRefs(db, frozen);
  const material = gatherFrozenMaterial(db, sources, blobs, sourceRefs, frozen.attachmentRefs, frozen.attachmentIds);
  // Resource dependencies for EVERY stage request (audit between): each
  // attachment/source whose bytes the prepared material carries. The
  // reservation transaction re-validates these before each dispatch, so a
  // deletion after preparation stops later requests instead of replaying
  // the prepared payload.
  const resourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }> = [
    ...((frozen.attachmentIds ?? []) as string[]).map((id: string) => ({ kind: "attachment" as const, id })),
    ...((frozen.attachmentRefs ?? []) as Array<{ attachmentId: string }>).map((r) => ({ kind: "attachment" as const, id: r.attachmentId })),
    ...sourceRefs.map((r) => ({ kind: "source" as const, id: r.sourceId })),
    // A crop suppresses parent DELIVERY, never its authorization dependency
    // (§derived): the parent attachment must stay live for the selected
    // region to remain authorized.
    ...((frozen.imageSelections ?? []) as Array<{ parentAttachmentId?: string | null }>)
      .map((sel) => sel.parentAttachmentId)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .map((id: string) => ({ kind: "attachment" as const, id })),
  ];
  const sourceMaterial = material.text;
  const hasScopedInputs = material.files.length > 0;
  // Authorized image parts for the analysis stages (audit modes): gathered
  // ONCE from the frozen attachment refs with the same rules as the chat
  // path (normalized derivative preferred, wire mime preserved). Crop-only
  // selections stay suppressed; revisions/masks were validated at
  // acceptance, so execution only reproduces exactly what was accepted.
  const stageImageParts: ContentPart[] = [];
  // Authorized image region selections: materialize the accepted crop (and
  // overview for crop_and_overview) exactly as the chat path does, so a
  // crop-only submission still delivers the selected pixels to the analysis
  // stage (§3, parity). Crop-only suppresses the whole-parent attachment.
  const frozenSelections = frozen.imageSelections;
  const cropOnlySelections = new Set<string>();
  if (frozenSelections && blobs) {
    const emittedOverviews = new Set<string>();
    for (const sel of frozenSelections) {
      const srcBytes = blobs.get(sel.blobRef);
      if (!srcBytes) continue;
      if (sel.delivery === "full" || sel.delivery === "crop_and_overview") {
        if (!emittedOverviews.has(sel.revisionId)) {
          emittedOverviews.add(sel.revisionId);
          stageImageParts.push({ kind: "text", text: `[Image overview · revision ${sel.revisionId}]` });
          stageImageParts.push({ kind: "image", data: Buffer.from(srcBytes).toString("base64"), mediaType: "image/png" });
        }
      }
      if (sel.delivery !== "full") {
        const maskBytes = sel.maskBlobRef ? blobs.get(sel.maskBlobRef) : null;
        const cropped = await cropRegionPng(srcBytes, sel.bbox, maskBytes);
        const labelText = sel.note
          ? `[Selected region ${sel.label} (${cropped.box.x},${cropped.box.y} ${cropped.box.width}x${cropped.box.height}): ${sel.note}]`
          : `[Selected region ${sel.label} (${cropped.box.x},${cropped.box.y} ${cropped.box.width}x${cropped.box.height})]`;
        stageImageParts.push({ kind: "text", text: labelText });
        stageImageParts.push({ kind: "image", data: cropped.png.toString("base64"), mediaType: "image/png" });
        if (sel.delivery === "crop") cropOnlySelections.add(sel.parentAttachmentId ?? sel.revisionId);
      }
    }
  }

  for (const att of (frozen.attachmentRefs ?? []) as Array<{ attachmentId: string; blobRef: string | null; normalizedBlobRef: string | null; mimeType: string | null; filename: string }>) {
    // Deleted attachments must not ride frozen refs into stage wires (§2).
    if (!db.prepare("SELECT 1 FROM attachments WHERE id = ?").get(att.attachmentId)) {
      throw new Error(`Attachment ${att.attachmentId} (${att.filename}) is unavailable or revoked`);
    }
    // Crop-only delivery: the accepted plan sends the selected region, not
    // the whole parent image.
    if (cropOnlySelections.has(att.attachmentId)) continue;
    if (!att.mimeType?.startsWith("image/") || !blobs) continue;
    const targetRef = att.normalizedBlobRef ?? att.blobRef;
    if (!targetRef) continue;
    const raw = blobs.get(targetRef);
    if (!raw || raw.byteLength === 0) continue;
    stageImageParts.push({
      kind: "image",
      data: Buffer.from(raw).toString("base64"),
      mediaType: att.normalizedBlobRef && att.normalizedBlobRef !== att.blobRef ? "image/png" : att.mimeType,
    });
  }
  if (!frozen.attachmentRefs?.length) {
    for (const attId of (frozen.attachmentIds ?? []) as string[]) {
      const row = db
        .prepare("SELECT blob_ref, normalized_blob_ref, mime_type FROM attachments WHERE id = ?")
        .get(attId) as { blob_ref: string | null; normalized_blob_ref: string | null; mime_type: string | null } | undefined;
      if (!row) {
        throw new Error(`Attachment ${attId} is unavailable or revoked`);
      }
      if (!row?.mime_type?.startsWith("image/") || !blobs) continue;
      const targetRef = row.normalized_blob_ref ?? row.blob_ref;
      if (!targetRef) continue;
      const raw = blobs.get(targetRef);
      if (!raw || raw.byteLength === 0) continue;
      stageImageParts.push({
        kind: "image",
        data: Buffer.from(raw).toString("base64"),
        mediaType: row.normalized_blob_ref && row.normalized_blob_ref !== row.blob_ref ? "image/png" : row.mime_type,
      });
    }
  }
  const question = frozen.text ?? "";
  // Known model context window for the final-payload fit rule (null when
  // the model has no recorded context size — no refusal is then possible).
  let windowTokens: number | null = null;
  const priorHistory = gatherPriorBranchHistory(repo, branchId, runRow.parent_message_id, assistantMessageId);
  const effectiveDetail = (frozen.detail as "adaptive" | "brief" | "standard" | "comprehensive" | undefined) ?? "standard";
  const defaultDetailCap =
    effectiveDetail === "brief" ? 1024 : effectiveDetail === "standard" ? 2048 : 4096;
  // ONE output policy (audit effort): the resolved selection wins over the
  // silent detail-cap fallback when the user did not pin an explicit value.
  // wireMaxOutputTokens (visible target + reasoning) is the total stage
  // output budget so elevated effort expands stage answers; legacy frozen
  // rows without the field fall back to the visible target.
  const resolvedStageResponseTokens = effortSelection.responseTokens ?? null;
  const stageMaxOutputTokens =
    frozen.maxOutputTokens ??
    effortSelection.wireMaxOutputTokens ??
    resolvedStageResponseTokens ??
    defaultDetailCap;

  // §review round 3 item 2: structured stages obey the SAME accepted
  // ceiling as ordinary chat. The accepted selection was frozen at
  // acceptance (possibly explicitly empty); a grant issued after
  // acceptance can never widen a running structured job, and a legacy
  // row without the field fails closed per call (null → empty offered
  // set with resubmission advice).
  const acceptedToolCeiling: string[] | null = (() => {
    const raw = (frozen as { acceptedTools?: unknown }).acceptedTools;
    return Array.isArray(raw) ? (raw as string[]) : null;
  })();
  // §R02: accepted grant identities (null = legacy row; fail closed).
  const acceptedBindings: Array<{ grantId: string; serverId: string; toolName: string; alias: string }> | null = (() => {
    const raw = (frozen as { acceptedToolBindings?: unknown }).acceptedToolBindings;
    return Array.isArray(raw)
      ? (raw as Array<{ grantId: string; serverId: string; toolName: string; alias: string }>)
      : null;
  })();
  // Built-in source tools (audit Edit 1.2): offered to structured scopes
  // whenever frozen source refs exist — investigation previously hid the
  // entire indexing capability behind a 12k-char slice. Charged against
  // maxToolReads; their receipts join `remoteReceipts` so evidence
  // validation covers exactly the lines the tool returned.
  const investigationSourceFiles = sourceRefs.length > 0
    ? materializeSourceFiles(sources, sourceRefs)
    : [];
  const sourceToolFiles: MaterialFile[] = [...material.files, ...investigationSourceFiles];
  const turnTools = mcp
    ? resolveTurnTools(
        { db, mcp },
        {
          chatId,
          projectId,
          includeDelegation: false,
          includeExternalTools: frozen.liveTools !== false,
          acceptedToolNames: acceptedToolCeiling ?? [],
          acceptedToolBindings: acceptedBindings ?? [],
          sourceContext:
            sourceRefs.length > 0
              ? { db, sources, sourceRefs }
              : null,
        },
      )
    : { tools: [], aliasMap: new Map<string, ResolvedToolEntry>(), rejectedTools: [] };

  const remoteReceipts: RemoteReceipt[] = [];
  const inaccessibleSources: string[] = [];
  const coverageLimits: string[] = [];
  let evidenceJson: string[] = [];
  let evidencePackets: ValidatedEvidencePacket[] = [];
  // §5: source-dependence facts derived from validated results — did the run
  // depend on source evidence, did every proposal fail, and did anything
  // actually survive validation.
  let sourceDependent = false;
  let allProposalsRejected = false;
  let acceptedEvidenceCount = 0;
  // Phase 3: executor-owned outcome inputs (see the outcome block below).
  let validatedRejectedCount = 0;
  // Actual critique destination captured at the critique stage — the basis
  // for the independence disclosure (never the model's self-report).
  let routedCritiqueIdentity: { connectionId: string; modelId: string } | null = null;
  let comparisonJson: string | null = null;
  let critiqueJson: string | null = null;
  let frameJson: string | null = null;
  let synthesisRaw: string | null = null;
  let editsRaw: string | null = null;
  // Audit Edit 1.3.1: the checks stage's discriminating checks, fed to the
  // evidence stage and checkpointed like every other intermediate output.
  let checksJson: string | null = null;
  let consecutiveNoProgress = 0;
  let lastEvidenceCount = 0;
  let partial = false;
  let stopReason: string | null = null;
  // §3.3: track omissions per authoritative stage, not latched across the run.
  // A short planning summary (frame/checks windows) is not missing material when
  // the evidence stage saw the full file.
  const stageWindows: Partial<Record<PromptTemplate["stage"], boolean>> = {};
  if (material.truncated) {
    stageWindows.frame = true;
    stageWindows.checks = true;
    stageWindows.evidence = true;
    stageWindows.edits = true;
  }

  // Scope-aware stage plans (audit Edit 1.3.3): investigate previously
  // never ran critique (synthesis always received critique: "") and review
  // never synthesized (raw CritiqueOutput JSON reached the user). The
  // expensive adversarial critique stage engages when the resolved effort
  // is high/max or detail is comprehensive.
  const deepAnalysis = effortSelection.effective === "high" || effortSelection.effective === "max" || effectiveDetail === "comprehensive";
  const stages: PromptTemplate["stage"][] =
    workScope === "review"
      ? ["frame", "evidence", "critique", "synthesis"]
      : workScope === "write"
        ? ["frame", "evidence", "comparison", "synthesis", "edits"]
        : ["frame", "checks", "evidence", "comparison", ...(deepAnalysis ? (["critique"] as const) : []), "synthesis"];

  // Stage → routing responsibility (cost workstream §4). Only stages with a
  // distinct cost/quality profile route; plumbing stages keep the turn's
  // destination. Review maps critique→architecturalReview; synthesis stages
  // map to finalSynthesis in every scope.
  const stageResponsibility = (stage: PromptTemplate["stage"]): RoutingResponsibility | null => {
    if (stage === "critique") return "architecturalReview";
    if (stage === "synthesis") return "finalSynthesis";
    return null;
  };
  // Per-stage model override, resolved once per stage inside the loop:
  // routed stages get their own destination+adapter; null routing entries
  // fall back to the turn destination (the default `routeFor` behavior).
  const stageModel = (stage: PromptTemplate["stage"]): { connectionId: string; modelId: string } | null => {
    if (!routeFor) return null;
    const responsibility = stageResponsibility(stage);
    if (!responsibility) return null;
    const routed = routeFor(responsibility);
    return routed.source === "responsibility" ? { connectionId: routed.connectionId, modelId: routed.modelId } : null;
  };

  // C2: the connection must remain enabled and unmodified since acceptance —
  // checked before the first stage and again before every subsequent stage,
  // exactly like the execute-turn round loop. A disabled or reconfigured
  // connection never receives further I/O; the run settles partial.
  const acceptedRevision = frozen.connectionConfigRevision as number | undefined;
  const connectionUsable = (): string | null => {
    const conn = repo.catalog.getConnection(connectionId!) as Record<string, unknown> | null;
    if (!conn) return "Connection removed after this turn was accepted";
    if (conn["enabled"] === 0) return "Connection was disabled after this turn was accepted";
    if (
      acceptedRevision != null &&
      repo.catalog.getConnectionRevision(connectionId!) != null &&
      repo.catalog.getConnectionRevision(connectionId!) !== acceptedRevision
    ) {
      return "Connection was reconfigured after this turn was accepted; reload the composer and resend";
    }
    return null;
  };

  // Essential-context refusal for structured analysis (§3, parity): with a
  // KNOWN window, the mandatory per-stage material (standing instructions,
  // question, scoped sources/files, output reserve) must fit before ANY
  // provider request. Otherwise the run fails with exactly what cannot fit
  // and zero outbound calls, instead of silently evicting accepted content.
  {
    const modelRow = connectionId
      ? db
          .prepare("SELECT context_tokens FROM models WHERE connection_id = ? AND model_id = ?")
          .get(connectionId, modelId) as { context_tokens: number | null } | undefined
      : undefined;
    // Known model window (hoisted so the per-stage final-payload fit rule
    // can use it; null = unknown window, no refusal).
    windowTokens = modelRow?.context_tokens ?? null;
    if (windowTokens != null) {
      const fixed =
        estimateTokens(standingInstructions.join("\n")) +
        estimateTokens(question) +
        estimateTokens(sourceMaterial) +
        (resolvedStageResponseTokens ?? defaultDetailCap);
      if (fixed > windowTokens) {
        throw new Error(
          `Essential context exceeds the model window: required ~${fixed} tokens, available ${windowTokens}` +
            ` (instructions ~${estimateTokens(standingInstructions.join("\n"))}, sources+files ~${estimateTokens(sourceMaterial)}, output reserve ${resolvedStageResponseTokens ?? defaultDetailCap}).` +
            ` Narrow the pinned instructions or attached material before sending.`,
        );
      }
    }
  }

  // §R06: durable pause + steering. Checkpoint state (next stage index,
  // consumed budget, active elapsed ms) is written under the lease at the
  // safe boundary BEFORE any pause release; resume revalidates through the
  // normal claim path and continues from next_stage_index.
  const runControl = {
    read: () => db.prepare("SELECT * FROM run_control WHERE run_id = ?").get(runId) as
      | { paused: number; next_stage_index: number; active_elapsed_ms: number; command_seq: number; checkpoint_json: string | null }
      | undefined,
    // P0-6: the checkpoint serializes EVERY intermediate stage output, not
    // just counters — resuming previously restarted at next_stage_index
    // with frame/evidence/comparison/critique/synthesis wiped to empty,
    // so a resumed run re-derived nothing and contradicted its own prior
    // stages. The fields mirror the loop's mutable state exactly.
    checkpoint: (nextStage: number, activeMs: number) => {
      const consumedNow = JSON.parse(repo.runs.getRun(runId)?.consumed_json ?? "{}") as { modelCalls?: number };
      const payload = {
        consumedModelCalls: consumedNow.modelCalls ?? 0,
        stagesCompleted: nextStage,
        frameJson,
        evidenceJson,
        evidencePackets,
        remoteReceipts,
        comparisonJson,
        critiqueJson,
        synthesisRaw,
        editsRaw,
        checksJson,
        inaccessibleSources,
        coverageLimits,
        stageWindows,
        sourceDependent,
        allProposalsRejected,
        acceptedEvidenceCount,
        consecutiveNoProgress,
        lastEvidenceCount,
        standingInstructions,
        partial,
        stopReason,
      };
      db.prepare(
        `INSERT INTO run_control (run_id, paused, next_stage_index, active_elapsed_ms, command_seq, checkpoint_json, updated_at)
         VALUES (?, 1, ?, ?, 0, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET paused = 1, next_stage_index = excluded.next_stage_index,
           active_elapsed_ms = excluded.active_elapsed_ms, checkpoint_json = excluded.checkpoint_json, updated_at = excluded.updated_at`,
      ).run(
        runId,
        nextStage,
        activeMs,
        JSON.stringify(payload),
        new Date().toISOString(),
      );
    },
  };
  // P0-6 resume hydration: restore every checkpointed field before the
  // loop. Older checkpoints (counters only) hydrate to safe defaults —
  // identical to the previous behaviour for those rows.
  {
    const savedCtrl = runControl.read();
    if (savedCtrl?.checkpoint_json) {
      try {
        const saved = JSON.parse(savedCtrl.checkpoint_json) as Record<string, unknown>;
        if (typeof saved["frameJson"] === "string") frameJson = saved["frameJson"];
        if (Array.isArray(saved["evidenceJson"])) evidenceJson = saved["evidenceJson"] as string[];
        if (Array.isArray(saved["evidencePackets"])) evidencePackets = saved["evidencePackets"] as ValidatedEvidencePacket[];
        if (Array.isArray(saved["remoteReceipts"])) (remoteReceipts as unknown[]).push(...(saved["remoteReceipts"] as RemoteReceipt[]));
        if (Array.isArray(saved["inaccessibleSources"])) (inaccessibleSources as unknown[]).push(...(saved["inaccessibleSources"] as string[]));
        if (Array.isArray(saved["coverageLimits"])) (coverageLimits as unknown[]).push(...(saved["coverageLimits"] as string[]));
        if (typeof saved["comparisonJson"] === "string") comparisonJson = saved["comparisonJson"];
        if (typeof saved["critiqueJson"] === "string") critiqueJson = saved["critiqueJson"];
        if (typeof saved["checksJson"] === "string") checksJson = saved["checksJson"];
        if (typeof saved["synthesisRaw"] === "string") synthesisRaw = saved["synthesisRaw"];
        if (typeof saved["editsRaw"] === "string") editsRaw = saved["editsRaw"];
        if (typeof saved["sourceDependent"] === "boolean") sourceDependent = saved["sourceDependent"];
        if (typeof saved["allProposalsRejected"] === "boolean") allProposalsRejected = saved["allProposalsRejected"];
        if (typeof saved["acceptedEvidenceCount"] === "number") acceptedEvidenceCount = saved["acceptedEvidenceCount"];
        if (typeof saved["consecutiveNoProgress"] === "number") consecutiveNoProgress = saved["consecutiveNoProgress"];
        if (typeof saved["lastEvidenceCount"] === "number") lastEvidenceCount = saved["lastEvidenceCount"];
        if (saved["stageWindows"] != null && typeof saved["stageWindows"] === "object") Object.assign(stageWindows, saved["stageWindows"]);
        // Replace, not append: the pre-loop population (lines above) already
        // holds the frozen instructions; appending would double them on every
        // pause/resume cycle (exponentially on repeated pauses).
        if (Array.isArray(saved["standingInstructions"]))
          standingInstructions.splice(0, standingInstructions.length, ...(saved["standingInstructions"] as string[]));
        if (typeof saved["partial"] === "boolean") partial = saved["partial"];
        if (typeof saved["stopReason"] === "string") stopReason = saved["stopReason"];
      } catch {
        // Corrupt checkpoint: fall back to the pre-P0-6 behaviour (restart
        // from next_stage_index with empty state) rather than fail the run.
      }
    }
  }
  // P0-6 active-time: the wall-clock budget counts ACTIVE time only —
  // time spent paused must not silently consume the budget. On resume the
  // stored active_elapsed_ms is added to this executor's own clock.
  const priorActiveMs = runControl.read()?.active_elapsed_ms ?? 0;
  const startIndex = runControl.read()?.next_stage_index ?? 0;
  for (let stageIdx = startIndex; stageIdx < stages.length; stageIdx++) {
    const stage = stages[stageIdx]!;
    const current = repo.runs.getRun(runId);
    if (!current || current.state === "cancelled" || signal.aborted) {
      stopReason = "cancelled";
      break;
    }
    // Pause honored ONLY at this safe boundary: no in-flight request exists,
    // the previous stage's outputs are durable. Checkpoint first, then flip
    // the run to paused so the UI and the worker stop scheduling.
    if (runControl.read()?.paused) {
      runControl.checkpoint(stageIdx, priorActiveMs + (Date.now() - startedAt));
      db.prepare(
        `UPDATE runs SET state = 'paused', state_version = state_version + 1, error = NULL,
         lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND state IN ('running','queued')`,
      ).run(runId);
      repo.runs.appendEventAuto(runId, "status", { state: "paused", stateVersion: repo.runs.getRun(runId)?.state_version ?? 1 });
      // The lease is released HERE so the resumed (queued) run is claimable
      // immediately; no further dispatch happens from this executor.
      return { state: "paused", stopReason: "paused at a safe stage boundary; resume continues from its checkpoint", partial: false };
    }
    // Steering: apply every pending command exactly once at the next eligible
    // stage. Applied commands are marked; a duplicate command ID cannot be
    // inserted twice (PK), so replay is deduplicated at the route.
    {
      const pending = db
        .prepare("SELECT id, payload_json FROM run_commands WHERE run_id = ? AND applied = 0 ORDER BY seq")
        .all(runId) as Array<{ id: string; payload_json: string }>;
      for (const cmd of pending) {
        const steerText = (JSON.parse(cmd.payload_json) as { text: string }).text;
        standingInstructions.push(`steering (${cmd.id}): ${steerText}`);
        db.prepare("UPDATE run_commands SET applied = 1 WHERE id = ?").run(cmd.id);
      }
    }
    const connRejection = connectionUsable();
    if (connRejection) {
      stopReason = connRejection;
      partial = true;
      break;
    }
    const consumed = JSON.parse(current.consumed_json) as { modelCalls: number; toolReads: number; activeWallClockMs: number; inputTokens: number; outputTokens: number };
    const elapsed = priorActiveMs + (Date.now() - startedAt);
    // Real open-question accounting (§E): the frame stage's structured
    // output separates user statements, assumptions and hypotheticals; the
    // focused question plus explicit unresolved assumptions are the open
    // questions that later checks can actually change. A constant 1 could
    // both stop useful investigations early and overclaim progress.
    let openQuestionCount = 1;
    if (frameJson) {
      try {
        const frame = JSON.parse(frameJson) as { focusedQuestion?: string | null; workingAssumptions?: string[]; hypotheticals?: string[] };
        openQuestionCount =
          (frame.focusedQuestion ? 1 : 0) + (frame.workingAssumptions?.length ?? 0);
      } catch {
        openQuestionCount = 1;
      }
    }
    // Stop conditions (audit Edit 1.3.2): budget/no-progress/cancellation
    // stop the run. "All discriminating checks resolved" does NOT skip the
    // remaining mandatory stages (critique/synthesis of gathered evidence)
    // — it only suppresses further EVIDENCE CYCLES below. The resolved
    // reason rides the same shouldStop call so the semantics stay in one
    // place.
    const limitCheck = shouldStop({
      consecutiveNoProgressCycles: consecutiveNoProgress,
      openQuestions: openQuestionCount,
      answeredQuestions: evidenceJson.length > 0 ? 1 : 0,
      budgetRemaining: { modelCalls: budget.maxModelCalls - consumed.modelCalls, toolReads: budget.maxToolReads - consumed.toolReads },
      cancelled: false,
    });
    if (limitCheck.stop && limitCheck.reason !== "all discriminating checks resolved") {
      stopReason = limitCheck.reason;
      partial = true;
      break;
    }
    if (elapsed >= budget.maxWallClockMs) {
      stopReason = "active wall time limit reached";
      partial = true;
      break;
    }

    const template = TEMPLATES[stage];
    // Phase 6 (reviewer §5.2): the frozen writeFormat shapes the DELIVERABLE
    // but never reached the stage prompts — design/decision-record/brief/
    // exact-edits all ran identical generic instructions. Format-specific
    // requirements ride as standing instructions so the required structure
    // is stated to the model, not inferred after the fact.
    const stageStanding = baseStageStanding();
    const allowToolsOnStage = stage === "frame" || stage === "checks" || stage === "evidence";
    const stageTools = allowToolsOnStage ? turnTools.tools : [];

    // Per-stage routing (cost workstream §4): a routed stage dispatches on
    // its configured destination with an adapter built for THAT connection
    // (credential decrypted through the same vault path as the turn's own
    // adapter); unrouted stages use the turn's accepted destination.
    // A routed connection that is missing or disabled falls back to the
    // turn adapter — routing never blocks a run.
    // P0-5: routed-stage resolution is ATOMIC — when the routed connection
    // is missing or disabled, ALL stage parameters fall back together to
    // the turn's primary values. The previous code mixed the routed
    // modelId with the PRIMARY connection's adapter, accepted-revision,
    // effort and context window: a request the destination could not
    // honour. When routed, the adapter, revision, effort and window are
    // re-resolved for the ROUTED destination itself.
    const routedStage = stageModel(stage);
    const stageConn = routedStage
      ? (repo.catalog.getConnection(routedStage.connectionId) as Record<string, unknown> | null)
      : null;
    const routedActive = routedStage != null && stageConn != null && stageConn["enabled"] !== 0;
    const stageConnectionId = routedActive ? routedStage!.connectionId : connectionId!;
    const stageModelId = routedActive ? routedStage!.modelId : modelId!;
    const stageAdapter = routedActive
      ? (() => {
          const stageBaseUrl = String(stageConn!["base_url"]);
          const stageKind = stageConn!["kind"] as ConnectionKind;
          const stageApiKey = stageConn!["secret_ref"] ? vault.decrypt(String(stageConn!["secret_ref"])) : undefined;
          return createAdapter(stageKind, { baseUrl: stageBaseUrl, apiKey: stageApiKey }, chatId);
        })()
      : adapter;
    const stageRevision = routedActive ? repo.catalog.getConnectionRevision(stageConnectionId) : acceptedRevision;
    // The routed destination gets its OWN effort and window, never the
    // primary turn's: an incompatible wire effort param (e.g. Anthropic
    // thinking budget sent to a Chat Completions endpoint) or a huge
    // primary context window inherited by an uncatalogued smaller routed
    // model would produce requests the destination cannot honour. If the
    // routed model cannot resolve effort at all, fall back to the primary
    // selection (routing never blocks a run).
    let stageEffort = effortSelection;
    if (routedActive) {
      const stageEffortRes = resolveModelEffort({
        db,
        connectionId: stageConnectionId,
        modelId: stageModelId,
        connectionKind: stageConn!["kind"] as ConnectionKind,
        detail: effectiveDetail,
        workScope,
        responseAllowance: stageMaxOutputTokens,
      });
      if (stageEffortRes.ok) stageEffort = stageEffortRes.selection;
    }
    const stageWindow = routedActive
      ? (db.prepare("SELECT context_tokens FROM models WHERE connection_id = ? AND model_id = ?").get(stageConnectionId, stageModelId) as
          | { context_tokens: number | null }
          | undefined)?.context_tokens ?? null
      : windowTokens;
    // Reviewer §3.2: the planner previously sized stages to fixed 32k/48k
    // fallbacks because the known model window was never forwarded. Build
    // the stage input AFTER routing resolution with the REAL per-stage
    // window and output reserve, so material fills the destination window
    // and the final-payload fit rule sees the same numbers the planner used.
    const built = buildStageInput(stage, {
      question,
      priorHistory,
      sourceMaterial,
      frameJson,
      checksJson,
      evidencePackets,
      comparisonJson,
      critiqueJson,
      synthesisRaw,
      remoteReceipts,
      sourceToolFiles,
      windowTokens: stageWindow,
      maxOutputTokens: stageMaxOutputTokens,
    });
    // Preserve a previously-set truncation flag: `built.truncated` is this
    // stage's coarse slice flag only — overwriting with it (old behavior)
    // could erase an earlier per-file clipping warning from the coverage
    // record (reviewer §3.2).
    stageWindows[stage] = Boolean(stageWindows[stage] || built.truncated);
    const input = built.input;
    const stepId = newId("step");
    const orderIndex = stages.indexOf(stage);
    db.prepare(
      "INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)",
    ).run(stepId, runId, orderIndex, stage, sha256(JSON.stringify(input)).slice(0, 32), new Date().toISOString());
    // Stage lifecycle events (audit P1-2): clients see progress at every
    // stage boundary instead of silence. Live token streaming rides ONLY
    // the synthesis stage — the terminal narrative — via a per-stage
    // coalescer; on lease loss its buffer is DISCARDED (never flushed into
    // a run the new owner now controls), mirroring execute-turn P0-1.
    repo.runs.appendEventAuto(runId, "stage.started", { stage, orderIndex: stages.indexOf(stage) + 1, totalStages: stages.length });
    // Investigation stages produce no chat-message rows. Synthesis streaming
    // rides `stage.delta` — a stage-tagged channel reserved for internal
    // work-in-progress, NOT `response.delta`, which is the public
    // displayable-answer channel (reviewer §2.2: raw structured JSON must
    // never flow to consumers that render response deltas as user text).
    // The reconciled answer is published once via finalizeRunFenced.
    const stageCoalescer = stage === "synthesis"
      ? new DeltaCoalescer(runId, stage, (rid, type, payload) => {
          if (type === "response.delta") {
            repo.runs.appendEventAuto(rid, "stage.delta", { stage, text: (payload as { text: string }).text });
            return;
          }
          repo.runs.appendEventAuto(rid, type, payload);
        })
      : null;
    // Lease loss mid-stage: discard immediately on the abort signal (same
    // rationale as execute-turn) AND on the result — the coalescer timer must
    // never flush stale synthesis text into the run the new owner owns.
    const onLeaseLostAbort = () => {
      if (signal.reason === "lease_lost") stageCoalescer?.discard();
    };
    signal.addEventListener("abort", onLeaseLostAbort, { once: true });
    const result = await runStage({
      db,
      mcp,
      runId,
      userId,
      chatId,
      standingInstructions: stageStanding,
      behavioralPolicyText: stagePolicyText(stage),
      connectionId: stageConnectionId,
      modelId: stageModelId,
      adapter: stageAdapter,
      effortSelection: stageEffort,
      detail: effectiveDetail,
      maxOutputTokens: stageMaxOutputTokens,
      tools: stageTools,
      aliasMap: allowToolsOnStage ? turnTools.aliasMap : new Map(),
      remoteReceipts,
      template,
      input,
      stage,
      signal,
      lease,
      acceptedConnectionRevision: stageRevision,
      imageParts: stageImageParts,
      stageWindowTokens: stageWindow,
      resourceDeps,
      onDelta: stageCoalescer ? (text) => stageCoalescer.push(text) : undefined,
    });
    signal.removeEventListener("abort", onLeaseLostAbort);

    if (result.leaseLost) {
      if (stageCoalescer) stageCoalescer.discard();
      return undefined;
    }
    stageCoalescer?.close();
    repo.runs.appendEventAuto(runId, "stage.completed", { stage, ok: result.ok });

    // Rejected provider tool calls are a safe, bounded limitation to record:
    // the stage cannot treat them as evidence and the run keeps partial state.
    if (result.rejectedToolCalls && result.rejectedToolCalls.length > 0) {
      repo.runs.appendEventAuto(runId, "activity", {
        summary: `${stage}: provider tool call rejected by protocol validation`,
        detail: { stage, reasons: result.rejectedToolCalls.slice(0, 5) },
      });
    }

    db.prepare("UPDATE steps SET status = ?, result_digest = ? WHERE id = ?").run(
      result.ok ? "complete" : "unverified",
      result.ok ? sha256(result.raw).slice(0, 32) : null,
      stepId,
    );

    if (!result.ok) {
      partial = true;
      repo.runs.appendEventAuto(runId, "activity", { summary: `${stage}: output unverified (malformed)`, detail: { stage } });
      continue;
    }

    switch (stage) {
      case "frame":
        frameJson = result.raw;
        break;
      case "checks":
        // Audit Edit 1.3.1: the checks stage output was previously DISCARDED
        // (no case here) — a full model call whose discriminating checks
        // never reached the evidence stage. Persisted and passed to
        // evidence below via buildStageInput.
        checksJson = result.raw;
        break;
      case "evidence": {
        // §4.3: group receipt pages by full resource identity (source/version/
        // peer/tool/stable-args) and merge only PROVEN pagination chains whose
        // separator semantics are known. Contiguous offsets tile a chain, but
        // tiling alone does NOT prove that concatenating page contents
        // reproduces the source: tools that omit line terminators make a
        // direct join invent a line that never existed. Without contract proof
        // of exact continuity and separator semantics, the original segments
        // stay separate — a quote must match within one returned segment, and
        // an excerpt unique to a later page still validates. Distinct peers,
        // tools, refs or overlapping/gapped chains never corroborate.
        const mergeChainedReceipts = (receipts: RemoteReceipt[]): RemoteReceipt[] => {
          const groups = new Map<string, RemoteReceipt[]>();
          for (const r of receipts) {
            const key = readResourceKey({
              sourceId: r.sourceId,
              versionId: r.versionId,
              serverId: r.readMeta.serverId,
              toolName: r.readMeta.toolName,
              args: safeParseArgs(r.readMeta.resourceArgsKey),
            });
            const list = groups.get(key) ?? [];
            list.push(r);
            groups.set(key, list);
          }
          const merged: RemoteReceipt[] = [];
          for (const [, list] of groups) {
            if (list.length === 1) {
              merged.push(list[0]!);
              continue;
            }
            // Only a line-oriented read can justify adding a line break.
            // Keep individual pages available for exact single-page quotes.
            if (list.some((r) => r.readMeta.nonLineOffset || r.readMeta.hostTruncated)) {
              merged.push({ ...list[0]!, segments: list.map((r) => r.content) });
              continue;
            }
            const ordered = [...list].sort((a, b) => a.readMeta.requestedOffset - b.readMeta.requestedOffset);
            let tiled = true;
            for (let i = 1; i < ordered.length; i++) {
              const prev = ordered[i - 1]!;
              const cur = ordered[i]!;
              const prevEnd =
                prev.readMeta.returnedLines != null ? prev.readMeta.requestedOffset + prev.readMeta.returnedLines : null;
              if (prevEnd == null || cur.readMeta.requestedOffset !== prevEnd) {
                tiled = false;
                break;
              }
            }
            // Same execution = same run-stage receipt stream (already run-scoped)
            // plus a provable contiguous read chain AND known separator
            // semantics (every page declares returnedLines; the join boundary
            // is a line boundary the peer proved by chaining nextOffset).
            const allLinesKnown = ordered.every((r) => r.readMeta.returnedLines != null);
            if (tiled && allLinesKnown && ordered.length > 1 && terminatesAtLineBoundary(ordered)) {
              const first = ordered[0]!;
              const last = ordered[ordered.length - 1]!;
              merged.push({
                ...first,
                content: ordered.map((r, i) =>
                  i > 0 && !ordered[i - 1]!.content.endsWith("\n") ? "\n" + r.content : r.content,
                ).join(""),
                readMeta: {
                  ...first.readMeta,
                  peerTruncated: last.readMeta.peerTruncated,
                  hostTruncated: last.readMeta.hostTruncated,
                  nextOffset: last.readMeta.nextOffset,
                  returnedLines:
                    first.readMeta.returnedLines != null && last.readMeta.returnedLines != null
                      ? last.readMeta.requestedOffset + last.readMeta.returnedLines - first.readMeta.requestedOffset
                      : last.readMeta.returnedLines,
                },
              });
            } else {
              merged.push(...list);
            }
          }
          return merged;
        };
        const allFiles = [...material.files, ...mergeChainedReceipts(remoteReceipts)];
        const validated = validateFrozenEvidence(db, sources, branchId, result.raw, allFiles, runId);
        evidenceJson = validated.evidenceIds;
        evidencePackets = validated.packets;
        for (const s of validated.inaccessibleSources) {
          if (!inaccessibleSources.includes(s)) inaccessibleSources.push(s);
        }
        for (const c of validated.coverageLimits) {
          if (!coverageLimits.includes(c)) coverageLimits.push(c);
        }
        if (validated.rejected > 0) {
          repo.runs.appendEventAuto(runId, "activity", {
            summary: `evidence: ${validated.rejected} proposed items rejected (invented, unmatched, or ambiguous)`,
            detail: { stage, rejected: validated.rejected },
          });
        }
        if (inaccessibleSources.length > 0 || coverageLimits.length > 0) {
          partial = true;
          stopReason = stopReason ?? `Coverage incomplete (${inaccessibleSources.join(", ") || coverageLimits[0]})`;
        }
        // §3.1: any of these means the answer lacks supported evidence — mark partial:
        // - scoped material or receipts existed but nothing validated
        // - the model proposed evidence items that were ALL rejected (validator counted
        //   rejections, so proposals existed and none survived)
        // Genuinely open-ended requests with no evidence claims at all stay eligible
        // for completion (no proposals, no scoped inputs, no receipts, no tool rounds).
        const proposedEvidence = validated.rejected > 0;
        validatedRejectedCount = validated.rejected;
        // §5 bookkeeping: source-dependent iff the run had scoped material,
        // receipts, or tool rounds (i.e. source context existed), or proposals
        // were made against it.
        sourceDependent = hasScopedInputs || remoteReceipts.length > 0 || result.hadToolCalls || proposedEvidence;
        allProposalsRejected = sourceDependent && validated.packets.length === 0 && proposedEvidence;
        acceptedEvidenceCount = validated.packets.length;
        if (
          (hasScopedInputs || remoteReceipts.length > 0 || result.hadToolCalls || proposedEvidence) &&
          validated.packets.length === 0
        ) {
          partial = true;
          stopReason =
            stopReason ??
            (proposedEvidence
              ? `All ${validated.rejected} proposed evidence items were rejected; the answer has no verified support`
              : "No proposed evidence could be verified against the authorized sources");
        }
        if (evidenceJson.length > lastEvidenceCount) {
          consecutiveNoProgress = 0;
          lastEvidenceCount = evidenceJson.length;
        } else {
          consecutiveNoProgress += 1;
        }
        break;
      }
      case "comparison":
        comparisonJson = result.raw;
        break;
      case "critique": {
        critiqueJson = result.raw;
        // Phase 3: capture the ACTUAL critique destination (routed or turn)
        // while it is known. The outcome block derives independence from this
        // — never from the model's sameModelReview self-report.
        routedCritiqueIdentity = { connectionId: stageConnectionId, modelId: stageModelId };
        // Deterministic self-review disclosure (audit Edit 1.3.3): the old
        // prompt asked the LLM to GUESS whether it was reviewing itself.
        // This is computable from the routing decision alone.
        try {
          const parsedCritique = JSON.parse(result.raw) as { sameModelReview?: boolean };
          parsedCritique.sameModelReview = !routedActive && stageConnectionId === connectionId && stageModelId === modelId;
          critiqueJson = JSON.stringify(parsedCritique);
        } catch {
          // Malformed JSON handled by the unverified path below; leave raw.
        }
        break;
      }
      case "synthesis":
        synthesisRaw = result.raw;
        break;
      case "edits":
        editsRaw = result.raw;
        break;
    }
  }

  // Phase 4 (reviewer §7): bounded adaptive follow-up. The linear plan answers
  // the ORIGINAL question once; a discovery mid-run cannot generate a new
  // check. After the primary plan completes, the checks record's unresolved
  // uncertainties may drive at most MAX_FOLLOWUP_ROUNDS extra evidence→
  // synthesis cycles. The model PROPOSES follow-ups; the RUNTIME decides
  // permission: budget must cover the round AND a fresh synthesis reserve,
  // the run must not have been stopped/cancelled, and no-progress rules
  // still apply. Nothing here reopens a completed review or rewrites the
  // frame question.
  const MAX_FOLLOWUP_ROUNDS = 2;
  const followUpQuestions = collectFollowUps(checksJson);
  const primaryPlanRan = synthesisRaw != null && stopReason == null;
  let followUpRounds = 0;
  for (const followUp of followUpQuestions) {
    if (followUpRounds >= MAX_FOLLOWUP_ROUNDS) break;
    if (!primaryPlanRan) break;
    const currentRun = repo.runs.getRun(runId);
    if (!currentRun || currentRun.state === "cancelled" || signal.aborted) break;
    const consumedNow = JSON.parse(repo.runs.getRun(runId)?.consumed_json ?? "{}") as { modelCalls: number; toolReads: number };
    const remainingCalls = budget.maxModelCalls - consumedNow.modelCalls;
    const remainingReads = budget.maxToolReads - consumedNow.toolReads;
    // Reserve one synthesis call; an evidence round needs its own call plus
    // tool headroom. Not affordable → stop considering follow-ups entirely.
    if (remainingCalls < 2 || remainingReads < 1) break;
    if (elapsedMs(startedAt, priorActiveMs) >= budget.maxWallClockMs) break;

    followUpRounds += 1;
    // H-1: sequential ordering — round N evidence/synthesis are consecutive
    // indices (2N-1, 2N after the primary stages) so ORDER BY order_index
    // interleaves correctly; totalStages is consistent across both events.
    const fuEvidenceOrder = stages.length + (followUpRounds - 1) * 2 + 1;
    const fuSynthOrder = fuEvidenceOrder + 1;
    repo.runs.appendEventAuto(runId, "stage.started", {
      stage: "evidence",
      orderIndex: fuEvidenceOrder,
      totalStages: stages.length + MAX_FOLLOWUP_ROUNDS * 2,
    });
    const followUpStage = "evidence" as const;
    const fuBuilt = buildStageInput(followUpStage, {
      // The follow-up QUESTION becomes the stage's focused question; prior
      // material still rides so the model has context, but the check text
      // steers the extraction.
      question: `${question}\n\nFOLLOW-UP CHECK (${followUpRounds}/${MAX_FOLLOWUP_ROUNDS}): ${followUp}`,
      priorHistory,
      sourceMaterial,
      frameJson,
      checksJson,
      evidencePackets,
      comparisonJson,
      critiqueJson,
      synthesisRaw,
      remoteReceipts,
      sourceToolFiles,
      windowTokens,
      maxOutputTokens: stageMaxOutputTokens,
    });
    stageWindows[followUpStage] = Boolean(stageWindows[followUpStage] || fuBuilt.truncated);
    const fuStepId = newId("step");
    db.prepare(
      "INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)",
    ).run(fuStepId, runId, stages.length + (followUpRounds - 1) * 2 + 1, followUpStage, sha256(JSON.stringify(fuBuilt.input)).slice(0, 32), new Date().toISOString());
    // H-1: the follow-up stage gets its own coalescer so a lease loss
    // discards ITS buffer without touching primary-loop state.
    const fuCoalescer = new DeltaCoalescer(runId, followUpStage, (rid, type, payload) => {
      if (type === "response.delta") {
        repo.runs.appendEventAuto(rid, "stage.delta", { stage: followUpStage, text: (payload as { text: string }).text });
        return;
      }
      repo.runs.appendEventAuto(rid, type, payload);
    });
    const fuResult = await runStage({
      db,
      mcp,
      runId,
      userId,
      chatId,
      behavioralPolicyText: stagePolicyText(followUpStage),
      connectionId,
      modelId,
      adapter,
      effortSelection,
      detail: effectiveDetail,
      maxOutputTokens: stageMaxOutputTokens,
      tools: turnTools.tools,
      aliasMap: turnTools.aliasMap,
      remoteReceipts,
      standingInstructions: [...baseStageStanding(), `Follow-up round ${followUpRounds}: investigate ONLY the follow-up check above; do not restate the primary answer.`],
      template: TEMPLATES[followUpStage],
      input: fuBuilt.input,
      stage: followUpStage,
      signal,
      lease,
      acceptedConnectionRevision: acceptedRevision,
      imageParts: [],
      stageWindowTokens: windowTokens,
      resourceDeps,
      onDelta: (text) => fuCoalescer.push(text),
    });
    // H-1: fencing — a worker that lost its lease must stop writing
    // immediately, exactly like the primary loop (line ~834).
    if (fuResult.leaseLost) {
      fuCoalescer?.discard();
      return undefined;
    }
    fuCoalescer?.close();
    db.prepare("UPDATE steps SET status = ?, result_digest = ? WHERE id = ?").run(
      fuResult.ok ? "complete" : "unverified",
      fuResult.ok ? sha256(fuResult.raw).slice(0, 32) : null,
      fuStepId,
    );
    repo.runs.appendEventAuto(runId, "stage.completed", { stage: followUpStage, ok: fuResult.ok });
    if (!fuResult.ok) {
      partial = true;
      stopReason = stopReason ?? "follow-up evidence stage produced unverified output";
      break;
    }
    // Validate the follow-up evidence against the same authorized sources.
    const fuValidated = validateFrozenEvidence(db, sources, branchId, fuResult.raw, [...material.files, ...remoteReceipts], runId);
    evidenceJson.push(...fuValidated.evidenceIds);
    evidencePackets.push(...fuValidated.packets);
    for (const s of fuValidated.inaccessibleSources) {
      if (!inaccessibleSources.includes(s)) inaccessibleSources.push(s);
    }
    for (const c of fuValidated.coverageLimits) {
      if (!coverageLimits.includes(c)) coverageLimits.push(c);
    }
    // No-progress guard: a follow-up that adds nothing new ends the loop.
    if (fuValidated.packets.length === 0) {
      partial = true;
      stopReason = stopReason ?? "follow-up evidence produced no verifiable material";
      break;
    }

    // Re-synthesize with the FULL evidence set (primary + follow-up). The
    // original answer is replaced by the reconciled one — the executor owns
    // the final answer, not the first draft.
    repo.runs.appendEventAuto(runId, "stage.started", {
      stage: "synthesis",
      orderIndex: fuSynthOrder,
      totalStages: stages.length + MAX_FOLLOWUP_ROUNDS * 2,
    });
    const synthStage = "synthesis" as const;
    const synthInput = buildStageInput(synthStage, {
      question,
      priorHistory,
      sourceMaterial,
      frameJson,
      checksJson,
      evidencePackets,
      comparisonJson,
      critiqueJson,
      synthesisRaw: null,
      remoteReceipts,
      sourceToolFiles,
      windowTokens,
      maxOutputTokens: stageMaxOutputTokens,
    }).input;
    const fuSynthId = newId("step");
    db.prepare(
      "INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)",
    ).run(fuSynthId, runId, stages.length + (followUpRounds - 1) * 2 + 2, synthStage, sha256(JSON.stringify(synthInput)).slice(0, 32), new Date().toISOString());
    const fuSynth = await runStage({
      db,
      mcp,
      runId,
      userId,
      chatId,
      standingInstructions: [...baseStageStanding(), `Follow-up round ${followUpRounds}: re-synthesize the answer incorporating the follow-up findings; preserve prior verified findings and state what changed.`],
      behavioralPolicyText: stagePolicyText(synthStage),
      connectionId,
      modelId,
      adapter,
      effortSelection,
      detail: effectiveDetail,
      maxOutputTokens: stageMaxOutputTokens,
      tools: [],
      aliasMap: new Map(),
      remoteReceipts,
      template: TEMPLATES[synthStage],
      input: synthInput,
      stage: synthStage,
      signal,
      lease,
      acceptedConnectionRevision: acceptedRevision,
      imageParts: [],
      stageWindowTokens: windowTokens,
      resourceDeps,
    });
    // H-1: fencing — same rule as above; no writes after lease loss.
    if (fuSynth.leaseLost) {
      return undefined;
    }
    db.prepare("UPDATE steps SET status = ?, result_digest = ? WHERE id = ?").run(
      fuSynth.ok ? "complete" : "unverified",
      fuSynth.ok ? sha256(fuSynth.raw).slice(0, 32) : null,
      fuSynthId,
    );
    repo.runs.appendEventAuto(runId, "stage.completed", { stage: synthStage, ok: fuSynth.ok });
    if (fuSynth.ok) {
      synthesisRaw = fuSynth.raw;
    } else {
      // Primary synthesis stands; the follow-up round is disclosed as unverified.
      partial = true;
      stopReason = stopReason ?? "follow-up synthesis produced unverified output; primary answer retained";
      break;
    }
  }
  if (followUpRounds > 0) {
    repo.runs.appendEventAuto(runId, "activity", {
      summary: `adaptive follow-up: ${followUpRounds} round(s) executed`,
      detail: { followUpRounds, maxFollowUpRounds: MAX_FOLLOWUP_ROUNDS },
    });
  }

  // §3.3: only an omission at an authoritative coverage stage (evidence; edits for write)
  // means full file coverage is incomplete. Planning-summary truncation alone (frame/checks
  // windows are smaller by design) does not taint the run's coverage claim.
  const evidenceOmitted = stageWindows.evidence === true;
  const editsOmitted = stageWindows.edits === true;
  if ((evidenceOmitted || editsOmitted) && stopReason !== "cancelled") {
    const msg = "One or more scoped files exceeded the stage context window and had omitted middle sections; full file coverage is incomplete.";
    if (!coverageLimits.includes(msg)) coverageLimits.push(msg);
    partial = true;
    stopReason = stopReason ?? "Scoped source truncated (middle omitted)";
  }

  // §4.2: peer-truncated reads resolve per pagination chain, not per receipt.
  // A chain (same resource, same execution, offsets chaining through
  // nextOffset) is closed only when some authorized response in the run covers
  // the advertised next position. Anything else — missing page, cycle, overlap
  // hiding a gap, conflicting revisions/peers, failed read, host clipping —
  // stays an unresolved coverage limit. Host-window cuts alone stay silent.
  if (stopReason !== "cancelled") {
    type Page = { receipt: RemoteReceipt; start: number | null; end: number | null; truncated: boolean };
    // Group by resource identity (source/version/peer/tool/stable-args). Pages
    // of one resource read in one run-stage stream chain across tool rounds;
    // a page served by a different peer, produced by a different tool, or
    // carrying different stable arguments (e.g. a different ref) is a
    // different resource and can neither close another read's continuation
    // nor share its chain. The path for user-facing text comes from the
    // receipt, never from parsing an internal group key.
    const groups = new Map<string, Page[]>();
    for (const r of remoteReceipts) {
      const m = r.readMeta;
      const key = readResourceKey({
        sourceId: r.sourceId,
        versionId: r.versionId,
        serverId: m.serverId,
        toolName: m.toolName,
        args: safeParseArgs(m.resourceArgsKey),
      });
      const start = m.returnedLines != null && m.requestedOffset >= 0 ? m.requestedOffset : null;
      const end = start != null && m.returnedLines != null ? start + m.returnedLines : null;
      const list = groups.get(key) ?? [];
      list.push({ receipt: r, start, end, truncated: m.peerTruncated || m.hostTruncated });
      groups.set(key, list);
    }
    for (const [, pages] of groups) {
      const path = pages[0]?.receipt.path ?? "unknown source";
      // Each truncated receipt carries its own continuation duty. A later
      // receipt for another operation can never close an earlier obligation.
      for (const page of pages) {
        const meta = page.receipt.readMeta;
        if (meta.hostTruncated || (meta.nonLineOffset && meta.peerTruncated)) {
          const msg = meta.hostTruncated
            ? `Authorized tool read of ${path} was clipped locally. Full coverage is unverified.`
            : `Authorized tool read of ${path} used non-line offsets. Full coverage is unverified.`;
          if (!coverageLimits.includes(msg)) coverageLimits.push(msg);
          partial = true;
          stopReason = stopReason ?? msg;
          continue;
        }
        if (!meta.peerTruncated) continue;
        const next = page.receipt.readMeta.nextOffset;
        if (next == null) {
          // Truncated but the peer advertised no continuation position: unknown
          // semantics — cannot prove coverage.
          const msg = `Authorized tool read of ${path} was truncated and advertised no continuation position; coverage of the remainder is unknown.`;
          if (!coverageLimits.includes(msg)) coverageLimits.push(msg);
          partial = true;
          stopReason = stopReason ?? `Tool read truncated for ${path}`;
          continue;
        }
        // The advertised position is covered only when a compatible page in
        // this chain STARTS exactly there. Follow that page's own continuation
        // transitively: page two advertising page three keeps the run partial
        // until page three is actually read.
        // Offsets refer to numbered lines here. A peer cannot certify an omitted line.
        let expected: number | null = page.end === next && page.start != null && next > page.start ? next : null;
        const seen = new Set<number>();
        let resolved = false;
        while (expected != null && !seen.has(expected)) {
          seen.add(expected);
          const covering = pages.find((p) => p.start === expected);
          if (!covering) break;
          resolved = !covering.receipt.readMeta.peerTruncated;
          expected = covering.receipt.readMeta.nextOffset;
        }
        if (expected != null && seen.has(expected)) {
          // Cursor cycle: unknown semantics — cannot prove coverage.
          resolved = false;
        }
        if (!resolved) {
          const msg = `Authorized tool read of ${path} returned truncated content (returnedLines=${page.receipt.readMeta.returnedLines ?? "unknown"}, nextOffset=${next}); the remainder was not fetched in this run.`;
          if (!coverageLimits.includes(msg)) coverageLimits.push(msg);
          partial = true;
          stopReason = stopReason ?? `Tool read truncated for ${path}`;
        }
      }
      // Chain closed: no coverage limit; the continuation was actually read.
    }
  }

  let documentId: string | null = null;
  let pendingDoc: {
    docId: string;
    sections: Array<{ id: string; title: string; text: string }>;
    /** Section ID ← claim (evidence packet) that substantiates it, from the
     * synthesis's EXPLICIT supportedByEvidence mapping — never inferred. */
    sectionClaims: Array<{ sectionId: string; claimId: string; relation: string; packetId?: string }>;
    editRecords: unknown[];
  } | null = null;
  // D: honor the explicitly requested write format (frozen at acceptance)
  // instead of always creating markdown. Unknown values fall back
  // conservatively to markdown.
  const requestedWriteFormat = (frozen.writeFormat as string | null) ?? null;
  const documentFormat = ["design", "decision_record", "implementation_brief", "exact_edits", "custom"].includes(requestedWriteFormat ?? "")
    ? (requestedWriteFormat as string)
    : "markdown";
  if (workScope === "write" && (synthesisRaw || editsRaw)) {
    try {
      const synth = synthesisRaw ? (JSON.parse(synthesisRaw) as { answer?: string; supportedByEvidence?: string[] }) : null;
      const editsObj = editsRaw ? (JSON.parse(editsRaw) as { edits?: unknown[] }) : null;
      const editRecords = Array.isArray(editsObj?.edits) ? editsObj.edits : Array.isArray(editsObj) ? editsObj : [];
      // Explicit citation mapping (§F): the synthesis names the evidence IDs
      // that substantiate the answer. Unknown IDs (not among THIS run's
      // accepted packets) are rejected — the mapping cannot invent support.
      // This mapping — not substring matching — decides which sections bind
      // which claims.
      // §F: a MAPPING with only invalid IDs is not an empty claim — the
      // synthesis asserted ownership it cannot hold. That output is not
      // silently re-scoped: the run settles partial so the gap is explicit.
      const requestedEvidenceIds = Array.isArray(synth?.supportedByEvidence) ? synth!.supportedByEvidence : [];
      const unknownEvidenceIds = requestedEvidenceIds.filter((eid) => !evidencePackets.some((p) => p.id === eid));
      if (requestedEvidenceIds.length > 0 && unknownEvidenceIds.length === requestedEvidenceIds.length && evidencePackets.length > 0) {
        partial = true;
      }
      const citedEvidenceIds = new Set(
        requestedEvidenceIds.filter((eid) => evidencePackets.some((p) => p.id === eid)),
      );
      const sections: Array<{ id: string; title: string; text: string }> = [];
      if (synth?.answer) sections.push({ id: newId("sec"), title: "Synthesis", text: synth.answer });
      // §5: an empty edits array carries no content — skip the section instead
      // of publishing a fenced JSON shell.
      if (editsObj && editRecords.length > 0) sections.push({ id: newId("sec"), title: "Exact edits", text: "```json\n" + JSON.stringify(editRecords, null, 2) + "\n```" });
      const design = comparisonJson ? (JSON.parse(comparisonJson) as { recommendation?: string; rationale?: string }) : null;
      if (design?.recommendation) sections.push({ id: newId("sec"), title: "Design", text: `${design.recommendation}\n\n${design.rationale ?? ""}`.trim() });
      // §4.3: share the limitations disclosure between chat and document. A
      // partial document publishes its gaps; a document with nothing useful and
      // nothing supported is withheld entirely.
      const coverageSummary = formatCoverageSummary({
        inaccessibleSources,
        coverageLimits,
        stopReason,
        partial,
      });
      if (coverageSummary.trim().length > 0) {
        sections.push({ id: newId("sec"), title: "Limitations", text: coverageSummary });
      }
      const hasSupportedContent = sections.some(
        (s) => s.title !== "Limitations" && s.text.trim().length > 0,
      );
      // §5: a source-dependent run whose every evidence proposal failed must
      // NOT publish an automatic document. A generic synthesis string cannot
      // establish support, so with zero accepted evidence there is no
      // independently supported content by definition. Withhold entirely (no
      // shell/version/edit records/success event); the chat keeps the partial
      // explanation. Runs without source context publish as before, and an
      // explicitly requested manual save is unaffected (separate route).
      const withholdUnsupported = sourceDependent && allProposalsRejected && acceptedEvidenceCount === 0;
      if (withholdUnsupported) {
        pendingDoc = null;
        documentId = null;
      } else if (sections.length > 0 && (hasSupportedContent || !partial)) {
        // Section→claim edges come ONLY from the explicit citation mapping
        // (§F): a cited packet's claim binds the Synthesis section that the
        // answer substantiates. No substring inference — an unrelated
        // editorial insertion can never fabricate attribution, and a
        // paraphrased restatement still binds through the explicit ID.
        pendingDoc = {
          docId: newId("doc"),
          sections,
          sectionClaims: [...citedEvidenceIds].map((eid) => {
            const packet = evidencePackets.find((p) => p.id === eid)!;
            const synthesisSection = sections.find((s) => s.title === "Synthesis");
            return { sectionId: synthesisSection?.id ?? "", claimId: "", relation: packet.supportsOrConflicts, packetId: eid };
          }).filter((sc) => sc.sectionId !== ""),
          editRecords,
        };
        documentId = pendingDoc.docId;
      } else if (!hasSupportedContent) {
        // Withhold: nothing useful supported content — do not fabricate a document.
        pendingDoc = null;
        documentId = null;
      }
    } catch {
      // Malformed synthesis/edits JSON should not crash settlement.
    }
  }

  // Phase 3 (reviewer §6): executor-owned investigation outcome. The model's
  // reviewStatus self-report is NOT authoritative — the executor derives the
  // operational facts from what it can PROVE: which stages ran and completed
  // (steps rows), whether the critique destination differed from the synthesis
  // destination, which sources were actually inspected vs. inaccessible or
  // truncated (evidence collector + coverage arrays). Persisted in
  // consumed_json so every consumer (chat, document, Aviarchy export) reads
  // one executor-owned record instead of re-deriving from model claims.
  const stepRows = db
    .prepare("SELECT kind, status FROM steps WHERE run_id = ? ORDER BY order_index")
    .all(runId) as Array<{ kind: string; status: string }>;
  const critiqueStep = stepRows.find((s) => s.kind === "critique");
  const synthesisStep = stepRows.find((s) => s.kind === "synthesis");
  const critiqueRan = critiqueStep != null;
  const critiqueCompleted = critiqueStep?.status === "complete";
  const plannedCritique = stages.includes("critique");
  const reviewOutcome: InvestigationOutcome["review"] = {
    status: !plannedCritique ? "skipped" : critiqueCompleted ? "completed" : critiqueRan ? "partial" : "failed",
    independence: !critiqueRan
      ? "none"
      : routedCritiqueIdentity != null && (routedCritiqueIdentity.connectionId !== connectionId || routedCritiqueIdentity.modelId !== modelId)
        ? "different-model"
        : "same-model",
    completedChecks: stepRows.filter((s) => s.status === "complete").map((s) => s.kind),
    unresolvedObjections: (() => {
      try {
        return critiqueJson ? ((JSON.parse(critiqueJson) as { disagreementsUnresolved?: string[] }).disagreementsUnresolved ?? []) : [];
      } catch {
        return [];
      }
    })(),
  };
  const inspectedSourceCount = evidencePackets.length + remoteReceipts.length;
  const investigationOutcome: InvestigationOutcome = {
    status: partial ? (stopReason === "cancelled" ? "cancelled" : "partial") : "completed",
    review: reviewOutcome,
    coverage: {
      requestedSources: material.files.length,
      inspectedSources: inspectedSourceCount,
      inaccessibleSources: [...inaccessibleSources],
      truncatedSources: [...coverageLimits],
    },
    limitations: [
      ...(stopReason ? [stopReason] : []),
      ...(inaccessibleSources.length > 0 ? inaccessibleSources.map((s) => `inaccessible: ${s}`) : []),
      ...(allProposalsRejected ? [`all ${validatedRejectedCount} proposed evidence items were rejected`] : []),
      ...(synthesisStep?.status !== "complete" ? ["synthesis did not complete with validated output"] : []),
    ],
  };
  repo.runs.updateRunConsumed(runId, {
    ...JSON.parse(repo.runs.getRun(runId)?.consumed_json ?? "{}"),
    investigationOutcome,
  });
  repo.runs.appendEventAuto(runId, "activity", {
    summary: `outcome: ${investigationOutcome.status}; review ${reviewOutcome.status} (${reviewOutcome.independence}); ${inspectedSourceCount} sources inspected`,
    detail: { investigationOutcome },
  });

  // §4.3: one shared pure coverage-summary formatter for the assistant response
  // and the saved document, so a published document carries the same limitations
  // disclosure the chat shows (or is withheld when nothing supported survives).
  const answer = renderInvestigationAnswer(
    workScope,
    {
      question,
      evidenceJson,
      evidencePackets,
      inaccessibleSources,
      coverageLimits,
      comparisonJson,
      critiqueJson,
      frameJson,
      synthesisRaw,
      editsRaw,
      // Phase 3: executor-owned facts take precedence over the synthesis's
      // own reviewStatus claim in the renderer.
      outcome: investigationOutcome,
    },
    stopReason,
    partial,
  );

  // A wall-clock deadline abort is NOT a user cancellation: the probe showed
  // a 500 ms budget settling "cancelled", which falsely implies the owner
  // stopped the run. The deadline timer fires before the run can finish, so
  // when the composed signal aborted with no other stop reason recorded and
  // the loop reached finalization mid-stage, classify it as a timeout
  // (partial), not a user stop. An explicit user stop passes stopReason
  // "cancelled" only when the worker or cancel route aborted first AND the
  // run row already left the running set — the loop check above catches
  // that case at the next stage boundary. Here, an abort with no recorded
  // owner cancellation and a pending stage means time ran out.
  const runCancelled = repo.runs.getRun(runId)?.state === "cancelled";
  const timedOut = hasDeadline && signal.aborted && !runCancelled;
  const terminalState = timedOut ? "partial" : stopReason === "cancelled" ? "cancelled" : partial ? "partial" : "completed";
  if (timedOut && stopReason === "cancelled") stopReason = "active wall time limit reached";
  repo.runs.finalizeRunFenced({
    runId,
    state: terminalState,
    error: stopReason,
    leaseOwner: lease?.owner,
    fencingGeneration: lease?.fencingGeneration,
    nowMs: Date.now(),
    assistantMessageId,
    finalContent: answer,
    messageStatus: partial ? "partial" : "complete",
    settingsPatch: { model: modelId, connectionId, workScope, effort: effortSelection.effective ?? null },
    terminalPayload: { documentId, stopReason },
    onAuthorized: pendingDoc
      ? () => {
          const now = new Date().toISOString();
          db.prepare(
            "INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
          ).run(pendingDoc!.docId, chatId, branchId, `Write — ${question.slice(0, 60)}`, documentFormat, now, now);
          const versionId = newId("dv");
          // Artifact provenance: the generated revision records the run that
          // produced it and the binding under which that run executed — a
          // chat may hold runs under different authorities, so the version,
          // not the document, is the provenance unit (contract §3).
          db.prepare(
            "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at, origin_run_id, binding_id) VALUES (?, ?, 1, 'model', 0, ?, ?, 'Initial generated revision', ?, ?, ?)",
          ).run(
            versionId,
            pendingDoc!.docId,
            JSON.stringify(pendingDoc!.sections),
            JSON.stringify(pendingDoc!.editRecords),
            now,
            runId,
            runRow?.binding_id ?? null,
          );
          // Bind the citation anchor AFTER the version row exists (FK):
          // citations on the producing answer must resolve through THIS
          // version, not "the first document on the branch" (§4, provenance).
          db.prepare("UPDATE runs SET generated_document_version_id = ? WHERE id = ?").run(versionId, runId);
          // Evidence → claims → deliverable (audit handoff): every validated
          // packet becomes a typed claim row linked to its excerpt, and the
          // decision/document version records a dependency edge on each
          // supporting claim. The exported revision can then name the exact
          // evidence and its frozen source version — a fresh reader no longer
          // needs the original session to verify what the answer relied on.
          for (const packet of evidencePackets.filter((p) => db.prepare("SELECT 1 FROM excerpts WHERE id = ?").get(p.id))) {
            const claimId = newId("claim");
            // Section-level attribution (§F): ONLY the synthesis's explicit
            // supportedByEvidence mapping binds claims to sections — never
            // substring inference. An unrelated editorial insertion cannot
            // fabricate attribution; a paraphrased answer still binds through
            // the named evidence ID.
            const cited = pendingDoc!.sectionClaims.find((sc) => (sc as { packetId?: string }).packetId === packet.id);
            if (cited) {
              cited.claimId = claimId;
            }
            db.prepare(
              "INSERT INTO claims (id, branch_id, statement, type, supporting_evidence_json, conflicting_evidence_json, dependencies_json, status, created_at) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?)",
            ).run(claimId, branchId, packet.claim, packet.claimType, JSON.stringify([packet.id]), packet.supportsOrConflicts === "conflicts" ? "disputed" : "supported", now);
            db.prepare(
              "INSERT INTO claim_evidence (claim_id, evidence_id, relation) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
            ).run(claimId, packet.id, packet.supportsOrConflicts);
            // Message-level link independent of any document (audit
            // restore-links): the reopened ANSWER must resolve its own
            // citations even when the run produced no deliverable.
            db.prepare(
              "INSERT OR IGNORE INTO message_claims (message_id, claim_id, relation) VALUES (?, ?, ?)",
            ).run(assistantMessageId, claimId, packet.supportsOrConflicts);
            db.prepare(
              "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
            ).run(newId("dep"), versionId, claimId, now);
            const excerptRow = db.prepare("SELECT source_version_id FROM excerpts WHERE id = ?").get(packet.id) as { source_version_id: string } | undefined;
            if (excerptRow) {
              db.prepare(
                "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'claim', ?, 'source_version', ?)",
              ).run(newId("dep"), claimId, excerptRow.source_version_id, now);
            }
          }
          // Seed the section→claim map for revision 1 (§append): the
          // revision writer copies per section from here.
          for (const sc of pendingDoc!.sectionClaims) {
            db.prepare(
              "INSERT OR IGNORE INTO section_claims (version_id, section_id, claim_id, relation) VALUES (?, ?, ?, ?)",
            ).run(versionId, sc.sectionId, sc.claimId, sc.relation);
          }
          repo.runs.appendEventAuto(runId, "document.revised", { documentId: pendingDoc!.docId, revision: 1 });
        }
      : // No document produced: evidence-backed answers still publish their
        // claims with message-level links (§5 handoff) so the reopened
        // answer can cite what substantiates it.
        evidencePackets.length > 0
          ? () => {
              const now = new Date().toISOString();
              for (const packet of evidencePackets.filter((p) => db.prepare("SELECT 1 FROM excerpts WHERE id = ?").get(p.id))) {
                const claimId = newId("claim");
                db.prepare(
                  "INSERT INTO claims (id, branch_id, statement, type, supporting_evidence_json, conflicting_evidence_json, dependencies_json, status, created_at) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?)",
                ).run(claimId, branchId, packet.claim, packet.claimType, JSON.stringify([packet.id]), packet.supportsOrConflicts === "conflicts" ? "disputed" : "supported", now);
                db.prepare(
                  "INSERT INTO claim_evidence (claim_id, evidence_id, relation) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
                ).run(claimId, packet.id, packet.supportsOrConflicts);
                db.prepare(
                  "INSERT OR IGNORE INTO message_claims (message_id, claim_id, relation) VALUES (?, ?, ?)",
                ).run(assistantMessageId, claimId, packet.supportsOrConflicts);
              }
            }
          : undefined,
  });
}

/**
 * Phase 4: extract follow-up questions from the checks record. Each check
 * already names its uncertainty and exit condition; a check whose
 * discriminating evidence was NOT found (not among accepted evidence
 * claims) is a candidate for one bounded follow-up round. The runtime —
 * not the model — decides which candidates actually run (budget, round
 * cap, no-progress).
 */
function collectFollowUps(checksJson: string | null): string[] {
  if (!checksJson) return [];
  try {
    const parsed = JSON.parse(checksJson) as { checks?: Array<{ uncertainty?: string; expectedSource?: string; boundedAction?: string }> };
    return (parsed.checks ?? [])
      .map((c) => [c.uncertainty, c.expectedSource, c.boundedAction].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" — "))
      .filter((s) => s.length > 0)
      .slice(0, 4);
  } catch {
    return [];
  }
}

function elapsedMs(startedAt: number, priorActiveMs: number): number {
  return priorActiveMs + (Date.now() - startedAt);
}

/**
 * Phase 6 (reviewer §5.2): format-specific requirements for Write mode.
 * Each format states its REQUIRED structure to the model; a decision record
 * needs conditions and reversal criteria, an implementation brief needs
 * acceptance tests, exact edits need verified anchors. Unknown formats fall
 * back to no extra instruction (the generic prompts still apply).
 */
function writeFormatInstructions(format: string): string[] {
  switch (format) {
    case "design":
      return [
        "DELIVERABLE FORMAT — Design document: state the chosen approach first, then each alternative that was seriously considered with why it was rejected, explicit trade-offs, and the conditions under which the design should be revisited.",
      ];
    case "decision_record":
      return [
        "DELIVERABLE FORMAT — Decision record: state the decision, the alternatives evaluated, the constraints honored, the REVERSAL CONDITIONS (what future evidence would overturn this decision), and any decision this one supersedes or depends on.",
      ];
    case "implementation_brief":
      return [
        "DELIVERABLE FORMAT — Implementation brief: scope and non-goals, constraints and dependencies, a step-ordered implementation outline, and ACCEPTANCE TESTS that a reviewer can execute to verify completion.",
      ];
    case "exact_edits":
      return [
        "DELIVERABLE FORMAT — Exact edits: every edit must cite a verified existing path (or mark proposed), a symbol or unambiguous anchor, current behavior, required change, affected callers, invariants that must NOT change, and the failure behavior when the edit is applied to a moved or refactored target.",
      ];
    default:
      return [];
  }
}

async function runStage(params: {
  db: Database.Database;
  mcp?: McpClientManager;
  runId: string;
  userId: string;
  chatId: string;
  /** Applicable standing instructions, resolved once per run (D shared builder). */
  standingInstructions: string[];
  /** §behavioral: the accepted policy text (null on legacy rows). */
  behavioralPolicyText: string | null;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  effortSelection: EffortSelection;
  detail: "adaptive" | "brief" | "standard" | "comprehensive";
  maxOutputTokens: number;
  tools: DispatchRequest["tools"];
  aliasMap: Map<string, ResolvedToolEntry>;
  remoteReceipts: RemoteReceipt[];
  template: PromptTemplate;
  input: Record<string, unknown>;
  /** Stage name for diagnostics in the final-payload fit refusal. */
  stage: string;
  signal: AbortSignal;
  lease?: LeaseToken;
  /** Revision captured at acceptance, for the per-request reservation recheck. */
  acceptedConnectionRevision?: number | null;
  /** Frozen image attachments authorized at acceptance (audit modes): the
   * stage that examines the material must actually receive the pixels, not
   * a text-only placeholder while the preview showed an image. */
  imageParts: ContentPart[];
  /** Known model context window for the final-payload fit rule (null = unknown). */
  stageWindowTokens: number | null;
  /**
   * Live streaming sink for this stage's text (audit P1-2): wired only on
   * terminal narrative stages so users see progress instead of an empty
   * screen during 30-90s multi-stage runs. The caller owns lease-loss
   * handling — buffered text is discarded, not flushed, on fence loss.
   */
  onDelta?: (text: string) => void;
  /**
   * Resource identities whose bytes ride every stage request (audit
   * between): validated against live SQL at each dispatch transition, so
   * deletion after preparation stops later requests instead of replaying
   * prepared material.
   */
  resourceDeps: Array<{ kind: "attachment"; id: string } | { kind: "source"; id: string }>;
}): Promise<{ ok: boolean; raw: string; leaseLost?: boolean; hadToolCalls?: boolean; rejectedToolCalls?: string[] }> {
  let feedback: string | null = null;
  let lastRaw = "";
  let hadToolCalls = false;

  const detailGuidance =
    params.detail === "brief"
      ? "\n\nResponse detail: Brief. Keep findings and explanations concise and direct."
      : params.detail === "comprehensive"
        ? "\n\nResponse detail: Comprehensive. Include causal trace, supporting evidence, edge cases, tradeoffs, tests, and limitations where material."
        : "";

  for (let validationAttempt = 0; validationAttempt < 2; validationAttempt++) {
    const baseUserPrompt = params.template.user(params.input);
    const userPrompt = feedback
      ? `${baseUserPrompt}\n\nPrevious output failed schema validation: ${feedback.slice(0, 600)}. Return ONLY valid JSON matching the required schema.`
      : baseUserPrompt;
    const messages: PortableMessage[] = [
      {
        role: "system",
        parts: [
          {
            kind: "text",
            // D: the same standing instructions the chat path and preview use
            // (personal, project, memories) accompany EVERY stage, validation
            // retry and follow-on request.
            // §behavioral: the accepted policy (doctrine + composed modules)
            // rides ahead of the standing instructions, exactly once per
            // stage request — reconstructed from the frozen snapshot, never
            // re-resolved from live configuration.
            // Phase 2 (reviewer §5): the output contract is DERIVED from the
            // stage's Zod schema — required fields, types and enum values are
            // stated explicitly instead of inferred from prose. Same source of
            // truth as validateStructured, so prompt and validator cannot drift.
            text: `${params.template.system}\n\n${outputContract(params.template.schema)}${params.behavioralPolicyText ? `\n\n${params.behavioralPolicyText}` : ""}${params.standingInstructions.length > 0 ? `\n\n${params.standingInstructions.join("\n")}` : ""}${detailGuidance}`,
          },
        ],
      },
      // Authorized image parts ride on the SAME final user turn as the stage
      // prompt (audit modes: non-chat wires carried zero images while the
      // preview showed them). Crop-only suppression and revision checks
      // already happened at acceptance; execution cannot widen it.
      { role: "user", parts: [...(params.imageParts.length > 0 ? params.imageParts : []), { kind: "text", text: userPrompt }] },
    ];

    // Bounded external read-tool rounds within this stage (separate from JSON validation retry).
    for (let toolRound = 0; toolRound < 4; toolRound++) {
      // Final-payload fit rule (audit window): estimate the ACTUAL messages
      // about to be serialized (plus tool schemas and the requested output
      // cap) against the model's known window. The pre-loop estimate covers
      // standing material; this check catches per-stage template growth and
      // feedback so an impossible request is refused before transport with
      // the exact shortfall instead of silently overflowing.
      if (params.stageWindowTokens != null) {
        const finalEstimate =
          estimateTokens(JSON.stringify(messages)) +
          estimateTokens(JSON.stringify(params.tools)) +
          params.maxOutputTokens;
        if (finalEstimate > params.stageWindowTokens) {
          throw new Error(
            `Structured stage "${params.stage}" does not fit the model window: final request ~${finalEstimate} tokens, available ${params.stageWindowTokens} (output reserve ${params.maxOutputTokens}).` +
              ` Narrow the instructions or attached material before sending.`,
          );
        }
      }
      const request: DispatchRequest = {
        messages,
        tools: params.tools,
        model: params.modelId ?? params.runId,
        effortSelection: params.effortSelection,
        detail: params.detail,
        maxOutputTokens: params.maxOutputTokens,
      };

      const res = await dispatchPrepared(params.db, prepareRequest({
        request,
        executingRunId: params.runId,
        connectionId: params.connectionId,
        modelId: params.modelId,
        acceptedConnectionRevision: params.acceptedConnectionRevision ?? null,
        resourceDeps: params.resourceDeps,
        windowTokens: params.stageWindowTokens ?? null,
      }), {
        userId: params.userId,
        adapter: params.adapter,
        signal: params.signal,
        lease: params.lease,
        onDelta: params.onDelta,
      });

      if (res.leaseLost) return { ok: false, raw: lastRaw, leaseLost: true, hadToolCalls };
      if (!res.ok) return { ok: false, raw: res.text || lastRaw, hadToolCalls };

      // Rejected provider tool calls are not evidence: if the round offered
      // no executable call and no usable text, stop instead of letting an
      // empty response flow into structured validation.
      if (res.toolCalls.length === 0 && res.rejectedToolCalls.length > 0 && !res.text.trim()) {
        return {
          ok: false,
          raw: lastRaw,
          hadToolCalls,
          rejectedToolCalls: res.rejectedToolCalls.map((r) => r.reason),
        };
      }

      if (res.toolCalls.length > 0 && params.mcp && params.aliasMap.size > 0) {
        hadToolCalls = true;
        const assistantParts: Array<Record<string, unknown>> = [
          ...(res.text ? [{ kind: "text", text: res.text }] : []),
          ...res.toolCalls.map((tc) => {
            const parsed = parseToolArguments(tc.args);
            return {
              kind: "tool_call",
              id: tc.callId,
              name: tc.name,
              arguments: parsed.ok ? parsed.value : { __malformed_raw: tc.args.slice(0, 500) },
            };
          }),
        ];
        messages.push({ role: "assistant", parts: assistantParts as PortableMessage["parts"] });

        for (const tc of res.toolCalls) {
          const toolRes = await executeExternalToolCall({
            origin: "structured",
            db: params.db,
            mcp: params.mcp,
            rootRunId: params.runId,
            runId: params.runId,
            userId: params.userId,
            callId: tc.callId,
            rawName: tc.name,
            rawArgs: tc.args,
            aliasMap: params.aliasMap,
            signal: params.signal,
            lease: params.lease,
          });
          if (toolRes.ok && toolRes.rawText) {
            const parsedArgs = parseToolArguments(tc.args);
            const pathArg =
              parsedArgs.ok && typeof parsedArgs.value["path"] === "string"
                ? parsedArgs.value["path"]
                : tc.name;
            // §4.1: retain the structured read metadata (§3 in tools.ts) with the
            // receipt so later stages and the coverage summary see the actual
            // read limitation. The raw excerpt stays the only validation source.
            const requestedOffset =
              parsedArgs.ok && typeof parsedArgs.value["offset"] === "number" && Number.isSafeInteger(parsedArgs.value["offset"])
                ? parsedArgs.value["offset"]
                : 0;
            params.remoteReceipts.push({
              sourceId: null,
              versionId: null,
              path: pathArg,
              content: toolRes.rawText,
              // §4.2: pagination-chain identity — same resource read within this
              // execution merges only when offsets line up; distinct executions
              // (different tool rounds/stages) never corroborate each other.
              readMeta: {
                serverId: toolRes.serverId ?? "",
                toolName: tc.name,
                resourceArgsKey: stableResourceArgs(parsedArgs.ok ? parsedArgs.value : { __malformed_raw: tc.args.slice(0, 500) }),
                peerTruncated: toolRes.peerTruncated === true,
                hostTruncated: toolRes.hostTruncated === true,
                nonLineOffset: toolRes.nonLineOffset === true,
                returnedLines: toolRes.returnedLines ?? null,
                nextOffset: toolRes.nextOffset ?? null,
                requestedOffset,
                callId: tc.callId,
              },
            });
          }
          messages.push({
            role: "tool",
            parts: [
              {
                kind: "tool_result",
                callId: tc.callId,
                content: toolRes.content,
                isError: toolRes.isError,
              },
            ],
          });
        }
        continue;
      }

      lastRaw = res.text;
      const check = validateStructured(params.template.schema, res.text);
      if (check.ok) return { ok: true, raw: res.text, hadToolCalls };
      feedback = check.feedback;
      break;
    }
  }
  return { ok: false, raw: lastRaw, hadToolCalls };
}
