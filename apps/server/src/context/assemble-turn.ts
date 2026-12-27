import type Database from "better-sqlite3";
import type { SourceService } from "@noesis/sources";
import type { PortableMessage, ContentPart } from "@noesis/contracts";
import { assembleRequest, type AssembledRequest } from "@noesis/runtime";
import { estimateTokens } from "@noesis/sources/util";
import { Repository } from "../db/repository.js";
import { findApplicableSummary, summarySystemPart } from "./compaction.js";
import type { BlobStore } from "../storage/blobs.js";

/** Compaction summary injected for this turn, when one applied. */
export interface CompactionSummaryInfo {
  summaryText: string;
  throughMessageId: string;
  summaryCoveredCount: number;
}

export interface FrozenSourceRef {
  sourceId: string;
  versionId: string;
}

export interface FrozenAttachmentRef {
  attachmentId: string;
  sourceId: string | null;
  sourceVersionId: string | null;
  blobRef: string | null;
  normalizedBlobRef?: string | null;
  filename: string;
  mimeType: string | null;
}

export interface AssembleTurnInput {
  chatId: string;
  branchId: string;
  /**
   * For dispatch: the submitted user message ID (ancestry walks strictly ABOVE it).
   * For unsent preview: pass `includeHeadMessageId` instead so the latest assistant
   * message IS included as history before the unsent draft.
   */
  parentMessageId?: string | null;
  /** For unsent preview: the current branch head message ID to include as the last history message. */
  includeHeadMessageId?: string | null;
  text: string;
  /** For dispatch: the executing run's own ID, excluded from the
   * prior-dispatch lookup (a run must not count as its own predecessor). */
  runIdHint?: string | null;
  sourceRefs?: FrozenSourceRef[];
  /** Legacy parallel arrays — converted only when unambiguous. */
  sourceScopeIds?: string[];
  sourceVersionIds?: string[];
  attachmentRefs?: FrozenAttachmentRef[];
  attachmentIds?: string[];
  imageSelectionsCount?: number;
  connectionId?: string | null;
  modelId?: string | null;
  detail?: "adaptive" | "brief" | "standard" | "comprehensive" | null;
  /** Instruction + pin snapshot captured at acceptance; execution NEVER
   * re-reads live tables for these (audit flow: a later pin or edited
   * personal instruction must not enter already-accepted queued work). */
  frozenInstructions?: Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }>;
  maxOutputTokens?: number | null;
  /** Effective reasoning level for this turn ("low"/"medium"/"high"/"max"/
   * null). Drives the analytical posture block so elevated effort scales
   * prompt depth, not just token budgets (audit Edit 1.1.3). */
  effort?: string | null;
  /** Whether sources or attachments carry evidence into scope. */
  evidenceInScope?: boolean;
  /** Preview/compaction-only override of the model's context window (the
   * models row wins for real dispatch; tests and "what if" previews use
   * this to exercise small windows). Never persisted. */
  contextTokensOverride?: number | null;
  /** Budget history against the conservative unknown-window floor even when
   * no model window is known (compaction preview). Without it, an unknown
   * window includes the full eligible history. */
  assumeBudgetWindow?: boolean;
  userId?: string | null;
  /** §behavioral: the EXACT frozen policy text from the accepted snapshot.
   * Preview and dispatch pass the same string (resolved by the ONE resolver);
   * execution passes the snapshot's stored `policyText` verbatim (review P0:
   * never re-rendered from the module registry). Absent = LEGACY execution —
   * no behavioral-policy block at all. This is distinct from an accepted
   * "default" profile, which DOES inject the core doctrine. */
  behavioralPolicyText?: string | null;
  /** §6 per-turn MCP selection (accepted snapshot): a concise instruction
   * describing the requested servers is derived from this at assembly. */
  mcpSelection?: { mode: "default" | "none" | "selected"; servers?: Array<{ serverId: string; name?: string; selectedToolNames?: string[] }> } | null;
  /** MCP display names resolved at acceptance, keyed by server ID — used
   * ONLY for the hint text, never as an execution identity. */
  mcpServerNames?: Record<string, string>;
}

