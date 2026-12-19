import type Database from "better-sqlite3";
import type { DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import type { McpClientManager, SourceService } from "@noesis/sources";
import { newId, sha256 } from "@noesis/sources/util";
import { TEMPLATES, validateStructured, shouldStop } from "@noesis/runtime";
import type { PromptTemplate } from "@noesis/runtime";
import { persistEvidence } from "../db/source-store.js";
import { Repository } from "../db/repository.js";
import type { BlobStore } from "../storage/blobs.js";
import { resolveFrozenSourceRefs, type FrozenAttachmentRef, type FrozenSourceRef } from "../context/assemble-turn.js";
import { dispatchModelStream, type LeaseToken } from "./dispatch-attempt.js";
import { resolveTurnTools } from "./tools.js";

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

interface MaterialFile {
  sourceId: string | null;
  versionId: string | null;
  path: string;
  content: string;
}

interface ValidatedEvidencePacket {
  id: string;
  sourceLocator: string;
  excerpt: string;
  claim: string;
  claimType: string;
  supportsOrConflicts: string;
}

/** Keep both head and tail of long files so late definitions/callers remain visible within bounds. */
function boundedHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const markerReserve = 48;
  const usable = Math.max(64, limit - markerReserve);
  const headLen = Math.floor(usable * 0.6);
  const tailLen = usable - headLen;
  const omitted = text.length - headLen - tailLen;
  return `${text.slice(0, headLen)}\n\n[... ${omitted} chars omitted ...]\n\n${text.slice(text.length - tailLen)}`;
}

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

/** Read strictly from frozen source versions AND frozen non-image attachments (deduplicated). */
function gatherFrozenMaterial(
  db: Database.Database,
  sources: SourceService,
  blobs: BlobStore | undefined,
  sourceRefs: FrozenSourceRef[],
  attachmentRefs: FrozenAttachmentRef[] | undefined,
  attachmentIds: string[] | undefined,
): { files: MaterialFile[]; text: string } {
  const files: MaterialFile[] = [];
  const seenVersions = new Set<string>();
  const parts: string[] = [];

  for (const ref of sourceRefs) {
    const key = `${ref.sourceId}:${ref.versionId}`;
    if (seenVersions.has(key)) continue;
    seenVersions.add(key);
    const snap = sources.getSnapshot(ref.versionId);
    if (!snap) {
      throw new Error(`Frozen source version ${ref.versionId} for ${ref.sourceId} is unavailable`);
    }
    for (const file of snap.files) {
      if (file.excluded) continue;
      files.push({ sourceId: ref.sourceId, versionId: ref.versionId, path: file.path, content: file.content });
      parts.push(`--- ${file.path} ---\n${boundedHeadTail(file.content, 20_000)}`);
    }
  }

  const resolvedAtts: FrozenAttachmentRef[] =
    attachmentRefs && attachmentRefs.length > 0
      ? attachmentRefs
      : (attachmentIds ?? []).flatMap((attId) => {
          const row = db
            .prepare("SELECT id, source_id, source_version_id, blob_ref, normalized_blob_ref, filename, mime_type FROM attachments WHERE id = ?")
            .get(attId) as
            | {
                id: string;
                source_id: string | null;
                source_version_id: string | null;
                blob_ref: string | null;
                normalized_blob_ref: string | null;
                filename: string;
                mime_type: string | null;
              }
            | undefined;
          if (!row) return [];
          return [
            {
              attachmentId: row.id,
              sourceId: row.source_id,
              sourceVersionId: row.source_version_id,
              blobRef: row.blob_ref,
              normalizedBlobRef: row.normalized_blob_ref,
              filename: row.filename,
              mimeType: row.mime_type,
            },
          ];
        });

  for (const att of resolvedAtts) {
    if (att.mimeType?.startsWith("image/")) continue;
    if (att.sourceId && att.sourceVersionId) {
      const key = `${att.sourceId}:${att.sourceVersionId}`;
      if (seenVersions.has(key)) continue;
      seenVersions.add(key);
      const snap = sources.getSnapshot(att.sourceVersionId);
      if (snap) {
        for (const file of snap.files) {
          if (file.excluded) continue;
          files.push({ sourceId: att.sourceId, versionId: att.sourceVersionId, path: file.path || att.filename, content: file.content });
          parts.push(`--- ${file.path || att.filename} ---\n${boundedHeadTail(file.content, 20_000)}`);
        }
        continue;
      }
    }
    if (att.blobRef && blobs) {
      const raw = blobs.get(att.blobRef);
      if (raw) {
        const content = Buffer.from(raw).toString("utf8");
        files.push({ sourceId: att.sourceId, versionId: att.sourceVersionId, path: att.filename, content });
        parts.push(`--- ${att.filename} ---\n${boundedHeadTail(content, 20_000)}`);
      }
    }
  }

  return { files, text: parts.join("\n\n") };
}

function formatEvidencePackets(packets: ValidatedEvidencePacket[]): string {
  if (packets.length === 0) return "(none verified)";
  return packets
    .map(
      (p) =>
        `[${p.id}] ${p.sourceLocator} (${p.claimType}, ${p.supportsOrConflicts}): ${p.claim}\nExcerpt: ${p.excerpt.slice(0, 600)}`,
    )
    .join("\n\n");
}

