import type Database from "better-sqlite3";
import type { DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import type { McpClientManager, SourceService } from "@noesis/sources";
import { newId, sha256 } from "@noesis/sources/util";
import { TEMPLATES, validateStructured, shouldStop } from "@noesis/runtime";
import type { PromptTemplate } from "@noesis/runtime";
import { Repository } from "../db/repository.js";
import type { BlobStore } from "../storage/blobs.js";
import { resolveFrozenSourceRefs, type FrozenAttachmentRef, type FrozenSourceRef } from "../context/assemble-turn.js";
import { dispatchModelStream, type LeaseToken } from "./dispatch-attempt.js";
import { executeExternalToolCall, parseToolArguments, resolveTurnTools, type ResolvedToolEntry } from "./tools.js";
import {
  gatherFrozenMaterial,
  validateFrozenEvidence,
  type ValidatedEvidencePacket,
} from "./evidence-store.js";
import { buildStageInput, gatherPriorBranchHistory, type RemoteReceipt } from "./investigation-plan.js";
import { renderInvestigationAnswer, formatCoverageSummary } from "./investigation-report.js";

export type { MaterialFile, ValidatedEvidencePacket } from "./evidence-store.js";

export interface InvestigationFrozenInput {
  text?: string;
  detail?: string;
  maxOutputTokens?: number | null;
  liveTools?: boolean;
  sourceRefs?: FrozenSourceRef[];
  frozenSourceRefs?: FrozenSourceRef[];
  sourceScopeIds?: string[];
  sourceVersionIds?: string[];
  attachmentRefs?: FrozenAttachmentRef[];
  attachmentIds?: string[];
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
  lease?: LeaseToken;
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
export async function runInvestigation(params: RunInvestigationParams): Promise<void> {
  const {
    db, sources, blobs, mcp, runId, chatId, branchId, assistantMessageId,
    userId, connectionId, modelId, adapter, effortSelection, workScope, frozen, signal, lease,
  } = params;
  const repo = new Repository(db);
  const runRow = repo.runs.getRun(runId);
  if (!runRow) return;

  const budget = JSON.parse(runRow.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
  const startedAt = Date.now();

  db.prepare(
    "UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')",
  ).run(new Date().toISOString(), runId);
  repo.runs.appendEventAuto(runId, "status", { state: "running", stateVersion: repo.runs.getRun(runId)?.state_version ?? 1 });

  const chatRow = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: string | null } | undefined;
  const projectId = chatRow?.project_id ?? null;

  const sourceRefs = resolveFrozenSourceRefs(db, frozen);
  const material = gatherFrozenMaterial(db, sources, blobs, sourceRefs, frozen.attachmentRefs, frozen.attachmentIds);
  const sourceMaterial = material.text;
  const hasScopedInputs = material.files.length > 0;
  const question = frozen.text ?? "";
  const priorHistory = gatherPriorBranchHistory(repo, branchId, runRow.parent_message_id, assistantMessageId);
  const effectiveDetail = (frozen.detail as "adaptive" | "brief" | "standard" | "comprehensive" | undefined) ?? "standard";
  const defaultDetailCap =
    effectiveDetail === "brief" ? 1024 : effectiveDetail === "standard" ? 2048 : 4096;
  const stageMaxOutputTokens = frozen.maxOutputTokens != null ? frozen.maxOutputTokens : defaultDetailCap;

  const turnTools = mcp
    ? resolveTurnTools(
        { db, mcp },
        {
          chatId,
          projectId,
          includeDelegation: false,
          includeExternalTools: frozen.liveTools !== false,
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
  let comparisonJson: string | null = null;
  let critiqueJson: string | null = null;
  let frameJson: string | null = null;
  let synthesisRaw: string | null = null;
  let editsRaw: string | null = null;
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

  const stages: PromptTemplate["stage"][] =
    workScope === "review"
      ? ["frame", "evidence", "critique"]
      : workScope === "write"
        ? ["frame", "evidence", "comparison", "synthesis", "edits"]
        : ["frame", "checks", "evidence", "comparison", "synthesis"];

  for (const stage of stages) {
    const current = repo.runs.getRun(runId);
    if (!current || current.state === "cancelled" || signal.aborted) {
      stopReason = "cancelled";
      break;
    }
    const consumed = JSON.parse(current.consumed_json) as { modelCalls: number; toolReads: number; activeWallClockMs: number; inputTokens: number; outputTokens: number };
    const elapsed = Date.now() - startedAt;
    const limitCheck = shouldStop({
      consecutiveNoProgressCycles: consecutiveNoProgress,
      openQuestions: 1,
      answeredQuestions: evidenceJson.length > 0 ? 1 : 0,
      budgetRemaining: { modelCalls: budget.maxModelCalls - consumed.modelCalls, toolReads: budget.maxToolReads - consumed.toolReads },
      cancelled: false,
    });
    if (limitCheck.stop) {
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
    const built = buildStageInput(stage, {
      question,
      priorHistory,
      sourceMaterial,
      frameJson,
      evidencePackets,
      comparisonJson,
      critiqueJson,
      synthesisRaw,
      remoteReceipts,
    });
    stageWindows[stage] = built.truncated;
    const input = built.input;
    const stepId = newId("step");
    const orderIndex = stages.indexOf(stage);
    db.prepare(
      "INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)",
    ).run(stepId, runId, orderIndex, stage, sha256(JSON.stringify(input)).slice(0, 32), new Date().toISOString());

    const allowToolsOnStage = stage === "frame" || stage === "checks" || stage === "evidence";
    const stageTools = allowToolsOnStage ? turnTools.tools : [];

    const result = await runStage({
      db,
      mcp,
      runId,
      userId,
      connectionId,
      modelId,
      adapter,
      effortSelection,
      detail: effectiveDetail,
      maxOutputTokens: stageMaxOutputTokens,
      tools: stageTools,
      aliasMap: allowToolsOnStage ? turnTools.aliasMap : new Map(),
      remoteReceipts,
      template,
      input,
      signal,
      lease,
    });

    if (result.leaseLost) return;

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
      case "evidence": {
        // §4.3: group receipt pages by resource identity (same source/version/
        // path) and merge only PROVEN pagination chains — pages of one resource
        // whose offsets tile contiguously from 0 without gaps. Their contents
        // concatenate in offset order so a quote from any covered segment
        // validates against the merged material; distinct executions, unrelated
        // peers, or overlapping/gapped chains stay separate entries (never
        // concatenated to manufacture a match).
        const mergeChainedReceipts = (receipts: RemoteReceipt[]): RemoteReceipt[] => {
          const groups = new Map<string, RemoteReceipt[]>();
          for (const r of receipts) {
            // Peer identity is part of the resource key: two different servers
            // reading the "same" path are different resources and can never
            // corroborate each other or share a pagination chain.
            const key = `${r.sourceId ?? ""}\u0000${r.versionId ?? ""}\u0000${r.readMeta.serverId}\u0000${r.path}`;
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
            const ordered = [...list].sort((a, b) => a.readMeta.requestedOffset - b.readMeta.requestedOffset);
            // Contiguity among the pages actually read is what proves one chain;
            // coverage-from-zero is a separate §4.4 coverage question and must
            // not gate quote identity.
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
            // plus a provable contiguous read chain; callIds differ per tool
            // round inside one stage, so equality is not required for pages the
            // peer itself chained. Distinct tools or peers would produce
            // different paths/identities and fail the group key.
            if (tiled) {
              const first = ordered[0]!;
              const last = ordered[ordered.length - 1]!;
              merged.push({
                ...first,
                content: ordered.map((r) => r.content).join(""),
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
      case "critique":
        critiqueJson = result.raw;
        break;
      case "synthesis":
        synthesisRaw = result.raw;
        break;
      case "edits":
        editsRaw = result.raw;
        break;
    }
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
    // Group by resource identity (source/version/peer/path). Pages of one
    // resource read in one run-stage stream chain across tool rounds; a page
    // served by a different authorized peer is a different resource and can
    // neither close another peer's continuation nor share its chain.
    const groups = new Map<string, Page[]>();
    for (const r of remoteReceipts) {
      const m = r.readMeta;
      const key = `${r.sourceId ?? ""}\u0000${r.versionId ?? ""}\u0000${m.serverId}\u0000${r.path}`;
      const start = m.returnedLines != null && m.requestedOffset >= 0 ? m.requestedOffset : null;
      const end = start != null && m.returnedLines != null ? start + m.returnedLines : null;
      const list = groups.get(key) ?? [];
      list.push({ receipt: r, start, end, truncated: m.peerTruncated || m.hostTruncated });
      groups.set(key, list);
    }
    for (const [key, pages] of groups) {
      const path = key.split("\u0000")[2];
      const firstTruncated = pages.find((p) => p.receipt.readMeta.peerTruncated);
      if (!firstTruncated) continue; // only peer-truncation creates a continuation duty
      const next = firstTruncated.receipt.readMeta.nextOffset;
      if (next == null) {
        // Truncated but the peer advertised no continuation position: unknown
        // semantics — cannot prove coverage.
        const msg = `Authorized tool read of ${path} was truncated and advertised no continuation position; coverage of the remainder is unknown.`;
        if (!coverageLimits.includes(msg)) coverageLimits.push(msg);
        partial = true;
        stopReason = stopReason ?? `Tool read truncated for ${path}`;
        continue;
      }
      // Continuation closed iff some page in this chain STARTS exactly at the
      // advertised next position (a matching authorized response covers it).
      const covered = pages.some((p) => p.start === next);
      if (!covered) {
        const msg = `Authorized tool read of ${path} returned truncated content (returnedLines=${firstTruncated.receipt.readMeta.returnedLines ?? "unknown"}, nextOffset=${next}); the remainder was not fetched in this run.`;
        if (!coverageLimits.includes(msg)) coverageLimits.push(msg);
        partial = true;
        stopReason = stopReason ?? `Tool read truncated for ${path}`;
      }
      // Chain closed: no coverage limit; the continuation was actually read.
    }
  }

  let documentId: string | null = null;
  let pendingDoc: { docId: string; sections: Array<{ title: string; text: string }>; editRecords: unknown[] } | null = null;
  if (workScope === "write" && (synthesisRaw || editsRaw)) {
    try {
      const synth = synthesisRaw ? (JSON.parse(synthesisRaw) as { answer?: string }) : null;
      const editsObj = editsRaw ? (JSON.parse(editsRaw) as { edits?: unknown[] }) : null;
      const editRecords = Array.isArray(editsObj?.edits) ? editsObj.edits : Array.isArray(editsObj) ? editsObj : [];
      const sections: Array<{ title: string; text: string }> = [];
      if (synth?.answer) sections.push({ title: "Synthesis", text: synth.answer });
      // §5: an empty edits array carries no content — skip the section instead
      // of publishing a fenced JSON shell.
      if (editsObj && editRecords.length > 0) sections.push({ title: "Exact edits", text: "```json\n" + JSON.stringify(editRecords, null, 2) + "\n```" });
      const design = comparisonJson ? (JSON.parse(comparisonJson) as { recommendation?: string; rationale?: string }) : null;
      if (design?.recommendation) sections.push({ title: "Design", text: `${design.recommendation}\n\n${design.rationale ?? ""}`.trim() });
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
        sections.push({ title: "Limitations", text: coverageSummary });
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
        pendingDoc = { docId: newId("doc"), sections, editRecords };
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
    },
    stopReason,
    partial,
  );

  const terminalState = stopReason === "cancelled" ? "cancelled" : partial ? "partial" : "completed";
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
            "INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'markdown', 1, ?, ?)",
          ).run(pendingDoc!.docId, chatId, branchId, `Write — ${question.slice(0, 60)}`, now, now);
          db.prepare(
            "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, 1, 'model', 0, ?, ?, 'Initial generated revision', ?)",
          ).run(
            newId("dv"),
            pendingDoc!.docId,
            JSON.stringify(pendingDoc!.sections),
            JSON.stringify(pendingDoc!.editRecords),
            now,
          );
          repo.runs.appendEventAuto(runId, "document.revised", { documentId: pendingDoc!.docId, revision: 1 });
        }
      : undefined,
  });
}

async function runStage(params: {
  db: Database.Database;
  mcp?: McpClientManager;
  runId: string;
  userId: string;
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
  signal: AbortSignal;
  lease?: LeaseToken;
}): Promise<{ ok: boolean; raw: string; leaseLost?: boolean; hadToolCalls?: boolean }> {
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
      { role: "system", parts: [{ kind: "text", text: `${params.template.system}${detailGuidance}` }] },
      { role: "user", parts: [{ kind: "text", text: userPrompt }] },
    ];

    // Bounded external read-tool rounds within this stage (separate from JSON validation retry).
    for (let toolRound = 0; toolRound < 4; toolRound++) {
      const request: DispatchRequest = {
        messages,
        tools: params.tools,
        model: params.modelId ?? params.runId,
        effortSelection: params.effortSelection,
        detail: params.detail,
        maxOutputTokens: params.maxOutputTokens,
      };

      const res = await dispatchModelStream({
        db: params.db,
        executingRunId: params.runId,
        userId: params.userId,
        connectionId: params.connectionId,
        modelId: params.modelId,
        adapter: params.adapter,
        request,
        signal: params.signal,
        lease: params.lease,
      });

      if (res.leaseLost) return { ok: false, raw: lastRaw, leaseLost: true, hadToolCalls };
      if (!res.ok) return { ok: false, raw: res.text || lastRaw, hadToolCalls };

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
            db: params.db,
            mcp: params.mcp,
            rootRunId: params.runId,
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
                peerTruncated: toolRes.peerTruncated === true,
                hostTruncated: toolRes.hostTruncated === true,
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