export interface AssembleTurnResult extends AssembledRequest {
  modelContextTokens: number | null;
  effectiveOutputReserve: number;
  sourceTruncations: Array<{ sourceId: string; path: string; originalChars: number; keptChars: number }>;
  attachmentWarnings: Array<{ attachmentId: string; filename: string; reason: string }>;
  compactionSummary?: CompactionSummaryInfo;
  /** How many of the budget-omitted messages the injected summary covers (0 = none). */
  summaryCoveredCount: number;
}

const MAX_EXCERPT_CHARS = 8_000;

/**
 * Normalize frozen source references into explicit (sourceId, versionId) pairs.
 * Never shifts a parallel list when a version is missing.
 */
export function resolveFrozenSourceRefs(
  db: Database.Database,
  input: {
    sourceRefs?: FrozenSourceRef[];
    frozenSourceRefs?: FrozenSourceRef[];
    sourceScopeIds?: string[];
    sourceVersionIds?: string[];
  },
): FrozenSourceRef[] {
  if (input.sourceRefs && input.sourceRefs.length > 0) {
    return input.sourceRefs;
  }
  if (input.frozenSourceRefs && input.frozenSourceRefs.length > 0) {
    return input.frozenSourceRefs;
  }
  const scopeIds = input.sourceScopeIds ?? [];
  if (scopeIds.length === 0) return [];
  const versionIds = input.sourceVersionIds ?? [];
  if (versionIds.length === 0) {
    // Legacy record with no frozen versions: look up each source's version individually.
    const refs: FrozenSourceRef[] = [];
    for (const sourceId of scopeIds) {
      // rowid tiebreaker (P1-3): two ingests can share an observed_at
      // millisecond; rowid is monotonic so "latest" is deterministic.
      const row = db
        .prepare("SELECT id FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1")
        .get(sourceId) as { id: string } | undefined;
      if (!row) {
        throw new Error(`Source ${sourceId} has no available snapshot version`);
      }
      refs.push({ sourceId, versionId: row.id });
    }
    return refs;
  }
  if (versionIds.length !== scopeIds.length) {
    throw new Error(
      `Frozen source version list (${versionIds.length}) does not match source scope list (${scopeIds.length}); refusing ambiguous assignment`,
    );
  }
  return scopeIds.map((sourceId, idx) => ({
    sourceId,
    versionId: versionIds[idx]!,
  }));
}

/**
 * Authoritative request assembly shared by BOTH dispatch and read-only preview.
 * Takes explicitly resolved dependencies (db, sources, optional blobs) — no
 * worker instance, no preview singleton, zero side effects.
 */
/**
 * The one selection rule for standing instructions (D): personal
 * instructions, project instructions, and — for non-temporary chats —
 * global/project/chat memories. Shared by preview, chat dispatch and every
 * investigation stage so the preview and the actual outbound payloads agree.
 */
export function applicableInstructionParts(
  db: Database.Database,
  userId: string | null,
  chatId: string,
  projectId: string | null,
  temporary: boolean,
): string[] {
  const parts: string[] = [];
  if (userId) {
    const settingsRow = db
      .prepare("SELECT personal_instructions FROM settings WHERE user_id = ?")
      .get(userId) as { personal_instructions: string | null } | undefined;
    if (settingsRow?.personal_instructions) {
      parts.push(`User instructions: ${settingsRow.personal_instructions}`);
    }
    if (projectId) {
      const proj = db
        .prepare("SELECT instructions FROM projects WHERE id = ?")
        .get(projectId) as { instructions: string | null } | undefined;
      if (proj?.instructions) {
        parts.push(`Project instructions: ${proj.instructions}`);
      }
    }
    // Temporary chats never inject unrelated global/project/chat memories.
    if (!temporary) {
      const memories = db
        .prepare("SELECT content FROM memories WHERE user_id = ? AND scope = 'global' ORDER BY updated_at DESC, id ASC LIMIT 20")
        .all(userId) as Array<{ content: string }>;
      for (const m of memories) parts.push(`Remembered preference: ${m.content}`);

      if (projectId) {
        const projMemories = db
          .prepare("SELECT content FROM memories WHERE user_id = ? AND scope = 'project' AND scope_id = ? ORDER BY updated_at DESC, id ASC LIMIT 10")
          .all(userId, projectId) as Array<{ content: string }>;
        for (const m of projMemories) parts.push(`Project memory: ${m.content}`);
      }

      const chatMemories = db
        .prepare("SELECT content FROM memories WHERE user_id = ? AND scope = 'chat' AND scope_id = ? ORDER BY updated_at DESC, id ASC LIMIT 10")
        .all(userId, chatId) as Array<{ content: string }>;
      for (const m of chatMemories) parts.push(`Chat memory: ${m.content}`);
    }
  }

  // Pins render through exactly ONE path per request: assembleTurnContext's
  // pinnedItems (runtime emits them right after the system frame). Standing
  // instructions no longer duplicate project/chat pin text (check 9: a pin
  // ID appears exactly once per wire payload, counted across both paths).
  return parts;
}