function buildStageInput(
  stage: PromptTemplate["stage"],
  ctx: {
    question: string;
    sourceMaterial: string;
    frameJson: string | null;
    evidencePackets: ValidatedEvidencePacket[];
    comparisonJson: string | null;
    critiqueJson: string | null;
    synthesisRaw?: string | null;
  },
): Record<string, unknown> {
  const evidenceText = formatEvidencePackets(ctx.evidencePackets);
  switch (stage) {
    case "frame":
      return { question: ctx.question, context: boundedHeadTail(ctx.sourceMaterial, 4000) };
    case "checks":
      return { framed: ctx.frameJson ?? ctx.question, sources: boundedHeadTail(ctx.sourceMaterial, 2000) };
    case "evidence":
      return { question: ctx.question, content: boundedHeadTail(ctx.sourceMaterial, 12_000) };
    case "comparison":
      return { question: ctx.question, evidence: evidenceText };
    case "critique":
      return { question: ctx.question, evidence: evidenceText };
    case "synthesis":
      return { question: ctx.question, evidence: evidenceText, comparison: ctx.comparisonJson ?? "", critique: ctx.critiqueJson ?? "" };
    case "edits":
      return { design: ctx.synthesisRaw ?? ctx.comparisonJson ?? ctx.question, sources: boundedHeadTail(ctx.sourceMaterial, 8000) };
  }
}

/** Validate proposed evidence strictly against the frozen source & attachment material. */
function validateFrozenEvidence(
  db: Database.Database,
  sources: SourceService,
  branchId: string,
  raw: string,
  files: MaterialFile[],
  runId: string,
): { evidenceIds: string[]; packets: ValidatedEvidencePacket[]; rejected: number } {
  const repo = new Repository(db);
  const evidenceIds: string[] = [];
  const packets: ValidatedEvidencePacket[] = [];
  let rejected = 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { evidenceIds, packets, rejected: 1 };
  }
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

  for (const item of items) {
    const locator = item.sourceLocator ?? "";
    const excerpt = item.excerpt ?? "";
    if (excerpt.trim().length === 0 || files.length === 0) {
      rejected += 1;
      continue;
    }
    let matched: MaterialFile | null = null;
    for (const file of files) {
      const locatorNamesFile =
        locator.length > 0 && (file.path === locator || file.path.endsWith(locator) || locator.endsWith(file.path));
      if (!locatorNamesFile) continue;
      if (!file.content.includes(excerpt)) continue;
      matched = file;
      break;
    }
    if (!matched) {
      rejected += 1;
      continue;
    }
    let evidenceId = newId("ev");
    if (matched.sourceId && matched.versionId) {
      const evidence = sources.addEvidence({
        sourceId: matched.sourceId,
        versionId: matched.versionId,
        branchId,
        locator: matched.path,
        excerpt,
        captureMethod: "direct_read",
      });
      persistEvidence(db, evidence);
      evidenceId = evidence.id;
    }
    evidenceIds.push(evidenceId);
    packets.push({
      id: evidenceId,
      sourceLocator: matched.path,
      excerpt,
      claim: item.claim ?? "",
      claimType: item.claimType ?? "observation",
      supportsOrConflicts: item.supportsOrConflicts ?? "supports",
    });
    repo.appendEventAuto(runId, "evidence.added", {
      evidenceId,
      locator: matched.path,
      excerptDigest: sha256(excerpt).slice(0, 16),
    });
  }
  return { evidenceIds, packets, rejected };
}

function renderInvestigationAnswer(
  workScope: "investigate" | "review" | "write",
  parts: {
    question: string;
    evidenceJson: string[];
    evidencePackets: ValidatedEvidencePacket[];
    comparisonJson: string | null;
    critiqueJson: string | null;
    frameJson: string | null;
    synthesisRaw?: string | null;
    editsRaw?: string | null;
  },
  stopReason: string | null,
  partial: boolean,
): string {
  const lines: string[] = [];
  if (workScope === "review" && parts.critiqueJson) {
    lines.push("## Independent review", "", "```json", parts.critiqueJson, "```");
  } else if (workScope === "write") {
    if (parts.synthesisRaw) {
      try {
        const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
        if (synth.answer) lines.push(synth.answer, "");
      } catch {
        lines.push(parts.synthesisRaw, "");
      }
    }
    if (parts.editsRaw) {
      lines.push("## Exact edits", "", "```json", parts.editsRaw, "```", "");
    }
  } else if (parts.comparisonJson) {
    lines.push("## Comparison", "", "```json", parts.comparisonJson, "```");
    if (parts.synthesisRaw) {
      try {
        const synth = JSON.parse(parts.synthesisRaw) as { answer?: string };
        if (synth.answer) lines.push("", synth.answer, "");
      } catch {
        /* keep comparison only */
      }
    }
  }
  if (parts.evidencePackets.length > 0) {
    lines.push(
      "",
      "## Evidence",
      "",
      ...parts.evidencePackets.map((p) => `- \`${p.id}\` (${p.sourceLocator}): ${p.claim || p.excerpt.slice(0, 120)}`),
    );
  }
  if (stopReason) {
    lines.push("", `> Stopped: ${stopReason}${partial ? " (partial report from stored findings)" : ""}`);
  }
  if (lines.length === 0) {
    lines.push("No supported answer could be produced within the authorized budget. See the run events for what was attempted.");
  }
  return lines.join("\n");
}
