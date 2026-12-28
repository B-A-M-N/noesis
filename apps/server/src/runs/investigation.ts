import type Database from "better-sqlite3";
import type { AcceptedBehavioralPolicy, ContentPart, EffortSelection, ProviderAdapter } from "@noesis/contracts";
import type { McpClientManager, SourceService } from "@noesis/sources";
import { estimateTokens, newId, sha256 } from "@noesis/sources/util";
import { cropRegionPng } from "../storage/images.js";
import { TEMPLATES, shouldStop, verifyAcceptedPolicy, frozenPolicyTextForExecution } from "@noesis/runtime";
import type { PromptTemplate } from "@noesis/runtime";
import { Repository } from "../db/repository.js";
import type { BlobStore } from "../storage/blobs.js";
import type { SecretVault } from "../storage/vault.js";
import { applicableInstructionParts, selectApplicablePins, resolveFrozenSourceRefs, type FrozenAttachmentRef, type FrozenSourceRef } from "../context/assemble-turn.js";
import { DeltaCoalescer } from "./turn/delta-coalescer.js";
import type { ConnectionKind } from "@noesis/contracts";
import { createAdapter } from "@noesis/providers";
import type { LeaseToken } from "./dispatch-attempt.js";
import type { RoutingResponsibility } from "../conversations/model-routing.js";
import { resolveTurnTools, type ResolvedToolEntry } from "./tools.js";
import { materializeSourceFiles } from "./source-tools.js";
import {
  gatherFrozenMaterial,
  validateFrozenEvidence,
  type ValidatedEvidencePacket,
} from "./evidence-store.js";
import {
  buildStageInput,
  gatherPriorBranchHistory,
  readResourceKey,
  type RemoteReceipt,
} from "./investigation-plan.js";
import type { MaterialFile } from "./evidence-store.js";

// G-1 decomposition: settlement (coverage §3.3/§4.2 + executor-owned outcome +
// document publish + fenced finalization), stage execution, and helper
// modules extracted verbatim under investigation/. The facade keeps
// runInvestigation's exact signature plus the primary and follow-up loops
// (they mutate ~10 run accumulators and read ~20 closure bindings; a
// context-object contract there adds regression risk on the lease-fencing
// path for zero behavior gain).
import { collectFollowUps } from "./investigation/follow-ups.js";
export { collectFollowUps };
import { runStage, writeFormatInstructions } from "./investigation/stage-runner.js";
import { settleInvestigation } from "./investigation/settlement.js";
import { safeParseArgs, terminatesAtLineBoundary } from "./investigation/coverage.js";
import { elapsedMs } from "./investigation/stage-runner.js";


/**
 * Prove that joining page segments with "\n" reproduces line-exact source
 * text: every page must end exactly where the next begins (contiguous
 * returnedLines tiling) and the peer must have chained its own nextOffset
 * through the whole set — the tool contract's own continuity statement.
 * Without that, separator semantics are unknown and segments stay separate.
 */

/** Parse a stored canonical stable-args JSON string; malformed input yields a marker object. */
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
  // C2: sources whose content was actually cut (kept separate from the
  // general coverage-limit messages so the outcome's truncatedSources field
  // keeps its honest meaning).
  const truncatedSources: string[] = [];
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
  let routedSynthesisIdentity: { connectionId: string; modelId: string } | null = null;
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
        if (Array.isArray(saved["truncatedSources"])) truncatedSources.push(...(saved["truncatedSources"] as string[]));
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
    // H-1: a throw from runStage must not leak the armed 100 ms coalescer
    // timer or the abort listener — discard buffered text and rethrow.
    let result: Awaited<ReturnType<typeof runStage>>;
    try {
      result = await runStage({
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
    } catch (err) {
      signal.removeEventListener("abort", onLeaseLostAbort);
      stageCoalescer?.discard();
      throw err;
    }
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
        // C1: capture the ACTUAL synthesis author (routed or turn). The
        // outcome block compares critique-vs-synthesis — never
        // critique-vs-turn-destination — because finalSynthesis routing can
        // put the published synthesis on a different model than the turn
        // even when the critique was not routed.
        routedSynthesisIdentity = { connectionId: stageConnectionId, modelId: stageModelId };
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
    });
    // H-1: fencing — a worker that lost its lease must stop writing
    // immediately, exactly like the primary loop (line ~834).
    if (fuResult.leaseLost) return undefined;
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

  // G-1: settlement (coverage resolution §3.3/§4.2, executor-owned outcome,
  // document publish, fenced finalization) extracted verbatim to
  // investigation/settlement.ts. `material`/`runRow` bind by value here;
  // every other binding is passed by reference (state) or as ctx.
  const settlement = settleInvestigation(
    {
      db, repo, runId, chatId, branchId, assistantMessageId, userId, sources,
      connectionId, modelId, adapter, effortSelection, workScope, frozen, signal,
      lease, question, stages, budget, startedAt, priorActiveMs, hasDeadline,
      materialFileCount: material.files.length,
      materialFilePaths: material.files.map((f) => f.path),
      bindingId: runRow?.binding_id ?? null,
    },
    {
      remoteReceipts,
      inaccessibleSources,
      coverageLimits,
      truncatedSources,
      evidenceJson,
      evidencePackets,
      sourceDependent,
      allProposalsRejected,
      acceptedEvidenceCount,
      validatedRejectedCount,
      routedCritiqueIdentity,
      routedSynthesisIdentity,
      comparisonJson,
      critiqueJson,
      frameJson,
      synthesisRaw,
      editsRaw,
      checksJson,
      consecutiveNoProgress,
      lastEvidenceCount,
      partial,
      stopReason,
      stageWindows,
    },
  );
  const { stopReason: settlementStopReason } = settlement;
  return { stopReason: settlementStopReason ?? undefined, partial };
}
/**
 * Phase 4: extract follow-up questions from the checks record. Each check
 * already names its uncertainty and exit condition; a check whose
 * discriminating evidence was NOT found (not among accepted evidence
 * claims) is a candidate for one bounded follow-up round. The runtime —
 * not the model — decides which candidates actually run (budget, round
 * cap, no-progress).
 */


/**
 * Phase 6 (reviewer §5.2): format-specific requirements for Write mode.
 * Each format states its REQUIRED structure to the model; a decision record
 * needs conditions and reversal criteria, an implementation brief needs
 * acceptance tests, exact edits need verified anchors. Unknown formats fall
 * back to no extra instruction (the generic prompts still apply).
 */