/** The single ordered pin selection: project → chat → branch, stable by id. */
export function selectApplicablePins(
  db: Database.Database,
  scopes: { projectId: string | null; chatId: string | null; branchId: string | null },
): Array<{ id: string; scope: string; text: string }> {
  const out: Array<{ id: string; scope: string; text: string }> = [];
  const seen = new Set<string>();
  const grab = (scope: string, scopeId: string | null): void => {
    if (!scopeId) return;
    for (const p of db
      .prepare("SELECT id, text FROM pins WHERE scope = ? AND scope_id = ? ORDER BY created_at ASC, id ASC")
      .all(scope, scopeId) as Array<{ id: string; text: string }>) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        out.push({ id: p.id, scope, text: p.text });
      }
    }
  };
  grab("project", scopes.projectId);
  grab("chat", scopes.chatId);
  grab("branch", scopes.branchId);
  return out;
}

/** Branch-scoped pins for the given branch (called by the stage builder). */
export function branchPinParts(db: Database.Database, branchId: string): string[] {
  return selectApplicablePins(db, { projectId: null, chatId: null, branchId }).map((p) => `Pinned instruction: ${p.text}`);
}

export function assembleTurnContext(
  deps: { db: Database.Database; sources: SourceService; blobs?: BlobStore },
  input: AssembleTurnInput,
): AssembleTurnResult {
  const { db, sources, blobs } = deps;
  const repo = new Repository(db);

  const systemParts: string[] = [];
  const userId =
    input.userId ??
    ((db.prepare("SELECT id FROM users ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined)?.id ?? null);

  const chatRow = db
    .prepare("SELECT project_id, temporary FROM chats WHERE id = ?")
    .get(input.chatId) as { project_id: string | null; temporary: number } | undefined;

  // Applicable standing instructions: the ONE selection rule, shared with
  // the investigation stage builder (D) so preview and every execution mode
  // agree on what reaches the provider. A frozen snapshot (accepted turn)
  // takes precedence — acceptance records what the user chose; execution
  // can narrow it when access changes, never widen it.
  const frozenInstr = input.frozenInstructions?.filter((i) => i.kind === "instruction").map((i) => i.text) ?? null;
  systemParts.push(...(frozenInstr ?? applicableInstructionParts(db, userId, input.chatId, chatRow?.project_id ?? null, Boolean(chatRow?.temporary))));

  if (input.detail === "brief") {
    systemParts.push("Response detail: Brief. Give a concise, direct answer focusing on the conclusion and key facts without filler.");
  } else if (input.detail === "comprehensive") {
    systemParts.push("Response detail: Comprehensive. Cover the causal chain, supporting evidence, consequential edge cases, tradeoffs, tests, and limitations where material.");
  }

  // Analytical posture block (audit Edit 1.1.3): chat previously sent ZERO
  // analytical guidance for adaptive/standard detail — raising reasoning
  // from low to max changed token budgets but nothing about how the model
  // reasons or what the answer must contain. The block scales with effort
  // and detail; the base epistemic frame always applies (distinguish
  // evidence from inference, disclose unverifiable claims).
  if (input.evidenceInScope || input.detail === "comprehensive") {
    systemParts.push(
      "Analytical frame: distinguish clearly between what you observed in the provided material and what you infer or assume. Label assumptions as assumptions. If a claim about the material cannot be verified from what is present, say so explicitly instead of asserting it.",
    );
  }
  // §behavioral: the frozen (or preview-resolved) behavioral policy — core
  // doctrine + profile modules. Injected verbatim, ONCE, ahead of the
  // scope/effort blocks. Absent on legacy turns (no snapshot): those runs
  // never had a policy block.
  if (input.behavioralPolicyText) {
    systemParts.push(input.behavioralPolicyText);
  }
  const effortLevel = input.effort ?? null;
  if (effortLevel === "high" || effortLevel === "max") {
    systemParts.push(
      effortLevel === "max"
        ? "Depth instruction: reason at maximum depth. Surface second-order effects, failure modes, invariants that must not break, counterarguments and alternatives you rejected (with reasons), concrete citations to the attached sources, and the conditions under which the decision should be reversed. Prefer completeness over brevity."
        : "Depth instruction: reason carefully. Where material, surface second-order effects, failure modes, and counterarguments or alternatives; cite the attached sources concretely.",
    );
  }

  // §6 selection hint: the user explicitly picked servers for THIS turn.
  // Inform the model of the intent and the exact tool set available so it
  // can choose an appropriate approved tool. Execution identity stays the
  // accepted tool bindings; the hint is presentation of accepted authority.
  if (input.mcpSelection?.mode === "selected" && (input.mcpSelection.servers?.length ?? 0) > 0) {
    const names = input.mcpSelection.servers!.map(
      (s) => input.mcpServerNames?.[s.serverId] ?? s.name ?? s.serverId,
    );
    systemParts.push(
      `The user explicitly selected these MCP servers for this turn: ${names.join(", ")}. Use their available approved tools when they help fulfill the request; do not attempt to use tools from any other server.`,
    );
  } else if (input.mcpSelection?.mode === "none") {
    systemParts.push("No external MCP tools are available for this turn; answer from the conversation alone.");
  }

  // Ancestry walk:
  // - Dispatch mode (parentMessageId set): start strictly ABOVE the submitted user message.
  // - Preview mode (includeHeadMessageId set): include head message itself (e.g. last assistant answer).
  const chain: Array<{
    role: string;
    content: string;
    status: string;
    id: string;
    context_excluded: number;
    parts_json: string | null;
  }> = [];
  const visited = new Set<string>();
  let cursor: string | null = null;
  if (input.includeHeadMessageId !== undefined) {
    // Explicit null (e.g. a head-less branch or a direct assembly call)
    // falls back to the branch's current head so history assembly still
    // sees the branch ancestry.
    cursor = input.includeHeadMessageId ?? repo.conversations.getBranch(input.branchId)?.head_message_id ?? null;
  } else if (input.parentMessageId) {
    const parentRow = repo.conversations.getMessage(input.parentMessageId);
    cursor = parentRow?.parent_message_id ?? null;
  }

  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const row = repo.conversations.getMessage(cursor);
    if (!row) break;
    if (row.status !== "streaming") {
      chain.unshift({
        role: row.role,
        content: row.content,
        status: row.status,
        id: row.id,
        context_excluded: (row as { context_excluded?: number }).context_excluded ?? 0,
        parts_json: (row as { parts_json?: string | null }).parts_json ?? null,
      });
    }
    cursor = row.parent_message_id;
  }

  const history = chain
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
      messageId: m.id,
      parts: parseValidParts(m.parts_json),
    }));
  // Prompt-cache prerequisite: the history prefix must be BYTE-IDENTICAL
  // across turns of the same conversation, so order is pinned chronological
  // (oldest-first) regardless of how the branch chain was walked. The walk
  // unshifts each older ancestor ahead of the newer one, so chain is
  // already oldest-first — no reorder needed. assembleRequest expects
  // chronological input and omits the OLDEST overflow first.

  const excludedMessageIds = chain.filter((m) => m.context_excluded === 1).map((m) => m.id);

  // Applicable pins: the SAME selection object as the standing instructions
  // above — one rendering path per request, each ID exactly once. The
  // runtime renders pinnedItems after the system frame; systemParts no
  // longer duplicates project/chat pin text, so the wire carries each pin
  // exactly once and distinct pins with equal text stay distinct.
  const frozenPins = input.frozenInstructions?.filter((i) => i.kind === "pin");
  const pinnedItems = frozenPins
    ? frozenPins.map((p) => ({ id: p.id ?? "", text: p.text }))
    : selectApplicablePins(db, {
        projectId: chatRow?.project_id ?? null,
        chatId: input.chatId,
        branchId: input.branchId,
      }).map((p) => ({ id: p.id, text: p.text }));

  // Frozen source snapshots — strictly by explicit (sourceId, versionId) pair.
  const sourceBlocks: string[] = [];
  const sourceTruncations: Array<{ sourceId: string; path: string; originalChars: number; keptChars: number }> = [];
  const sourceRefs = resolveFrozenSourceRefs(db, input);

  for (const ref of sourceRefs) {
    // Verify the snapshot actually belongs to this sourceId
    const verRow = db
      .prepare("SELECT source_id FROM source_versions WHERE id = ?")
      .get(ref.versionId) as { source_id: string } | undefined;
    if (verRow && verRow.source_id !== ref.sourceId) {
      throw new Error(`Frozen version ${ref.versionId} does not belong to source ${ref.sourceId}`);
    }
    // Live scope check in SQL BEFORE any cached byte is read (audit
    // continuity): deletion must be authoritative even while the in-memory
    // snapshot survives — queued work must refuse the deleted material
    // instead of silently dispatching it.
    const liveRow = db.prepare("SELECT id FROM sources WHERE id = ?").get(ref.sourceId);
    if (!liveRow) {
      throw new Error(`Source ${ref.sourceId} was deleted after this turn was accepted; remove it from the composer and resend`);
    }
    const snap = sources.getSnapshot(ref.versionId);
    if (!snap) {
      throw new Error(
        `Frozen source version ${ref.versionId} for ${ref.sourceId} is unavailable; the run cannot proceed with silently different content`,
      );
    }
    // Multi-turn source elision REMOVED (audit Edit 0.2): the "# unchanged
    // since last analysis" path replaced file contents on Turn 2+ even
    // though Turn 1's sourceBlocks were injected ephemerally into the
    // outbound request and NEVER persisted into messages.content — the
    // model lost the actual source text while the wire claimed it was
    // still in context. Until sources are either persisted as transcript
    // context or reachable through built-in source read tools, every turn
    // re-ships the full (excerpted) snapshot. The elision's prior-run
    // lookup also scanned runs.frozen_input_json with an unindexed LIKE.
    for (const file of snap.files) {
      if (file.excluded) continue;
      if (file.content.length > MAX_EXCERPT_CHARS) {
        sourceTruncations.push({
          sourceId: ref.sourceId,
          path: file.path,
          originalChars: file.content.length,
          keptChars: MAX_EXCERPT_CHARS,
        });
        sourceBlocks.push(`--- ${file.path} ---\n${file.content.slice(0, MAX_EXCERPT_CHARS)}\n[truncated]`);
      } else {
        sourceBlocks.push(`--- ${file.path} ---\n${file.content}`);
      }
    }
  }

  // Attachments — use frozen refs or resolve from DB with scope recheck, never silently dropping plain files.
  const attachmentBlocks: string[] = [];
  const imageParts: ContentPart[] = [];
  const attachmentWarnings: Array<{ attachmentId: string; filename: string; reason: string }> = [];
  // Frozen refs bypass ID lookup but MUST still prove liveness at dispatch
  // time: a deleted attachment (or its source) cannot ride a frozen
  // reference into a request (§2).
  const liveAttachment = (attachmentId: string): boolean =>
    db.prepare("SELECT 1 FROM attachments WHERE id = ?").get(attachmentId) != null;

  const attRefs: FrozenAttachmentRef[] =
    input.attachmentRefs && input.attachmentRefs.length > 0
      ? input.attachmentRefs.map((ref) => {
          if (!liveAttachment(ref.attachmentId)) {
            throw new Error(`Attachment ${ref.attachmentId} (${ref.filename}) is unavailable or revoked`);
          }
          // Its backing source row must still exist when one is claimed.
          if (ref.sourceId && !db.prepare("SELECT 1 FROM sources WHERE id = ?").get(ref.sourceId)) {
            throw new Error(`Attachment ${ref.attachmentId} (${ref.filename}) is unavailable or revoked`);
          }
          return ref;
        })
      : (input.attachmentIds ?? []).map((attachmentId) => {
          const row = db
            .prepare(
              "SELECT id, source_id, source_version_id, blob_ref, normalized_blob_ref, filename, mime_type, chat_id, project_id FROM attachments WHERE id = ?",
            )
            .get(attachmentId) as
            | {
                id: string;
                source_id: string | null;
                source_version_id: string | null;
                blob_ref: string | null;
                normalized_blob_ref: string | null;
                filename: string;
                mime_type: string | null;
                chat_id: string | null;
                project_id: string | null;
              }
            | undefined;
          if (!row) {
            throw new Error(`Attachment ${attachmentId} is unavailable or revoked`);
          }
          // Scope recheck at dispatch time (revocation between selection and dispatch).
          const inScope =
            row.chat_id === input.chatId ||
            (row.chat_id === null && row.project_id === null) ||
            (row.project_id !== null && row.project_id === chatRow?.project_id);
          if (!inScope) {
            throw new Error(`Attachment ${attachmentId} is no longer in scope for this chat`);
          }
          return {
            attachmentId: row.id,
            sourceId: row.source_id,
            sourceVersionId: row.source_version_id,
            blobRef: row.blob_ref,
            normalizedBlobRef: row.normalized_blob_ref,
            filename: row.filename,
            mimeType: row.mime_type,
          };
        });

  for (const att of attRefs) {
    if (att.sourceId) {
      const snap = att.sourceVersionId
        ? sources.getSnapshot(att.sourceVersionId)
        : sources.latestSnapshot(att.sourceId);
      if (!snap) {
        if (att.sourceVersionId) {
          throw new Error(`Frozen attachment version ${att.sourceVersionId} for ${att.filename} is unavailable`);
        }
        attachmentWarnings.push({ attachmentId: att.attachmentId, filename: att.filename, reason: "No indexed content" });
        continue;
      }
      for (const file of snap.files) {
        if (file.excluded) continue;
        const content =
          file.content.length > MAX_EXCERPT_CHARS
            ? `${file.content.slice(0, MAX_EXCERPT_CHARS)}\n[truncated]`
            : file.content;
        attachmentBlocks.push(`--- ${att.filename} / ${file.path} ---\n${content}`);
      }
    } else if ((att.normalizedBlobRef || att.blobRef) && blobs && (att.mimeType === "image/png" || att.mimeType === "image/jpeg")) {
      // Always prefer the metadata-stripped normalized derivative for model transmission (§1C).
      const targetRef = att.normalizedBlobRef ?? att.blobRef!;
      const raw = blobs.get(targetRef);
      const wireMime = att.normalizedBlobRef && att.normalizedBlobRef !== att.blobRef ? "image/png" : att.mimeType;
      if (raw && raw.byteLength > 0) {
        imageParts.push({
          kind: "image",
          data: Buffer.from(raw).toString("base64"),
          mediaType: wireMime,
        });
      } else {
        attachmentWarnings.push({ attachmentId: att.attachmentId, filename: att.filename, reason: "Image blob missing" });
      }
    } else if (att.blobRef && blobs && isTextLikeMime(att.mimeType, att.filename)) {
      const text = blobs.getText(att.blobRef);
      if (text != null) {
        const content =
          text.length > MAX_EXCERPT_CHARS ? `${text.slice(0, MAX_EXCERPT_CHARS)}\n[truncated]` : text;
        attachmentBlocks.push(`--- ${att.filename} ---\n${content}`);
      } else {
        attachmentWarnings.push({ attachmentId: att.attachmentId, filename: att.filename, reason: "Attachment blob missing" });
      }
    } else {
      attachmentWarnings.push({
        attachmentId: att.attachmentId,
        filename: att.filename,
        reason: `Unsupported attachment format (${att.mimeType ?? "unknown"}) for plain text extraction`,
      });
    }
  }

  // Look up real model capability limits instead of hardcoded null/4096/2000.
  let modelContextTokens: number | null = null;
  let modelMaxOutput: number | null = null;
  if (input.connectionId && input.modelId) {
    const modelRow = db
      .prepare("SELECT context_tokens, max_output_tokens FROM models WHERE connection_id = ? AND model_id = ?")
      .get(input.connectionId, input.modelId) as { context_tokens: number | null; max_output_tokens: number | null } | undefined;
    if (modelRow) {
      modelContextTokens = modelRow.context_tokens;
      modelMaxOutput = modelRow.max_output_tokens;
    }
  }
  const effectiveOutputReserve = input.maxOutputTokens ?? modelMaxOutput ?? 4096;
  // Account for binary image + region crop context overhead (~1,000 tokens per image/region).
  const overheadReserve = 1024 + (imageParts.length + (input.imageSelectionsCount ?? 0)) * 1000;
  // Unknown-window guard (cost workstream §2): when the catalog has no
  // context_tokens for the destination model, do NOT include the entire
  // eligible history — that risks provider-side truncation of the newest
  // content and pays for tokens that cannot help. Budget history against a
  // conservative floor (32k input) instead; system/pins/sources/request
  // still take precedence over old history in assembleRequest.
  const UNKNOWN_CONTEXT_FLOOR = 32_000;
  // An explicit override (compaction preview) or a known model window budgets
  // the history; with neither, the window is UNKNOWN — the report labels the
  // estimate as such and the full eligible history is included.
  const effectiveContextTokens = input.contextTokensOverride ?? modelContextTokens ?? (input.assumeBudgetWindow ? UNKNOWN_CONTEXT_FLOOR : null);

  const request = {
    history: history.map((h) => ({ role: h.role, content: h.content, messageId: h.messageId })),
    excludedMessageIds,
    pinnedItems,
    currentRequest: input.text,
    systemParts,
    sourceBlocks,
    attachmentBlocks,
    contextTokens: effectiveContextTokens,
    outputReserve: effectiveOutputReserve,
    overheadReserve,
  };
  let assembled = assembleRequest(request);
  let compactionSummary: CompactionSummaryInfo | undefined;
  // The history packer may keep short, older messages around larger omissions.
  // Only accept a summary ending on a budget omission. Repack the suffix
  // before expanding tool pairs so every covered row leaves as a unit.
  const eligibleEnds = new Set(assembled.report.omitted
    .filter((row) => row.reason === "omitted: context budget")
    .map((row) => row.messageId));
  if (eligibleEnds.size && effectiveContextTokens != null) {
    const ids = history.map((row) => row.messageId);
    const hit = findApplicableSummary(db, input.chatId, input.branchId, ids, eligibleEnds);
    if (hit) {
      const count = ids.indexOf(hit.throughMessageId) + 1;
      const label = summarySystemPart(hit.summary, hit.throughMessageId);
      const tokens = estimateTokens(label);
      const newest = assembled.report.includedMessageIds.at(-1);
      const covered = ids.slice(0, count);
      const prefix = new Set(covered);
      const remaining = request.history.slice(count);
      // Essential cost from the FIRST pass's report (audit Edit 2.3.3): the
      // old code re-ran the full assembly with empty history just to read
      // this number — up to 3 full assembly passes per turn.
      const essential = assembled.report.essentialTokens;
      if (newest && !prefix.has(newest) &&
          essential + tokens + overheadReserve + effectiveOutputReserve <= effectiveContextTokens) {
        const packed = assembleRequest({
          ...request, history: remaining, overheadReserve: overheadReserve + tokens,
        });
        if (packed.report.includedMessageIds.includes(newest)) {
          const summary: PortableMessage = { role: "system", parts: [{ kind: "text", text: label }] };
          assembled = {
            ...packed,
            messages: [summary, ...packed.messages],
            report: {
              ...packed.report,
              systemParts: packed.report.systemParts + 1,
              tokenEstimate: packed.report.tokenEstimate + tokens,
              omitted: [
                ...covered.map((messageId) => ({ messageId, reason: "covered by summary" })),
                ...packed.report.omitted,
              ],
            },
          };
          compactionSummary = { summaryText: hit.summary, throughMessageId: hit.throughMessageId, summaryCoveredCount: count };
        }
      }
    }
  }

  // Preserve correlated tool_call/tool_result pairs from persisted parts_json
  // on included assistant turns. Keyed by STABLE message ID — identical text
  // on two assistant turns ("Done") must never cross-contaminate their tool
  // history (round-4 review P2).
  const enrichedMessages: PortableMessage[] = [];
  const excludedSet = new Set(excludedMessageIds);
  const partsByMessageId = new Map<string, ContentPart[]>();
  for (const h of history) {
    if (!excludedSet.has(h.messageId) && h.role === "assistant" && h.parts && h.parts.length > 0) {
      partsByMessageId.set(h.messageId, h.parts);
    }
  }
  for (const msg of assembled.messages) {
    const firstPart = msg.parts[0];
    const savedParts = msg.messageId ? partsByMessageId.get(msg.messageId) : undefined;
    if (msg.role === "assistant" && msg.parts.length === 1 && firstPart?.kind === "text") {
      if (savedParts && hasBalancedToolPairs(savedParts)) {
        const toolCalls = savedParts.filter((p) => p.kind === "tool_call");
        const toolResults = savedParts.filter((p) => p.kind === "tool_result");
        const textParts = savedParts.filter((p) => p.kind === "text");
        if (toolCalls.length > 0 && toolResults.length > 0) {
          enrichedMessages.push({ role: "assistant", parts: [...textParts, ...toolCalls] });
          for (const tr of toolResults) {
            enrichedMessages.push({ role: "tool", parts: [tr] });
          }
          // If the final assistant answer text wasn't in textParts, emit it as the concluding assistant turn
          if (firstPart.text && !textParts.some((tp) => tp.kind === "text" && tp.text === firstPart.text)) {
            enrichedMessages.push(msg);
          }
          continue;
        }
      }
    }
    enrichedMessages.push(msg);
  }

  // Attach validated binary image parts to the final user turn (or create one if image-only).
  if (imageParts.length > 0) {
    let lastUserIdx = -1;
    for (let i = enrichedMessages.length - 1; i >= 0; i--) {
      if (enrichedMessages[i]!.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      const target = enrichedMessages[lastUserIdx]!;
      enrichedMessages[lastUserIdx] = { ...target, parts: [...target.parts, ...imageParts] };
    } else {
      enrichedMessages.push({ role: "user", parts: imageParts });
    }
  }

  return {
    ...assembled,
    messages: enrichedMessages,
    modelContextTokens,
    effectiveOutputReserve,
    sourceTruncations,
    attachmentWarnings,
    ...(compactionSummary ? { compactionSummary } : {}),
    summaryCoveredCount: compactionSummary?.summaryCoveredCount ?? 0,
  };
}

function parseValidParts(raw: string | null): ContentPart[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed as ContentPart[];
  } catch {
    return null;
  }
}

/** Ensure we never emit an orphan tool_call without its matching tool_result. */
function hasBalancedToolPairs(parts: ContentPart[]): boolean {
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const p of parts) {
    if (p.kind === "tool_call") callIds.add(p.id);
    if (p.kind === "tool_result") resultIds.add(p.callId);
  }
  if (callIds.size === 0) return false;
  for (const id of callIds) {
    if (!resultIds.has(id)) return false;
  }
  return true;
}

function isTextLikeMime(mimeType: string | null, filename: string): boolean {
  if (mimeType) {
    if (mimeType.startsWith("text/") || mimeType === "application/json" || mimeType === "application/xml") {
      return true;
    }
  }
  return /\.(txt|md|json|csv|ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|yaml|yml|toml|xml|html|css|sql|sh)$/i.test(filename);
}
