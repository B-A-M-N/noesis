/** Run settlement (G-1): executor-owned outcome derivation, document
 * publishing, and fenced finalization — extracted verbatim from
 * runInvestigation's settlement phase with the closure environment explicit:
 * `ctx` carries the immutable run bindings, `state` the mutable accumulators
 * (same fields, same mutation points, same order). Includes the §3.3/§4.2
 * coverage resolution from investigation/coverage.ts. */
import type Database from "better-sqlite3";
import type { EffortSelection, ProviderAdapter } from "@noesis/contracts";
import type { SourceService } from "@noesis/sources";
import { newId } from "@noesis/sources/util";
import type { InvestigationOutcome } from "@noesis/runtime";
import { validateEditPlan } from "@noesis/runtime";
import { EditGenerationOutput } from "@noesis/runtime";
import { renderInvestigationAnswer, formatCoverageSummary, renderEdits } from "../investigation-report.js";
import { Repository } from "../../db/repository.js";
import type { LeaseToken } from "../dispatch-attempt.js";
import { readResourceKey, type RemoteReceipt } from "../investigation-plan.js";
import { safeParseArgs } from "./coverage.js";
import type { InvestigationState } from "./types.js";

/** Immutable run bindings the settlement phase reads. */
export interface SettlementContext {
  db: Database.Database;
  repo: Repository;
  runId: string;
  chatId: string;
  branchId: string;
  assistantMessageId: string;
  userId: string;
  sources: SourceService;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  effortSelection: EffortSelection;
  workScope: "investigate" | "review" | "write" | "workflow";
  frozen: { writeFormat?: string | null };
  signal: AbortSignal;
  lease?: LeaseToken;
  question: string;
  stages: string[];
  budget: { maxModelCalls: number; maxToolReads: number; maxWallClockMs: number };
  startedAt: number;
  priorActiveMs: number;
  hasDeadline: boolean;
  materialFileCount: number;
  /** Exact paths of the frozen material — the authoritative target-binding
   * manifest for edit-plan validation (P1-02: existing/proposed resolution). */
  materialFilePaths: string[];
  bindingId: string | null;
}

/** Mutates state + persists the run outcome. Returns the facade's return
 * value inputs (terminalState, documentId, stopReason) plus the answer text. */
