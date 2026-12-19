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
import { resolveTurnTools } from "./tools.js";
import {
  gatherFrozenMaterial,
  validateFrozenEvidence,
  type MaterialFile,
  type ValidatedEvidencePacket,
} from "./evidence-store.js";
import { buildStageInput, gatherPriorBranchHistory } from "./investigation-plan.js";
import { renderInvestigationAnswer } from "./investigation-report.js";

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

function boundedHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, headLen)}\n\n[... ${omitted} chars omitted ...]\n\n${text.slice(text.length - tailLen)}`;
/**
 * Persisted investigation loop for non-chat work scopes (`investigate`, `review`, `write`).
 * Uses frozen source versions AND frozen text attachments, advertises authorized read tools,
 * preserves head+tail for long files, passes validated evidence packets downstream, enforces
 * explicit output caps and retry feedback, and fences document+run publication atomically.
 */
export async function runInvestigation(params: RunInvestigationParams): Promise<void> {
  const {
    db, sources, blobs, mcp, runId, chatId, branchId, assistantMessageId,
    userId, connectionId, modelId, adapter, effortSelection, workScope, frozen, signal, lease,
  } = params;
  const repo = new Repository(db);
  const runRow = repo.getRun(runId);
  if (!runRow) return;

  const budget = JSON.parse(runRow.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
  const startedAt = Date.now();

  db.prepare(
    "UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')",
  ).run(new Date().toISOString(), runId);
  repo.appendEventAuto(runId, "status", { state: "running", stateVersion: repo.getRun(runId)?.state_version ?? 1 });

  const chatRow = db.prepare("SELECT project_id FROM chats WHERE id = ?").get(chatId) as { project_id: string | null } | undefined;
  const projectId = chatRow?.project_id ?? null;

  const sourceRefs = resolveFrozenSourceRefs(db, frozen);
  const material = gatherFrozenMaterial(db, sources, blobs, sourceRefs, frozen.attachmentRefs, frozen.attachmentIds);
  const sourceMaterial = material.text;
  const hasScopedInputs = material.files.length > 0;
  const question = frozen.text ?? "";
  const effectiveDetail = (frozen.detail as "adaptive" | "brief" | "standard" | "comprehensive" | undefined) ?? "standard";
  const stageMaxOutputTokens = frozen.maxOutputTokens != null ? frozen.maxOutputTokens : 2048;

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
    : { tools: [], aliasMap: new Map(), rejectedTools: [] };

  let evidenceJson: string[] = [];
  let evidencePackets: ValidatedEvidencePacket[] = [];
  let comparisonJson: string | null = null;
  let critiqueJson: string | null = null;
  let frameJson: string | null = null;
  let synthesisRaw: string | null = null;
  let editsRaw: string | null = null;
  let consecutiveNoProgress = 0;
  let lastEvidenceCount = 0;
  let partial = false;
  let stopReason: string | null = null;

  const stages: PromptTemplate["stage"][] =
    workScope === "review"
      ? ["frame", "evidence", "critique"]
      : workScope === "write"
        ? ["frame", "evidence", "comparison", "synthesis", "edits"]
        : ["frame", "checks", "evidence", "comparison", "synthesis"];

  for (const stage of stages) {
    const current = repo.getRun(runId);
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
    const input = buildStageInput(stage, {
      question,
      sourceMaterial,
      frameJson,
      evidencePackets,
      comparisonJson,
      critiqueJson,
      synthesisRaw,
    });
    const stepId = newId("step");
    const orderIndex = stages.indexOf(stage);
    db.prepare(
      "INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)",
    ).run(stepId, runId, orderIndex, stage, sha256(JSON.stringify(input)).slice(0, 32), new Date().toISOString());

    const stageTools =
      stage === "frame" || stage === "checks" || stage === "evidence" ? turnTools.tools : [];

    const result = await runStage({
      db,
      runId,
      userId,
      connectionId,
      modelId,
      adapter,
      effortSelection,
      detail: effectiveDetail,
      maxOutputTokens: stageMaxOutputTokens,
      tools: stageTools,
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
      repo.appendEventAuto(runId, "activity", { summary: `${stage}: output unverified (malformed)`, detail: { stage } });
      continue;
    }

    switch (stage) {
      case "frame":
        frameJson = result.raw;
        break;
      case "evidence": {
        const validated = validateFrozenEvidence(db, sources, branchId, result.raw, material.files, runId);
        evidenceJson = validated.evidenceIds;
        evidencePackets = validated.packets;
        if (validated.rejected > 0) {
          repo.appendEventAuto(runId, "activity", {
            summary: `evidence: ${validated.rejected} proposed items rejected (invented or unmatched)`,
            detail: { stage, rejected: validated.rejected },
          });
        }
        if (hasScopedInputs && validated.packets.length === 0) {
          partial = true;
          stopReason = "No proposed evidence could be verified against the authorized sources";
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

  let documentId: string | null = null;
  let pendingDoc: { docId: string; sections: Array<{ title: string; text: string }>; editRecords: unknown[] } | null = null;
  if (workScope === "write" && (synthesisRaw || editsRaw)) {
    try {
      const synth = synthesisRaw ? (JSON.parse(synthesisRaw) as { answer?: string }) : null;
      const editsObj = editsRaw ? (JSON.parse(editsRaw) as { edits?: unknown[] }) : null;
      const editRecords = Array.isArray(editsObj?.edits) ? editsObj.edits : Array.isArray(editsObj) ? editsObj : [];
      const sections: Array<{ title: string; text: string }> = [];
      if (synth?.answer) sections.push({ title: "Synthesis", text: synth.answer });
      if (editsObj) sections.push({ title: "Exact edits", text: "```json\n" + JSON.stringify(editRecords, null, 2) + "\n```" });
      const design = comparisonJson ? (JSON.parse(comparisonJson) as { recommendation?: string; rationale?: string }) : null;
      if (design?.recommendation) sections.push({ title: "Design", text: `${design.recommendation}\n\n${design.rationale ?? ""}`.trim() });
      if (sections.length > 0) {
        pendingDoc = { docId: newId("doc"), sections, editRecords };
        documentId = pendingDoc.docId;
      }
    } catch {
      // Malformed synthesis/edits JSON should not crash settlement.
    }
  }

  const answer = renderInvestigationAnswer(
    workScope,
    { question, evidenceJson, evidencePackets, comparisonJson, critiqueJson, frameJson, synthesisRaw, editsRaw },
    stopReason,
    partial,
  );

  const terminalState = stopReason === "cancelled" ? "cancelled" : partial ? "partial" : "completed";
  repo.finalizeRunFenced({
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
          repo.appendEventAuto(runId, "document.revised", { documentId: pendingDoc!.docId, revision: 1 });
        }
      : undefined,
  });
}

async function runStage(params: {
  db: Database.Database;
  runId: string;
  userId: string;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  effortSelection: EffortSelection;
  detail: "adaptive" | "brief" | "standard" | "comprehensive";
  maxOutputTokens: number;
  tools: DispatchRequest["tools"];
  template: PromptTemplate;
  input: Record<string, unknown>;
  signal: AbortSignal;
  lease?: LeaseToken;
}): Promise<{ ok: boolean; raw: string; leaseLost?: boolean }> {
  let feedback: string | null = null;
  let lastRaw = "";
  for (let call = 0; call < 2; call++) {
    const baseUserPrompt = params.template.user(params.input);
    const userPrompt = feedback
      ? `${baseUserPrompt}\n\nPrevious output failed schema validation: ${feedback.slice(0, 600)}. Return ONLY valid JSON matching the required schema.`
      : baseUserPrompt;
    const messages: PortableMessage[] = [
      { role: "system", parts: [{ kind: "text", text: params.template.system }] },
      { role: "user", parts: [{ kind: "text", text: userPrompt }] },
    ];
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

    if (res.leaseLost) return { ok: false, raw: lastRaw, leaseLost: true };
    if (!res.ok) return { ok: false, raw: res.text || lastRaw };

    lastRaw = res.text;
    const check = validateStructured(params.template.schema, res.text);
    if (check.ok) return { ok: true, raw: res.text };
    feedback = check.feedback;
  }
  return { ok: false, raw: lastRaw };
}

): { files: MaterialFile[]; text: string } {
      parts.push(`--- ${file.path} ---\n${boundedHeadTail(file.content, 20_000)}`);
          parts.push(`--- ${file.path || att.filename} ---\n${boundedHeadTail(file.content, 20_000)}`);
        parts.push(`--- ${att.filename} ---\n${boundedHeadTail(content, 20_000)}`);
  return { files, text: parts.join("\n\n") };
): Record<string, unknown> {
    case "frame":
      return { question: ctx.question, context: boundedHeadTail(ctx.sourceMaterial, 4000) };
    case "checks":
      return { framed: ctx.frameJson ?? ctx.question, sources: boundedHeadTail(ctx.sourceMaterial, 2000) };
    case "evidence":
      return { question: ctx.question, content: boundedHeadTail(ctx.sourceMaterial, 12_000) };
      return { question: ctx.question, evidence: evidenceText };
      return { question: ctx.question, evidence: evidenceText };
      return { question: ctx.question, evidence: evidenceText, comparison: ctx.comparisonJson ?? "", critique: ctx.critiqueJson ?? "" };
    case "edits":
      return { design: ctx.synthesisRaw ?? ctx.comparisonJson ?? ctx.question, sources: boundedHeadTail(ctx.sourceMaterial, 8000) };
/** Validate proposed evidence strictly against the frozen source & attachment material. */
): { evidenceIds: string[]; packets: ValidatedEvidencePacket[]; rejected: number } {
    return { evidenceIds, packets, rejected: 1 };
  const items = (
    parsed as {
      evidence?: Array<{
        sourceLocator?: string;
        excerpt?: string;
        claim?: string;
        claimType?: string;
        supportsOrConflicts?: string;
      }>;
    }
  ).evidence;
  if (!Array.isArray(items)) return { evidenceIds, packets, rejected: 1 };
    const locator = item.sourceLocator ?? "";
    if (excerpt.trim().length === 0 || files.length === 0) {
    let matched: MaterialFile | null = null;
    for (const file of files) {
        locator.length > 0 && (file.path === locator || file.path.endsWith(locator) || locator.endsWith(file.path));
      if (!locatorNamesFile) continue;
      if (!file.content.includes(excerpt)) continue;
      matched = file;
      break;
  return { evidenceIds, packets, rejected };