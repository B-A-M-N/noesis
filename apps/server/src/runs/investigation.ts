import type Database from "better-sqlite3";
import type { DispatchRequest, EffortSelection, PortableMessage, ProviderAdapter } from "@noesis/contracts";
import type { SourceService } from "@noesis/sources";
import { newId, sha256 } from "@noesis/sources/util";
import { TEMPLATES, validateStructured, shouldStop } from "@noesis/runtime";
import type { PromptTemplate } from "@noesis/runtime";
import { persistEvidence } from "../db/source-store.js";
import { Repository } from "../db/repository.js";
import { resolveFrozenSourceRefs, type FrozenSourceRef } from "../context/assemble-turn.js";
import { dispatchModelStream, type LeaseToken } from "./dispatch-attempt.js";

export interface InvestigationFrozenInput {
  text?: string;
  sourceRefs?: FrozenSourceRef[];
  sourceScopeIds?: string[];
  sourceVersionIds?: string[];
}

export interface RunInvestigationParams {
  db: Database.Database;
  sources: SourceService;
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
 * Uses frozen source versions (never `latestSnapshot`), dispatches every stage through
 * the unified `dispatchModelStream` path, allocates event sequence numbers atomically,
 * and finalizes once through `finalizeRunFenced`.
 */
export async function runInvestigation(params: RunInvestigationParams): Promise<void> {
  const { db, sources, runId, chatId, branchId, assistantMessageId, userId, connectionId, modelId, adapter, effortSelection, workScope, frozen, signal, lease } = params;
  const repo = new Repository(db);
  const runRow = repo.getRun(runId);
  if (!runRow) return;

  const budget = JSON.parse(runRow.budget_json) as { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
  const startedAt = Date.now();

  db.prepare(
    "UPDATE runs SET state = 'running', state_version = state_version + 1, started_at = COALESCE(started_at, ?) WHERE id = ? AND state NOT IN ('completed','partial','failed','cancelled')",
  ).run(new Date().toISOString(), runId);
  repo.appendEventAuto(runId, "status", { state: "running", stateVersion: repo.getRun(runId)?.state_version ?? 1 });

  const sourceRefs = resolveFrozenSourceRefs(db, frozen);
  const sourceMaterial = gatherFrozenSourceMaterial(sources, sourceRefs);
  const question = frozen.text ?? "";

  let evidenceJson: string[] = [];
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
    const input = buildStageInput(stage, { question, sourceMaterial, frameJson, evidenceJson, comparisonJson, critiqueJson, synthesisRaw });
    const stepId = newId("step");
    const orderIndex = stages.indexOf(stage);
    db.prepare(
      "INSERT INTO steps (id, run_id, order_index, kind, status, input_digest, result_digest, created_at) VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)",
    ).run(stepId, runId, orderIndex, stage, sha256(JSON.stringify(input)).slice(0, 32), new Date().toISOString());

    const result = await runStage({
      db,
      runId,
      userId,
      connectionId,
      modelId,
      adapter,
      effortSelection,
      template,
      input,
      signal,
      lease,
    });

    db.prepare("UPDATE steps SET status = ?, result_digest = ? WHERE id = ?").run(
      result.ok ? "complete" : "unverified",
      result.ok ? sha256(result.raw).slice(0, 32) : null,
      stepId,
    );

    if (result.leaseLost) return;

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
        const validated = validateFrozenEvidence(db, sources, branchId, result.raw, sourceRefs, runId);
        evidenceJson = validated.evidenceIds;
        if (validated.rejected > 0) {
          repo.appendEventAuto(runId, "activity", {
            summary: `evidence: ${validated.rejected} proposed items rejected (invented or unmatched)`,
            detail: { stage, rejected: validated.rejected },
          });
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

  // Persist a document revision for Write scope BEFORE reporting terminal success.
  let documentId: string | null = null;
  if (workScope === "write" && (synthesisRaw || editsRaw)) {
    try {
      const synth = synthesisRaw ? (JSON.parse(synthesisRaw) as { answer?: string }) : null;
      const edits = editsRaw ? (JSON.parse(editsRaw) as { edits?: unknown[] }) : null;
      const docId = newId("doc");
      const now = new Date().toISOString();
      const sections: Array<{ title: string; text: string }> = [];
      if (synth?.answer) sections.push({ title: "Synthesis", text: synth.answer });
      if (edits?.edits) sections.push({ title: "Exact edits", text: "```json\n" + JSON.stringify(edits.edits, null, 2) + "\n```" });
      const design = comparisonJson ? (JSON.parse(comparisonJson) as { recommendation?: string; rationale?: string }) : null;
      if (design?.recommendation) sections.push({ title: "Design", text: `${design.recommendation}\n\n${design.rationale ?? ""}`.trim() });
      if (sections.length > 0) {
        db.prepare(
          "INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'markdown', 1, ?, ?)",
        ).run(docId, chatId, branchId, `Write — ${question.slice(0, 60)}`, now, now);
        db.prepare(
          "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at) VALUES (?, ?, 1, 'model', 0, ?, ?, 'Initial generated revision', ?)",
        ).run(newId("dv"), docId, JSON.stringify(sections), editsRaw ?? "[]", now);
        documentId = docId;
        repo.appendEventAuto(runId, "document.revised", { documentId: docId, revision: 1 });
      }
    } catch {
      // Malformed synthesis/edits JSON should not crash settlement.
    }
  }

  const answer = renderInvestigationAnswer(
    workScope,
    { question, evidenceJson, comparisonJson, critiqueJson, frameJson, synthesisRaw, editsRaw },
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
    assistantMessageId,
    finalContent: answer,
    messageStatus: partial ? "partial" : "complete",
    settingsPatch: { model: modelId, connectionId, workScope, effort: effortSelection.effective ?? null },
    terminalPayload: { documentId, stopReason },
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
  template: PromptTemplate;
  input: Record<string, unknown>;
  signal: AbortSignal;
  lease?: LeaseToken;
}): Promise<{ ok: boolean; raw: string; leaseLost?: boolean }> {
  let feedback: string | null = null;
  let lastRaw = "";
  for (let call = 0; call < 2; call++) {
    const messages: PortableMessage[] = [
      { role: "system", parts: [{ kind: "text", text: params.template.system }] },
      { role: "user", parts: [{ kind: "text", text: params.template.user(feedback ? { ...params.input, __feedback: feedback } : params.input) }] },
    ];
    const request: DispatchRequest = {
      messages,
      tools: [],
      model: params.modelId ?? params.runId,
      effortSelection: params.effortSelection,
      detail: "standard",
      maxOutputTokens: 2048,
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

/** Read strictly from the frozen source versions (never latestSnapshot). */
function gatherFrozenSourceMaterial(sources: SourceService, sourceRefs: FrozenSourceRef[]): string {
  const parts: string[] = [];
  for (const ref of sourceRefs) {
    const snap = sources.getSnapshot(ref.versionId);
    if (!snap) {
      throw new Error(`Frozen source version ${ref.versionId} for ${ref.sourceId} is unavailable`);
    }
    for (const file of snap.files) {
      if (file.excluded) continue;
      const content = file.content.length > 20_000 ? `${file.content.slice(0, 20_000)}\n[truncated]` : file.content;
      parts.push(`--- ${file.path} ---\n${content}`);
    }
  }
  return parts.join("\n\n");
}

function buildStageInput(
  stage: PromptTemplate["stage"],
  ctx: {
    question: string;
    sourceMaterial: string;
    frameJson: string | null;
    evidenceJson: string[];
    comparisonJson: string | null;
    critiqueJson: string | null;
    synthesisRaw?: string | null;
  },
): Record<string, unknown> {
  switch (stage) {
    case "frame":
      return { question: ctx.question, context: ctx.sourceMaterial.slice(0, 4000) };
    case "checks":
      return { framed: ctx.frameJson ?? ctx.question, sources: ctx.sourceMaterial.slice(0, 2000) };
    case "evidence":
      return { question: ctx.question, content: ctx.sourceMaterial.slice(0, 12_000) };
    case "comparison":
      return { question: ctx.question, evidence: ctx.evidenceJson.join("\n") };
    case "critique":
      return { question: ctx.question, evidence: ctx.evidenceJson.join("\n") };
    case "synthesis":
      return { question: ctx.question, evidence: ctx.evidenceJson.join("\n"), comparison: ctx.comparisonJson ?? "", critique: ctx.critiqueJson ?? "" };
    case "edits":
      return { design: ctx.synthesisRaw ?? ctx.comparisonJson ?? ctx.question, sources: ctx.sourceMaterial.slice(0, 8000) };
  }
}

/** Validate proposed evidence strictly against the frozen source snapshots. */
function validateFrozenEvidence(
  db: Database.Database,
  sources: SourceService,
  branchId: string,
  raw: string,
  sourceRefs: FrozenSourceRef[],
  runId: string,
): { evidenceIds: string[]; rejected: number } {
  const repo = new Repository(db);
  const evidenceIds: string[] = [];
  let rejected = 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { evidenceIds, rejected: 1 };
  }
  const items = (parsed as { evidence?: Array<{ sourceLocator?: string; excerpt?: string; claim?: string }> }).evidence;
  if (!Array.isArray(items)) return { evidenceIds, rejected: 1 };

  for (const item of items) {
    const locator = item.sourceLocator ?? "";
    const excerpt = item.excerpt ?? "";
    if (excerpt.trim().length === 0 || sourceRefs.length === 0) {
      rejected += 1;
      continue;
    }
    let matchedFile: { path: string; content: string } | null = null;
    let matchedSourceId: string | null = null;
    let matchedVersionId: string | null = null;
    outer: for (const ref of sourceRefs) {
      const snap = sources.getSnapshot(ref.versionId);
      if (!snap) continue;
      for (const file of snap.files) {
        if (file.excluded) continue;
        const locatorNamesFile =
          locator.length > 0 && (file.path === locator || file.path.endsWith(locator) || locator.endsWith(file.path));
        if (!locatorNamesFile) continue;
        if (!file.content.includes(excerpt)) continue;
        matchedFile = { path: file.path, content: file.content };
        matchedSourceId = ref.sourceId;
        matchedVersionId = ref.versionId;
        break outer;
      }
    }
    if (!matchedFile || !matchedSourceId || !matchedVersionId) {
      rejected += 1;
      continue;
    }
    const evidence = sources.addEvidence({
      sourceId: matchedSourceId,
      versionId: matchedVersionId,
      branchId,
      locator: matchedFile.path,
      excerpt,
      captureMethod: "direct_read",
    });
    persistEvidence(db, evidence);
    evidenceIds.push(evidence.id);
    repo.appendEventAuto(runId, "evidence.added", {
      evidenceId: evidence.id,
      locator: evidence.locator,
      excerptDigest: sha256(excerpt).slice(0, 16),
    });
  }
  return { evidenceIds, rejected };
}

function renderInvestigationAnswer(
  workScope: "investigate" | "review" | "write",
  parts: {
    question: string;
    evidenceJson: string[];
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
  if (parts.evidenceJson.length > 0) {
    lines.push("", "## Evidence", "", ...parts.evidenceJson.map((id) => `- ${id}`));
  }
  if (stopReason) {
    lines.push("", `> Stopped: ${stopReason}${partial ? " (partial report from stored findings)" : ""}`);
  }
  if (lines.length === 0) {
    lines.push("No supported answer could be produced within the authorized budget. See the run events for what was attempted.");
  }
  return lines.join("\n");
}