export function settleInvestigation(
  ctx: SettlementContext,
  state: InvestigationState,
): { answer: string; terminalState: string; documentId: string | null; stopReason: string | null } {
  const {
    evidencePackets, inaccessibleSources, coverageLimits, evidenceJson,
    comparisonJson, critiqueJson, frameJson, synthesisRaw, editsRaw,
  } = state;
  // `partial` / `stopReason` are ASSIGNED by this phase — always accessed via
  // state.* so the writes land on the caller's InvestigationState.


  // §3.3: only an omission at an authoritative coverage stage (evidence; edits for write)
  // means full file coverage is incomplete. Planning-summary truncation alone (frame/checks
  // windows are smaller by design) does not taint the run's coverage claim.
  const evidenceOmitted = state.stageWindows.evidence === true;
  const editsOmitted = state.stageWindows.edits === true;
  if ((evidenceOmitted || editsOmitted) && state.stopReason !== "cancelled") {
    const msg = "One or more scoped files exceeded the stage context window and had omitted middle sections; full file coverage is incomplete.";
    if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
    state.partial = true;
    state.stopReason = state.stopReason ?? "Scoped source truncated (middle omitted)";
  }

  // §4.2: peer-truncated reads resolve per pagination chain, not per receipt.
  // A chain (same resource, same execution, offsets chaining through
  // nextOffset) is closed only when some authorized response in the run covers
  // the advertised next position. Anything else — missing page, cycle, overlap
  // hiding a gap, conflicting revisions/peers, failed read, host clipping —
  // stays an unresolved coverage limit. Host-window cuts alone stay silent.
  if (state.stopReason !== "cancelled") {
    type Page = { receipt: RemoteReceipt; start: number | null; end: number | null; truncated: boolean };
    // Group by resource identity (source/version/peer/tool/stable-args). Pages
    // of one resource read in one run-stage stream chain across tool rounds;
    // a page served by a different peer, produced by a different tool, or
    // carrying different stable arguments (e.g. a different ref) is a
    // different resource and can neither close another read's continuation
    // nor share its chain. The path for user-facing text comes from the
    // receipt, never from parsing an internal group key.
    const groups = new Map<string, Page[]>();
    for (const r of state.remoteReceipts) {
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
          if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
          if (!state.truncatedSources.includes(path)) state.truncatedSources.push(path);
          state.partial = true;
          state.stopReason = state.stopReason ?? msg;
          continue;
        }
        if (!meta.peerTruncated) continue;
        const next = page.receipt.readMeta.nextOffset;
        if (next == null) {
          // Truncated but the peer advertised no continuation position: unknown
          // semantics — cannot prove coverage.
          const msg = `Authorized tool read of ${path} was truncated and advertised no continuation position; coverage of the remainder is unknown.`;
          if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
          if (!state.truncatedSources.includes(path)) state.truncatedSources.push(path);
          state.partial = true;
          state.stopReason = state.stopReason ?? `Tool read truncated for ${path}`;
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
          if (!state.coverageLimits.includes(msg)) state.coverageLimits.push(msg);
          if (!state.truncatedSources.includes(path)) state.truncatedSources.push(path);
          state.partial = true;
          state.stopReason = state.stopReason ?? `Tool read truncated for ${path}`;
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
  const requestedWriteFormat = (ctx.frozen.writeFormat as string | null) ?? null;
  const documentFormat = ["design", "decision_record", "implementation_brief", "exact_edits", "custom"].includes(requestedWriteFormat ?? "")
    ? (requestedWriteFormat as string)
    : "markdown";
  if (ctx.workScope === "write" && (state.synthesisRaw || state.editsRaw)) {
    try {
      const synth = state.synthesisRaw ? (JSON.parse(state.synthesisRaw) as { answer?: string; supportedByEvidence?: string[] }) : null;
      const editsObj = state.editsRaw ? (JSON.parse(state.editsRaw) as { edits?: unknown[] }) : null;
      const rawEditRecords = Array.isArray(editsObj?.edits) ? editsObj.edits : Array.isArray(editsObj) ? editsObj : [];
      // B2 (review §B2): the model-authored plan is VALIDATED before it can
      // reach a persisted document — duplicate IDs, dangling edges, cycles,
      // invented observed-tests and unbindable targets are surfaced (and
      // cycle edges cut), and any "observed" test status is demoted to
      // proposed. The document carries the human-readable validated cards;
      // the raw JSON dump is gone (the machine-readable records live in
      // edit_records_json, which is the one durable copy).
      const editParse = EditGenerationOutput.safeParse({ edits: rawEditRecords });
      let editRecords: unknown[] = [];
      let editPlanSection: string | null = null;
      if (editParse.success) {
        // P1-02: bind targets against the FROZEN material manifest — an
        // "existing" target must exist in the scoped files and a "proposed"
        // file must not. Without this the classification was unvalidated.
        const plan = validateEditPlan(editParse.data, new Set(ctx.materialFilePaths));
        editRecords = plan.edits;
        if (plan.issues.length > 0) {
          // Validation findings are executor-owned facts: a plan with
          // unresolved issues marks the run partial — the deliverable is
          // not silently presented as clean.
          state.partial = true;
          const issueLines = plan.issues.map((i) => `- [${i.kind}] ${i.message}`);
          editPlanSection = ["## Edit plan validation", ...issueLines].join("\n");
        }
      } else {
        // Unparseable plan: keep the raw records for durability, mark partial.
        editRecords = rawEditRecords;
        state.partial = true;
        editPlanSection = "## Edit plan validation\n- Edit plan output failed schema validation; records retained unvalidated.";
      }
      // Explicit citation mapping (§F): the synthesis names the evidence IDs
      // that substantiate the answer. Unknown IDs (not among THIS run's
      // accepted packets) are rejected — the mapping cannot invent support.
      // This mapping — not substring matching — decides which sections bind
      // which claims.
      // §F: a MAPPING with only invalid IDs is not an empty claim — the
      // synthesis asserted ownership it cannot hold. That output is not
      // silently re-scoped: the run settles partial so the gap is explicit.
      const requestedEvidenceIds = Array.isArray(synth?.supportedByEvidence) ? synth!.supportedByEvidence : [];
      const unknownEvidenceIds = requestedEvidenceIds.filter((eid) => !state.evidencePackets.some((p) => p.id === eid));
      if (requestedEvidenceIds.length > 0 && unknownEvidenceIds.length === requestedEvidenceIds.length && state.evidencePackets.length > 0) {
        state.partial = true;
      }
      // P2-01: a MIXED mapping (some valid, some invented) previously dropped
      // the unresolved IDs silently — the answer kept citing support that no
      // evidence store row backs. Every unresolved ID is now disclosed as an
      // executor-owned limitation (chat + document share this list), and a
      // mapping with ANY unknown ID marks the run partial: the citation gap
      // is material, not cosmetic.
      if (unknownEvidenceIds.length > 0) {
        state.partial = true;
        const ids = unknownEvidenceIds.map((id) => `"${id}"`).join(", ");
        state.coverageLimits.push(`Citation gap: the synthesis cited evidence ${ids} that is not among this run's accepted evidence packets; those citations carry no verified support.`);
      }
      const citedEvidenceIds = new Set(
        requestedEvidenceIds.filter((eid) => state.evidencePackets.some((p) => p.id === eid)),
      );
      const sections: Array<{ id: string; title: string; text: string }> = [];
      if (synth?.answer) sections.push({ id: newId("sec"), title: "Synthesis", text: synth.answer });
      // §5/B2: the fenced-JSON dump is gone. The document carries the same
      // human-readable cards the chat renders (renderEdits), driven by the
      // VALIDATED records. An empty edits array carries no section.
      if (editsObj && editRecords.length > 0) {
        sections.push({ id: newId("sec"), title: "Exact edits", text: renderEdits(editRecords as never) });
      }
      if (editPlanSection) {
        sections.push({ id: newId("sec"), title: "Edit plan validation", text: editPlanSection });
      }
      const design = state.comparisonJson ? (JSON.parse(state.comparisonJson) as { recommendation?: string; rationale?: string }) : null;
      if (design?.recommendation) sections.push({ id: newId("sec"), title: "Design", text: `${design.recommendation}\n\n${design.rationale ?? ""}`.trim() });
      // §4.3: share the limitations disclosure between chat and document. A
      // partial document publishes its gaps; a document with nothing useful and
      // nothing supported is withheld entirely.
      const coverageSummary = formatCoverageSummary({
        inaccessibleSources,
        coverageLimits,
        stopReason: state.stopReason,
        partial: state.partial,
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
      const withholdUnsupported = state.sourceDependent && state.allProposalsRejected && state.acceptedEvidenceCount === 0;
      if (withholdUnsupported) {
        pendingDoc = null;
        documentId = null;
      } else if (sections.length > 0 && (hasSupportedContent || !state.partial)) {
        // Section→claim edges come ONLY from the explicit citation mapping
        // (§F): a cited packet's claim binds the Synthesis section that the
        // answer substantiates. No substring inference — an unrelated
        // editorial insertion can never fabricate attribution, and a
        // paraphrased restatement still binds through the explicit ID.
        pendingDoc = {
          docId: newId("doc"),
          sections,
          sectionClaims: [...citedEvidenceIds].map((eid) => {
            const packet = state.evidencePackets.find((p) => p.id === eid)!;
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
  const stepRows = ctx.db
    .prepare("SELECT kind, status FROM steps WHERE run_id = ? ORDER BY order_index")
    .all(ctx.runId) as Array<{ kind: string; status: string }>;
  const critiqueStep = stepRows.find((s) => s.kind === "critique");
  const synthesisStep = stepRows.find((s) => s.kind === "synthesis");
  const critiqueRan = critiqueStep != null;
  const critiqueCompleted = critiqueStep?.status === "complete";
  const plannedCritique = ctx.stages.includes("critique");
  // C1 (review §C1): independence compares the CRITIQUE author against the
  // PUBLISHED SYNTHESIS author — not the turn destination. The synthesis may
  // be independently routed via finalSynthesis; comparing against the turn
  // destination misreported independence in exactly that case. When either
  // identity cannot be established (e.g. a resumed run whose persisted
  // attempt records are unavailable), the honest answer is "unknown", never
  // an inferred same-model.
  const synthesisIdentity = state.routedSynthesisIdentity ?? { connectionId: ctx.connectionId, modelId: ctx.modelId };
  const reviewOutcome: InvestigationOutcome["review"] = {
    status: !plannedCritique ? "skipped" : critiqueCompleted ? "completed" : critiqueRan ? "partial" : "failed",
    independence: !critiqueRan
      ? "none"
      : state.routedCritiqueIdentity == null || state.routedSynthesisIdentity == null
        ? "unknown"
        : state.routedCritiqueIdentity.connectionId !== synthesisIdentity.connectionId || state.routedCritiqueIdentity.modelId !== synthesisIdentity.modelId
          ? "different-model"
          : "same-model",
    completedChecks: stepRows.filter((s) => s.status === "complete").map((s) => s.kind),
    unresolvedObjections: (() => {
      try {
        return state.critiqueJson ? ((JSON.parse(state.critiqueJson) as { disagreementsUnresolved?: string[] }).disagreementsUnresolved ?? []) : [];
      } catch {
        return [];
      }
    })(),
  };
  // C2 (review §C2): "sources inspected" counts UNIQUE source versions, not
  // packets. Multiple packets may quote one file, and a successful remote
  // read without an accepted claim is still an inspection — packets alone
  // undercount; packets+receipts overcount the same file twice.
  const uniqueSourceKeys = new Set<string>();
  for (const p of state.evidencePackets) {
    // Packets carry the attributed path; a path-keyed set keeps one file
    // with five excerpts a single inspected source.
    uniqueSourceKeys.add(`path:${p.sourceLocator}`);
  }
  for (const r of state.remoteReceipts) {
    // Remote reads key on the stable resource identity (server + tool +
    // stable args), version when present — repeated paginated reads of the
    // same resource stay one source.
    uniqueSourceKeys.add(`remote:${r.versionId ?? r.path}`);
  }
  const inspectedSourceCount = uniqueSourceKeys.size;
  const investigationOutcome: InvestigationOutcome = {
    status: state.partial ? (state.stopReason === "cancelled" ? "cancelled" : "partial") : "completed",
    review: reviewOutcome,
    coverage: {
      requestedSources: ctx.materialFileCount,
      inspectedSources: inspectedSourceCount,
      inaccessibleSources: [...inaccessibleSources],
      // C2: coverage limits (budget/stop reasons) stay in limitations;
      // truncatedSources holds only sources whose content was actually cut.
      truncatedSources: [...state.truncatedSources],
    },
    limitations: [
      ...(state.stopReason ? [state.stopReason] : []),
      ...(state.inaccessibleSources.length > 0 ? state.inaccessibleSources.map((s) => `inaccessible: ${s}`) : []),
      ...(state.allProposalsRejected ? [`all ${state.validatedRejectedCount} proposed evidence items were rejected`] : []),
      ...(synthesisStep?.status !== "complete" ? ["synthesis did not complete with validated output"] : []),
      // C2/P2-01: general coverage limits — including the citation-gap
      // disclosure — belong in the executor-owned outcome, not only in the
      // chat/document prose.
      ...state.coverageLimits.filter((l) => !l.startsWith("One or more scoped files")),
    ],
  };
  ctx.repo.runs.updateRunConsumed(ctx.runId, {
    ...JSON.parse(ctx.repo.runs.getRun(ctx.runId)?.consumed_json ?? "{}"),
    investigationOutcome,
  });
  ctx.repo.runs.appendEventAuto(ctx.runId, "activity", {
    summary: `outcome: ${investigationOutcome.status}; review ${reviewOutcome.status} (${reviewOutcome.independence}); ${inspectedSourceCount} sources inspected`,
    detail: { investigationOutcome },
  });

  // §4.3: one shared pure coverage-summary formatter for the assistant response
  // and the saved document, so a published document carries the same limitations
  // disclosure the chat shows (or is withheld when nothing supported survives).
  const answer = renderInvestigationAnswer(
    ctx.workScope === "workflow" ? "investigate" : ctx.workScope,
    {
      question: ctx.question,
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
    state.stopReason,
    state.partial,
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
  const runCancelled = ctx.repo.runs.getRun(ctx.runId)?.state === "cancelled";
  const timedOut = ctx.hasDeadline && ctx.signal.aborted && !runCancelled;
  const terminalState = timedOut ? "partial" : state.stopReason === "cancelled" ? "cancelled" : state.partial ? "partial" : "completed";
  if (timedOut && state.stopReason === "cancelled") state.stopReason = "active wall time limit reached";
  ctx.repo.runs.finalizeRunFenced({
    runId: ctx.runId,
    state: terminalState,
    error: state.stopReason,
    leaseOwner: ctx.lease?.owner,
    fencingGeneration: ctx.lease?.fencingGeneration,
    nowMs: Date.now(),
    assistantMessageId: ctx.assistantMessageId,
    finalContent: answer,
    messageStatus: state.partial ? "partial" : "complete",
    settingsPatch: { model: ctx.modelId, connectionId: ctx.connectionId, workScope: ctx.workScope, effort: ctx.effortSelection.effective ?? null },
    terminalPayload: { documentId, stopReason: state.stopReason },
    onAuthorized: pendingDoc
      ? () => {
          const now = new Date().toISOString();
          ctx.db.prepare(
            "INSERT INTO documents (id, chat_id, branch_id, title, format, current_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
          ).run(pendingDoc!.docId, ctx.chatId, ctx.branchId, `Write — ${ctx.question.slice(0, 60)}`, documentFormat, now, now);
          const versionId = newId("dv");
          // Artifact provenance: the generated revision records the run that
          // produced it and the binding under which that run executed — a
          // chat may hold runs under different authorities, so the version,
          // not the document, is the provenance unit (contract §3).
          ctx.db.prepare(
            "INSERT INTO document_versions (id, document_id, revision, author, base_revision, sections_json, edit_records_json, change_summary, created_at, origin_run_id, binding_id) VALUES (?, ?, 1, 'model', 0, ?, ?, 'Initial generated revision', ?, ?, ?)",
          ).run(
            versionId,
            pendingDoc!.docId,
            JSON.stringify(pendingDoc!.sections),
            JSON.stringify(pendingDoc!.editRecords),
            now,
            ctx.runId,
            ctx.bindingId,
          );
          // Bind the citation anchor AFTER the version row exists (FK):
          // citations on the producing answer must resolve through THIS
          // version, not "the first document on the branch" (§4, provenance).
          ctx.db.prepare("UPDATE runs SET generated_document_version_id = ? WHERE id = ?").run(versionId, ctx.runId);
          // Evidence → claims → deliverable (audit handoff): every validated
          // packet becomes a typed claim row linked to its excerpt, and the
          // decision/document version records a dependency edge on each
          // supporting claim. The exported revision can then name the exact
          // evidence and its frozen source version — a fresh reader no longer
          // needs the original session to verify what the answer relied on.
          for (const packet of state.evidencePackets.filter((p) => ctx.db.prepare("SELECT 1 FROM excerpts WHERE id = ?").get(p.id))) {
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
            ctx.db.prepare(
              "INSERT INTO claims (id, branch_id, statement, type, supporting_evidence_json, conflicting_evidence_json, dependencies_json, status, created_at) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?)",
            ).run(claimId, ctx.branchId, packet.claim, packet.claimType, JSON.stringify([packet.id]), packet.supportsOrConflicts === "conflicts" ? "disputed" : "supported", now);
            ctx.db.prepare(
              "INSERT INTO claim_evidence (claim_id, evidence_id, relation) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
            ).run(claimId, packet.id, packet.supportsOrConflicts);
            // Message-level link independent of any document (audit
            // restore-links): the reopened ANSWER must resolve its own
            // citations even when the run produced no deliverable.
            ctx.db.prepare(
              "INSERT OR IGNORE INTO message_claims (message_id, claim_id, relation) VALUES (?, ?, ?)",
            ).run(ctx.assistantMessageId, claimId, packet.supportsOrConflicts);
            ctx.db.prepare(
              "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'document_version', ?, 'claim', ?)",
            ).run(newId("dep"), versionId, claimId, now);
            const excerptRow = ctx.db.prepare("SELECT source_version_id FROM excerpts WHERE id = ?").get(packet.id) as { source_version_id: string } | undefined;
            if (excerptRow) {
              ctx.db.prepare(
                "INSERT INTO dependencies (id, from_id, from_kind, to_id, to_kind, created_at) VALUES (?, ?, 'claim', ?, 'source_version', ?)",
              ).run(newId("dep"), claimId, excerptRow.source_version_id, now);
            }
          }
          // Seed the section→claim map for revision 1 (§append): the
          // revision writer copies per section from here.
          for (const sc of pendingDoc!.sectionClaims) {
            ctx.db.prepare(
              "INSERT OR IGNORE INTO section_claims (version_id, section_id, claim_id, relation) VALUES (?, ?, ?, ?)",
            ).run(versionId, sc.sectionId, sc.claimId, sc.relation);
          }
          ctx.repo.runs.appendEventAuto(ctx.runId, "document.revised", { documentId: pendingDoc!.docId, revision: 1 });
        }
      : // No document produced: evidence-backed answers still publish their
        // claims with message-level links (§5 handoff) so the reopened
        // answer can cite what substantiates it.
        state.evidencePackets.length > 0
          ? () => {
              const now = new Date().toISOString();
              for (const packet of state.evidencePackets.filter((p) => ctx.db.prepare("SELECT 1 FROM excerpts WHERE id = ?").get(p.id))) {
                const claimId = newId("claim");
                ctx.db.prepare(
                  "INSERT INTO claims (id, branch_id, statement, type, supporting_evidence_json, conflicting_evidence_json, dependencies_json, status, created_at) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?)",
                ).run(claimId, ctx.branchId, packet.claim, packet.claimType, JSON.stringify([packet.id]), packet.supportsOrConflicts === "conflicts" ? "disputed" : "supported", now);
                ctx.db.prepare(
                  "INSERT INTO claim_evidence (claim_id, evidence_id, relation) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
                ).run(claimId, packet.id, packet.supportsOrConflicts);
                ctx.db.prepare(
                  "INSERT OR IGNORE INTO message_claims (message_id, claim_id, relation) VALUES (?, ?, ?)",
                ).run(ctx.assistantMessageId, claimId, packet.supportsOrConflicts);
              }
            }
          : undefined,
  });
  return { answer, terminalState, documentId, stopReason: state.stopReason };
}