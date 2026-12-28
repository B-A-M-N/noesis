import type { Repository } from "../db/repository.js";
import type { ServerContext } from "../context.js";
import { defaultBudgetFor, INVESTIGATION_STAGES } from "@noesis/runtime";
import { McpAllowOnce, McpSelection } from "@noesis/contracts";
import type { ConnectionKind, EffortRequest, TurnRequest } from "@noesis/contracts";
import { createHash } from "node:crypto";
import { lookupEffortPreference, resolveModelEffort } from "./resolve-model-settings.js";
import { resolveBehavioralPolicy } from "../behavioral/resolve.js";
import { applicableInstructionParts, selectApplicablePins } from "../context/assemble-turn.js";
import { buildAcceptedInput } from "../runs/accepted-input.js";
import { encodeToolAlias } from "@noesis/sources";

function digest(obj: unknown): string {
  return createHash("sha256").update(JSON.stringify(obj)).digest("hex");
}

/**
 * Turn acceptance: everything between a validated TurnRequest and the
 * repository transaction. Owns reference checks, scope eligibility, model
 * resolution, reasoning resolution and the frozen input. Owns no HTTP
 * concerns — routes translate the returned outcome into statuses.
 *
 * Dependencies arrive narrowed: the repository, the source service and the db
 * handle only. Nothing here starts inference or builds prompts.
 */
export type AcceptTurnResult =
  | { outcome: "not_found"; message: string }
  | { outcome: "unprocessable"; message: string; details?: unknown }
  | { outcome: "conflict"; message: string; details?: unknown }
  | { outcome: "accepted"; response: Record<string, unknown> }
  | { outcome: "replayed"; response: Record<string, unknown> };

export interface FrozenImageSelection {
  selectionId: string;
  revisionId: string;
  assetId: string;
  parentAttachmentId: string | null;
  label: string;
  note: string;
  kind: string;
  bbox: { x: number; y: number; width: number; height: number };
  blobRef: string;
  maskBlobRef: string | null;
  delivery: "crop" | "crop_and_overview" | "full";
}

export type ResolveImageSelectionsResult =
  | {
      ok: true;
      selections: FrozenImageSelection[];
      suppressedParentAttachmentIds: Set<string>;
      effectiveAttachmentIds: string[];
    }
  | {
      ok: false;
      outcome: "not_found" | "conflict" | "unprocessable";
      message: string;
      details?: Record<string, unknown>;
    };

/**
 * Shared read-only validation and resolution for image region selections,
 * parent-attachment suppression, and vision capability enforcement.
 * Used identically by both `POST /chats/:id/context/preview` and `acceptTurn`
 * so preview and actual turn submission always agree.
 */
export function resolveTurnImageSelections(
  db: ServerContext["db"],
  input: {
    userId: string;
    chatId: string;
    chatProjectId: string | null;
    attachmentIds: string[];
    imageSelections: Array<{
      selectionId: string;
      revisionId?: string;
      delivery?: "crop" | "crop_and_overview" | "full";
    }>;
    connectionId: string | null;
    modelId: string | null;
  },
): ResolveImageSelectionsResult {
  const selections: FrozenImageSelection[] = [];
  const cropParents = new Set<string>();
  const nonCropParents = new Set<string>();

  for (const ref of input.imageSelections) {
    const sel = db
      .prepare(
        `SELECT s.id, s.revision_id, s.label, s.note, s.kind, s.bbox_json, s.mask_blob_ref,
                r.asset_id, r.blob_ref, a.chat_id AS asset_chat_id, a.project_id AS asset_project_id,
                a.attachment_id AS asset_attachment_id
         FROM image_selections s
         JOIN image_revisions r ON r.id = s.revision_id
         JOIN image_assets a ON a.id = r.asset_id
         WHERE s.id = ? AND a.owner_user_id = ?`,
      )
      .get(ref.selectionId, input.userId) as
      | {
          id: string;
          revision_id: string;
          label: string;
          note: string;
          kind: string;
          bbox_json: string;
          mask_blob_ref: string | null;
          asset_id: string;
          blob_ref: string;
          asset_chat_id: string | null;
          asset_project_id: string | null;
          asset_attachment_id: string | null;
        }
      | undefined;
    if (!sel) {
      return { ok: false, outcome: "not_found", message: `Image selection ${ref.selectionId} not found` };
    }
    const sameChat = sel.asset_chat_id != null && sel.asset_chat_id === input.chatId;
    const sameProject =
      sel.asset_project_id != null && input.chatProjectId != null && sel.asset_project_id === input.chatProjectId;
    const personalUnscoped = sel.asset_chat_id === null && sel.asset_project_id === null;
    if (!sameChat && !sameProject && !personalUnscoped) {
      return {
        ok: false,
        outcome: "not_found",
        message: `Image selection ${ref.selectionId} belongs to another chat or project and requires explicit transfer`,
      };
    }
    if (ref.revisionId && ref.revisionId !== sel.revision_id) {
      return {
        ok: false,
        outcome: "conflict",
        message: `Image selection ${ref.selectionId} does not match revision ${ref.revisionId}`,
      };
    }
    if ((sel.kind === "lasso" || sel.kind === "brush") && !sel.mask_blob_ref) {
      return {
        ok: false,
        outcome: "unprocessable",
        message: `Freehand ${sel.kind} selection ${sel.label} has no rasterized mask; reselect the region before sending`,
      };
    }
    const parsedBox = JSON.parse(sel.bbox_json) as { x: number; y: number; width: number; height: number };
    const delivery = ref.delivery ?? "crop";
    if (sel.asset_attachment_id) {
      if (delivery === "crop") cropParents.add(sel.asset_attachment_id);
      else nonCropParents.add(sel.asset_attachment_id);
    }
    selections.push({
      selectionId: sel.id,
      revisionId: sel.revision_id,
      assetId: sel.asset_id,
      parentAttachmentId: sel.asset_attachment_id,
      label: sel.label,
      note: sel.note,
      kind: sel.kind,
      bbox: { x: parsedBox.x, y: parsedBox.y, width: parsedBox.width, height: parsedBox.height },
      blobRef: sel.blob_ref,
      maskBlobRef: sel.mask_blob_ref,
      delivery,
    });
  }

  // Suppress a full parent attachment ONLY when crop-only delivery is requested for it.
  const suppressedParentAttachmentIds = new Set<string>();
  for (const pid of cropParents) {
    if (!nonCropParents.has(pid)) suppressedParentAttachmentIds.add(pid);
  }
  const effectiveAttachmentIds =
    suppressedParentAttachmentIds.size > 0
      ? input.attachmentIds.filter((id) => !suppressedParentAttachmentIds.has(id))
      : [...input.attachmentIds];

  // Check vision capability when any image attachment or image selection will be sent.
  let hasImageAttachment = false;
  if (effectiveAttachmentIds.length > 0) {
    const ph = effectiveAttachmentIds.map(() => "?").join(",");
    const imgAtt = db
      .prepare(`SELECT 1 FROM attachments WHERE id IN (${ph}) AND mime_type IN ('image/png','image/jpeg') LIMIT 1`)
      .get(...effectiveAttachmentIds);
    hasImageAttachment = Boolean(imgAtt);
  }
  const hasImageInput = hasImageAttachment || selections.length > 0;
  if (hasImageInput && input.connectionId && input.modelId) {
    const visionRow = db
      .prepare("SELECT vision FROM models WHERE connection_id = ? AND model_id = ?")
      .get(input.connectionId, input.modelId) as { vision: number | null } | undefined;
    if (visionRow && visionRow.vision === 0) {
      return {
        ok: false,
        outcome: "unprocessable",
        message: `Selected model "${input.modelId}" does not support image input; switch to a vision-capable model or remove the image attachment`,
        details: { code: "vision_unsupported", modelId: input.modelId },
      };
    }
  }

  return {
    ok: true,
    selections,
    suppressedParentAttachmentIds,
    effectiveAttachmentIds,
  };
}

export interface FrozenSourceRef {
  sourceId: string;
  versionId: string;
}

export type ResolveFrozenSourcesResult =
  | { ok: true; refs: FrozenSourceRef[] }
  | { ok: false; outcome: "not_found" | "unprocessable"; message: string; details?: Record<string, unknown> };

/**
 * Shared read-only source eligibility, deduplication, and immutable snapshot
 * version resolution reused by both `acceptTurn` and `POST /api/v1/compare`.
 */
export function resolveFrozenSources(
  ctx: Pick<ServerContext, "db" | "sources">,
  input: { chatId: string; projectId: string | null; sourceScopeIds: string[] },
): ResolveFrozenSourcesResult {
  const dedupedSourceIds = [...new Set(input.sourceScopeIds)];
  const refs: FrozenSourceRef[] = [];
  for (const sourceId of dedupedSourceIds) {
    const record = ctx.sources.getSource(sourceId);
    if (!record) return { ok: false, outcome: "not_found", message: `Source ${sourceId} not found` };
    const eligible =
      record.chatId === input.chatId ||
      record.accessScope === "owner" ||
      (record.accessScope === "project" && record.projectId != null && record.projectId === input.projectId);
    if (!eligible) return { ok: false, outcome: "not_found", message: `Source ${sourceId} is not in scope for this chat` };
    const verRow = ctx.db
      .prepare("SELECT id FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC LIMIT 1")
      .get(sourceId) as { id: string } | undefined;
    if (!verRow) {
      return {
        ok: false,
        outcome: "unprocessable",
        message: `Source ${sourceId} has no indexed snapshot version and cannot be frozen for this turn`,
        details: { sourceId },
      };
    }
    refs.push({ sourceId, versionId: verRow.id });
  }
  return { ok: true, refs };
}

/**
 * §review round 3 item 2 / §R02: freeze the GRANT IDENTITY behind every
 * accepted tool at acceptance. A name alone cannot establish which grant,
 * server and approved descriptor were accepted; a distinct later grant
 * must never revive an old job. Each binding records the accepted grant
 * ID, scope, server and canonical tool name. Dispatch intersects this set
 * with CURRENTLY ACTIVE grant IDs — a revoked accepted grant removes its
 * authority permanently for this job, and a new grant (different ID) adds
 * nothing to an already accepted job.
 */
export function acceptedToolBindings(
  db: ServerContext["db"],
  mcp: ServerContext["mcp"],
  chatId: string,
  projectId: string | null,
  options?: {
    /** §6 per-turn selection: narrows the accepted set to these servers. */
    selection?: { mode: "default" | "none" | "selected"; servers?: Array<{ serverId: string; selectedToolNames?: string[] }> } | null;
    /** §7 Allow-once: grants created at acceptance, bound to this run ID. */
    runId?: string | null;
  },
): Array<{ grantId: string; scope: string; scopeId: string | null; serverId: string; toolName: string; alias: string }> {
  const selection = options?.selection ?? null;
  if (selection?.mode === "none") return [];
  const selectedServers: Map<string, { serverId: string; selectedToolNames?: string[] }> | null =
    selection && selection.mode === "selected" && Array.isArray(selection.servers)
      ? new Map(selection.servers.map((s) => [s.serverId, s]))
      : null;
  const grants = db
    .prepare(
      `SELECT id, scope, scope_id, subject_id FROM grants
       WHERE subject_kind = 'mcp_server' AND revoked_at IS NULL
         AND (scope = 'global' OR (scope = 'chat' AND scope_id = ?) OR (scope = 'project' AND scope_id = ?))`,
    )
    .all(chatId, projectId ?? "") as Array<{ id: string; scope: string; scope_id: string | null; subject_id: string }>;
  // §7: the caller creates turn grants BEFORE calling this (it owns the
  // transaction); a turn grant for this run is picked up here by ID.
  const turnGrants = options?.runId
    ? (db
        .prepare(
          `SELECT id, scope, scope_id, subject_id FROM grants
           WHERE subject_kind = 'mcp_server' AND revoked_at IS NULL AND scope = 'turn' AND scope_id = ?`,
        )
        .all(options.runId) as Array<{ id: string; scope: string; scope_id: string | null; subject_id: string }>)
    : [];
  const bindings: Array<{ grantId: string; scope: string; scopeId: string | null; serverId: string; toolName: string; alias: string }> = [];
  for (const g of [...grants, ...turnGrants]) {
    const config = mcp.listConfigs().find((c) => c.id === g.subject_id);
    if (!config || config.disabled) continue;
    if (selectedServers && !selectedServers.has(config.id)) continue;
    const narrowed = selectedServers?.get(config.id)?.selectedToolNames ?? null;
    for (const tool of mcp.approvedTools(config.id)) {
      if (narrowed && !narrowed.includes(tool.name)) continue;
      bindings.push({
        grantId: g.id,
        scope: g.scope,
        scopeId: g.scope_id,
        serverId: config.id,
        toolName: tool.name,
        alias: tool.namespacedName,
      });
    }
  }
  return bindings;
}

export async function acceptTurn(
  repo: Repository,
  ctx: Pick<ServerContext, "db" | "sources" | "mcp">,
  chatId: string,
  body: TurnRequest,
  userId: string,
): Promise<AcceptTurnResult> {
  const chat = repo.conversations.getChat(chatId);
  if (!chat) return { outcome: "not_found", message: "Chat not found" };

  // §2.3: Check idempotent replay BEFORE stale-head checks or recomputing
  // defaults. Scope the digest to operation + chatId + payload so a reused key
  // with different target or content is rejected with 409.
  const requestDigest = digest({ op: "submit_turn", chatId, body });
  const prior = repo.owner.findByIdempotency(userId, body.idempotencyKey);
  if (prior) {
    if (prior.request_digest === requestDigest) {
      return { outcome: "replayed", response: JSON.parse(prior.response_json) as Record<string, unknown> };
    }
    return { outcome: "conflict", message: "Idempotency key reused with a different payload" };
  }

  // §6 per-turn MCP selection: runtime-validated at the trust boundary;
  // invalid selections are a 422, never silently widened to "default".
  const selectionParsed = McpSelection.safeParse(body.mcpSelection ?? { mode: "default" });
  if (!selectionParsed.success) {
    return { outcome: "unprocessable", message: "Invalid mcpSelection payload" };
  }
  const selection = selectionParsed.data;

  // P0 §1.2: the explicit Allow-once DECISION is validated separately from
  // the selection. It must be a subset of the selection's servers and may
  // never appear without a `selected` mode. Selection metadata alone (from
  // drafts, old clients or a stale tab) can NEVER mint a grant.
  let allowOnce: Array<{ serverId: string; selectedToolNames?: string[] }> = [];
  if (body.allowOnce !== undefined) {
    const allowParsed = McpAllowOnce.safeParse(body.allowOnce);
    if (!allowParsed.success) {
      return { outcome: "unprocessable", message: "Invalid allowOnce payload" };
    }
    if (selection.mode !== "selected") {
      return { outcome: "unprocessable", message: "allowOnce requires mcpSelection mode 'selected'" };
    }
    const selectedIds = new Set(selection.servers.map((s) => s.serverId));
    for (const a of allowParsed.data.servers) {
      if (!selectedIds.has(a.serverId)) {
        return {
          outcome: "unprocessable",
          message: "allowOnce names a server outside the submitted selection",
          details: { serverId: a.serverId },
        };
      }
    }
    // Review A2.2: when BOTH the selection and the allow-once decision
    // narrow to tool names, they must agree. Disagreement is a typed
    // unprocessable rejection BEFORE a run is reserved — never a silent
    // widening from either side.
    for (const a of allowParsed.data.servers) {
      const sel = selection.servers.find((s) => s.serverId === a.serverId);
      if (sel?.selectedToolNames && a.selectedToolNames) {
        const selSet = new Set(sel.selectedToolNames);
        const aSet = new Set(a.selectedToolNames);
        const same =
          selSet.size === aSet.size && [...aSet].every((t) => selSet.has(t));
        if (!same) {
          return {
            outcome: "unprocessable",
            message: `allowOnce tool list for "${sel.serverId}" disagrees with the submitted selection; review and resend`,
            details: { serverId: a.serverId },
          };
        }
      }
    }
    allowOnce = allowParsed.data.servers;
  }

  // P0 §1.1: a `selected` mode must reference REAL, ENABLED servers. Unknown
  // or disabled entries are rejected with an actionable message BEFORE the
  // run is accepted — never silently dropped.
  if (selection.mode === "selected") {
    for (const s of selection.servers) {
      const config = ctx.mcp.listConfigs().find((c) => c.id === s.serverId);
      if (!config) {
        return {
          outcome: "unprocessable",
          message: `Selected MCP server ${s.serverId} no longer exists; remove the chip and pick again`,
          details: { serverId: s.serverId },
        };
      }
      if (config.disabled) {
        return {
          outcome: "unprocessable",
          message: `Selected MCP server "${config.name}" is disabled; enable it in Settings → MCP or remove the chip`,
          details: { serverId: s.serverId },
        };
      }
      // Review A2.2: an explicit narrowed list must reference tools that
      // actually exist and are approved on that server NOW. A stale draft
      // referencing a removed/renamed tool is rejected with an actionable
      // message instead of silently offering nothing (or widening).
      if (s.selectedToolNames) {
        const approved = new Set(ctx.mcp.approvedTools(config.id).map((t) => t.name));
        const unknown = s.selectedToolNames.filter((t) => !approved.has(t));
        if (unknown.length > 0) {
          return {
            outcome: "unprocessable",
            message: `Selected tool(s) no longer exist or are not approved on "${config.name}"; review the selection and resend`,
            details: { serverId: s.serverId, unknownTools: unknown },
          };
        }
      }
    }
  }

  // Resolve the branch before anything else. An explicit branch wins;
  // otherwise the chat's persisted active branch; otherwise the first.
  const branchId = body.branchId ?? chat.active_branch_id ?? repo.conversations.listBranches(chatId)[0]?.id;
  if (!branchId) return { outcome: "not_found", message: "No branch available" };
  const branch = repo.conversations.getBranch(branchId);
  if (!branch || branch.chat_id !== chatId) return { outcome: "not_found", message: "Branch not found" };

  // Optional edit-and-resend: validate the edited user message belongs to this
  // chat and lies on the active branch ancestry so we can atomically fork from
  // its stored parent (including null for a root user message).
  let editFrom: { sourceBranchId: string; parentMessageId: string | null } | null = null;
  if (body.editMessageId) {
    if (body.expectedHeadMessageId !== undefined && body.expectedHeadMessageId !== branch.head_message_id) {
      return {
        outcome: "conflict",
        message: "Branch head changed; reload and retry edit against the current head",
        details: { expectedHead: body.expectedHeadMessageId, actualHead: branch.head_message_id },
      };
    }
    const edited = repo.conversations.getMessage(body.editMessageId);
    if (!edited || edited.chat_id !== chatId) {
      return { outcome: "not_found", message: "Edited message not found" };
    }
    if (edited.role !== "user") {
      return { outcome: "unprocessable", message: "Only user messages can be edited and resent" };
    }
    // Check visible ancestor path (includes inherited messages from parent branches,
    // e.g. after Regenerate or Branch, while still rejecting cousins/unrelated chats).
    const onBranch = repo.conversations.ancestorPath(branchId).some((m) => m.id === edited.id);
    if (!onBranch) {
      return { outcome: "unprocessable", message: "Edited message is not on the selected branch" };
    }
    editFrom = { sourceBranchId: branchId, parentMessageId: edited.parent_message_id };
  }

  // Referenced sources must exist, be in scope, AND have a resolvable snapshot
  // version before any mutation. Deduplicate preserving selection order and
  // freeze explicit (sourceId, versionId) pairs — never a parallel list that
  // can shift when a snapshot is missing (§1 F, §4).
  const chatRow = ctx.db.prepare("SELECT project_id, temporary FROM chats WHERE id = ?").get(chatId) as { project_id: string | null; temporary: number } | undefined;
  const sourceRes = resolveFrozenSources(ctx, {
    chatId,
    projectId: chatRow?.project_id ?? null,
    sourceScopeIds: body.sourceScopeIds,
  });
  if (!sourceRes.ok) {
    return {
      outcome: sourceRes.outcome,
      message: sourceRes.message,
      ...(sourceRes.details ? { details: sourceRes.details } : {}),
    };
  }
  const frozenSourceRefs = sourceRes.refs;
  const dedupedSourceIds = frozenSourceRefs.map((s) => s.sourceId);

  // Validate attachment existence AND scope (owner / chat / project) before any
  // mutation, and freeze immutable version/blob references (§1 I, §4).
  const dedupedAttachmentIds = [...new Set(body.attachmentIds)];
  const frozenAttachmentRefs: Array<{
    attachmentId: string;
    sourceId: string | null;
    sourceVersionId: string | null;
    blobRef: string | null;
    normalizedBlobRef: string | null;
    filename: string;
    mimeType: string | null;
  }> = [];
  for (const attachmentId of dedupedAttachmentIds) {
    const row = ctx.db
      .prepare(
        "SELECT id, chat_id, project_id, owner_user_id, source_id, source_version_id, blob_ref, normalized_blob_ref, filename, mime_type FROM attachments WHERE id = ?",
      )
      .get(attachmentId) as
      | {
          id: string;
          chat_id: string | null;
          project_id: string | null;
          owner_user_id: string | null;
          source_id: string | null;
          source_version_id: string | null;
          blob_ref: string | null;
          normalized_blob_ref: string | null;
          filename: string;
          mime_type: string | null;
        }
      | undefined;
    if (!row) return { outcome: "not_found", message: `Attachment ${attachmentId} not found` };
    if (row.owner_user_id != null && row.owner_user_id !== userId) {
      return { outcome: "not_found", message: `Attachment ${attachmentId} is not owned by this user` };
    }
    const attEligible =
      row.chat_id === chatId ||
      (row.chat_id === null && row.project_id === null) ||
      (row.project_id != null && row.project_id === chatRow?.project_id);
    if (!attEligible) {
      return { outcome: "not_found", message: `Attachment ${attachmentId} is not in scope for this chat` };
    }
    let resolvedAttVersionId = row.source_version_id;
    if (!resolvedAttVersionId && row.source_id) {
      const ver = ctx.db
        .prepare("SELECT id FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC LIMIT 1")
        .get(row.source_id) as { id: string } | undefined;
      resolvedAttVersionId = ver?.id ?? null;
    }
    frozenAttachmentRefs.push({
      attachmentId: row.id,
      sourceId: row.source_id,
      sourceVersionId: resolvedAttVersionId,
      blobRef: row.blob_ref,
      normalizedBlobRef: row.normalized_blob_ref,
      filename: row.filename,
      mimeType: row.mime_type,
    });
  }

  // Resolve the model selection BEFORE any mutation so an invalid selection
  // cannot append a message, change the title or create a run.
  let connectionId: string | null = null;
  let modelId: string | null = null;
  if (body.modelRefId != null) {
    // Opaque catalog row identity — no colon-splitting, no ambiguity.
    const catalogRow = ctx.db.prepare("SELECT connection_id, model_id FROM models WHERE id = ?").get(body.modelRefId) as { connection_id: string; model_id: string } | undefined;
    if (!catalogRow) return { outcome: "unprocessable", message: "Selected model no longer exists in the catalog; pick a model again", details: { modelRefId: body.modelRefId } };
    connectionId = catalogRow.connection_id;
    modelId = catalogRow.model_id;
  } else if (body.connectionId != null) {
    connectionId = body.connectionId;
    if (!repo.catalog.getConnection(connectionId)) return { outcome: "not_found", message: "Connection not found" };
    modelId = body.modelId ?? (repo.catalog.getConnection(connectionId)?.["default_model_id"] as string | null) ?? null;
  } else if (body.modelId != null) {
    // Explicit model id without a connection: require exactly one owning
    // connection, otherwise the request is ambiguous.
    const owners = ctx.db.prepare("SELECT connection_id FROM models WHERE model_id = ?").all(body.modelId) as Array<{ connection_id: string }>;
    const distinct = [...new Set(owners.map((o) => o.connection_id))];
    if (distinct.length === 0) return { outcome: "unprocessable", message: `Model "${body.modelId}" is not in any connection catalog` };
    if (distinct.length > 1) {
      return {
        outcome: "unprocessable",
        message: `Model "${body.modelId}" exists in ${distinct.length} connections; select a specific model`,
        details: { modelRefIds: ctx.db.prepare(`SELECT id FROM models WHERE model_id = ? AND connection_id IN (${distinct.map(() => "?").join(",")})`).all(...distinct).map((r) => (r as { id: string }).id) },
      };
    }
    connectionId = distinct[0]!;
    modelId = body.modelId;
  } else {
    // Precedence when no explicit override is supplied:
    // 1. Most recent eligible assistant turn on the SELECTED BRANCH PATH (not chat-wide).
    // 2. Valid project default_model_ref_id (rejecting stale references rather than silently switching).
    // 3. Single unambiguous enabled connection default.
    const relevantPath = editFrom != null
      ? (editFrom.parentMessageId != null ? repo.conversations.ancestorPath(branchId, editFrom.parentMessageId) : [])
      : repo.conversations.ancestorPath(branchId);
    for (let i = relevantPath.length - 1; i >= 0; i--) {
      const ancestor = relevantPath[i]!;
      if (ancestor.role !== "assistant" || !ancestor.settings_json) continue;
      const settings = JSON.parse(ancestor.settings_json) as { connectionId?: string | null; model?: string | null };
      if (settings.connectionId && settings.model) {
        const savedConn = repo.catalog.getConnection(settings.connectionId) as Record<string, unknown> | null;
        if (!savedConn || savedConn["enabled"] === 0) {
          return {
            outcome: "unprocessable",
            message: "The previous model connection on this branch is unavailable; select a model explicitly",
            details: { connectionId: settings.connectionId, modelId: settings.model },
          };
        }
        connectionId = settings.connectionId;
        modelId = settings.model;
        break;
      }
    }
    if (modelId == null && chatRow?.project_id != null) {
      const projRow = ctx.db
        .prepare("SELECT default_model_ref_id FROM projects WHERE id = ?")
        .get(chatRow.project_id) as { default_model_ref_id: string | null } | undefined;
      if (projRow?.default_model_ref_id) {
        const catalogRow = ctx.db
          .prepare("SELECT connection_id, model_id FROM models WHERE id = ?")
          .get(projRow.default_model_ref_id) as { connection_id: string; model_id: string } | undefined;
        const projConn = catalogRow ? (repo.catalog.getConnection(catalogRow.connection_id) as Record<string, unknown> | null) : null;
        if (!catalogRow || !projConn || projConn["enabled"] === 0) {
          return {
            outcome: "unprocessable",
            message: "Project default model is unavailable; select a model or update the project default",
            details: { defaultModelRefId: projRow.default_model_ref_id },
          };
        }
        connectionId = catalogRow.connection_id;
        modelId = catalogRow.model_id;
      }
    }
    if (modelId == null) {
      const defaults = repo.catalog.listConnections(userId).filter((c) => c["default_model_id"] != null && c["enabled"] !== 0);
      if (defaults.length === 1) {
        connectionId = defaults[0]!["id"] as string;
        modelId = defaults[0]!["default_model_id"] as string;
      } else if (defaults.length > 1) {
        return { outcome: "unprocessable", message: "Multiple connections have default models; select a model for this turn" };
      }
    }
  }
  // No implicit first-row routing: a resolvable connection without a model
  // must be chosen explicitly per turn.
  if (connectionId != null && modelId == null) {
    return {
      outcome: "unprocessable",
      message: "No default model is configured for this connection; select a model for this turn or set a default",
      details: {
        connectionId,
        models: ctx.db.prepare("SELECT model_id FROM models WHERE connection_id = ? ORDER BY model_id").all(connectionId).map((r) => (r as { model_id: string }).model_id),
      },
    };
  }
  if (modelId == null) {
    return { outcome: "unprocessable", message: "No model is configured; add a connection and select a model before sending" };
  }

  // Validate and freeze optional Stage 2 image region selections via the shared
  // read-only resolver (identical to POST /chats/:id/context/preview).
  const selRes = resolveTurnImageSelections(ctx.db, {
    userId,
    chatId,
    chatProjectId: chatRow?.project_id ?? null,
    attachmentIds: frozenAttachmentRefs.map((a) => a.attachmentId),
    imageSelections: body.imageSelections ?? [],
    connectionId,
    modelId,
  });
  if (!selRes.ok) {
    return {
      outcome: selRes.outcome,
      message: selRes.message,
      ...(selRes.details ? { details: selRes.details } : {}),
    };
  }
  const frozenImageSelections = selRes.selections;
  const suppressedParentAttachmentIds = selRes.suppressedParentAttachmentIds;

  // Filter out ONLY the parent image attachments suppressed by crop-only selections;
  // unrelated companion attachments (e.g. notes.txt) stay intact.
  const effectiveAttachmentRefs =
    suppressedParentAttachmentIds.size > 0
      ? frozenAttachmentRefs.filter((a) => !suppressedParentAttachmentIds.has(a.attachmentId))
      : frozenAttachmentRefs;
  const effectiveAttachmentIds = effectiveAttachmentRefs.map((a) => a.attachmentId);

  // Merge owner-scoped Subagents defaults with explicit per-turn selection (§2.2).
  // A turn may lower the owner ceiling, NEVER raise it. Cross-provider consent
  // requires durable owner policy — a body flag alone cannot expand authority.
  const ownerSettings = ctx.db
    .prepare("SELECT subagents_json FROM settings WHERE user_id = ?")
    .get(userId) as { subagents_json: string | null } | undefined;
  const ownerSub = ownerSettings?.subagents_json
    ? (JSON.parse(ownerSettings.subagents_json) as {
        enabledByDefault?: boolean;
        modelRefId?: string | null;
        effort?: string | null;
        maxChildren?: number;
        allowedReadTools?: string[];
        crossProviderConsent?: boolean;
      })
    : {};

  const ownerCap = Math.min(2, Math.max(1, ownerSub.maxChildren ?? 2));
  const maxChildren = Math.min(ownerCap, Math.max(1, body.subagents?.maxChildren ?? ownerCap));
  const subagentsEnabled = body.subagents?.enabled ?? ownerSub.enabledByDefault ?? false;
  const durableCrossConsent = ownerSub.crossProviderConsent === true;

  const effectiveSubagents = {
    enabled: subagentsEnabled,
    maxChildren,
    modelRefId: body.subagents?.modelRefId !== undefined ? body.subagents.modelRefId : (ownerSub.modelRefId ?? null),
    effort: body.subagents?.effort !== undefined ? body.subagents.effort : (ownerSub.effort ?? null),
    allowedReadTools: body.subagents?.allowedReadTools ?? ownerSub.allowedReadTools ?? [],
    crossProviderConsent: durableCrossConsent,
  };

  // Resolve parent reasoning capability against the actual catalog row (§2.2).
  const parentConn = connectionId ? (repo.catalog.getConnection(connectionId) as Record<string, unknown> | null) : null;
  const parentKind = (parentConn?.["kind"] as ConnectionKind | undefined) ?? "chat_completions";

  // Resolve the allowed child destination binding INSIDE the acceptance
  // transaction (§A): the requested child model row, its connection, protocol
  // and that connection's revision, frozen here. A later model-generated task
  // may narrow this set; it can never widen it. Children with no explicit
  // model reuse the parent's binding (captured below in the job itself).
  let childBindings: Array<{
    modelRefId: string; connectionId: string; connectionConfigRevision: number;
    protocol: ConnectionKind; modelId: string; crossProvider: boolean; consentAtAcceptance: boolean;
  }> | undefined = undefined;
  if (subagentsEnabled && effectiveSubagents.modelRefId) {
    const childRow = ctx.db
      .prepare("SELECT connection_id, model_id FROM models WHERE id = ?")
      .get(effectiveSubagents.modelRefId) as { connection_id: string; model_id: string } | undefined;
    if (childRow) {
      const childConn = connectionId === childRow.connection_id
        ? parentConn
        : (repo.catalog.getConnection(childRow.connection_id) as Record<string, unknown> | null);
      if (childConn && childConn["enabled"] !== 0) {
        const childRev = repo.catalog.getConnectionRevision(childRow.connection_id);
        if (childRev != null) {
          childBindings = [{
            modelRefId: effectiveSubagents.modelRefId,
            connectionId: childRow.connection_id,
            connectionConfigRevision: childRev,
            protocol: childConn["kind"] as ConnectionKind,
            modelId: childRow.model_id,
            crossProvider: childRow.connection_id !== connectionId,
            consentAtAcceptance: childRow.connection_id !== connectionId ? durableCrossConsent : true,
          }];
        }
      }
      // A missing/disabled/unresolvable child model is NOT an acceptance
      // error: delegation stays enabled but the child set is empty, so the
      // executor declines children instead of silently substituting.
      if (!childBindings) childBindings = [];
    }
  }
  // Default child binding (§A): a delegation job with NO explicit child model
  // reuses the parent's own accepted destination — the child IS a same-provider
  // child of the accepted connection. This is the binding for the common
  // "spawn a same-provider child" flow and keeps every child transport bound.
  if (subagentsEnabled && (!childBindings || childBindings.length === 0) && connectionId && parentConn && parentKind) {
    const parentRev = repo.catalog.getConnectionRevision(connectionId);
    if (parentRev != null) {
      childBindings = [{
        modelRefId: "",
        connectionId,
        connectionConfigRevision: parentRev,
        protocol: parentKind,
        modelId: (body.modelId as string) ?? (parentConn["default_model_id"] as string) ?? "",
        crossProvider: false,
        consentAtAcceptance: true,
      }];
    }
  }
  // A stored effort preference applies only when the turn itself does not make
  // an explicit choice ("auto" or omitted). Most specific scope wins:
  // chat → model (when this chat's connection/model match) → user.
  let requestedEffort = body.effort as EffortRequest | undefined;
  let effortInherited = false;
  if (requestedEffort === undefined || requestedEffort === "auto") {
    const pref = lookupEffortPreference(ctx.db, { userId, chatId, connectionId, modelId });
    if (pref) {
      requestedEffort = pref;
      effortInherited = true;
    }
  }
  // Saved default detail applies when the turn omits an explicit choice
  // (audit flow): the stored "brief" must reach the wire, not silently
  // degrade to the built-in adaptive default.
  const effectiveDetail =
    body.detail ??
    ((ctx.db.prepare("SELECT default_detail FROM settings WHERE user_id = ?").get(userId) as
      | { default_detail?: "adaptive" | "brief" | "standard" | "comprehensive" | null }
      | undefined)?.default_detail ?? "adaptive");
  // Prior eligible turns on this branch feed the Auto complexity signal
  // (audit Edit 1.1): a long branch with substantial evidence skews complex.
  const priorTurnCount = (
    ctx.db
      .prepare(
        "SELECT COUNT(*) AS n FROM messages WHERE branch_id = ? AND status = 'complete' AND role IN ('user','assistant')",
      )
      .get(branchId) as { n: number }
  ).n;
  const effortRes = resolveModelEffort({
    db: ctx.db,
    connectionId,
    modelId,
    connectionKind: parentKind,
    requestedEffort,
    inherited: effortInherited,
    detail: effectiveDetail,
    workScope: body.workScope,
    responseAllowance: body.maxOutputTokens ?? null,
    evidenceInScope: dedupedSourceIds.length > 0,
    // Auto task classification (audit Edit 1.1): the actual prompt text and
    // conversation depth feed the deterministic classifier instead of
    // hardcoded `false` characteristics. Prior turns on the branch = user
    // + assistant messages already on it.
    text: body.text,
    historyTurns: priorTurnCount,
  });
  if (!effortRes.ok) {
    return {
      outcome: "unprocessable",
      message: effortRes.message,
      details: { code: effortRes.code, modelId, requestedEffort: body.effort },
    };
  }
  const { selection: effortSelection, resolution } = effortRes;

  const budget = body.budget
    ? { ...defaultBudgetFor(body.workScope), ...body.budget }
    : defaultBudgetFor(body.workScope);

  // Omitted expectedHeadMessageId = "I accept whatever the current head is"
  // (single-client convenience). Explicit null = "I expect an empty branch".
  const expectedHead = body.expectedHeadMessageId === undefined ? branch.head_message_id : body.expectedHeadMessageId;

  // P0 §1.2 (atomic acceptance): the authoritative MCP tool set is computed
  // INSIDE the acceptance transaction via this narrow synchronous policy
  // callback — after the run ID exists and the turn grants are reserved, so
  // the frozen payload is final at INSERT time. No post-commit rewrite, no
  // second full scan, no window where a queued row lacks its bindings.
  const mcpPolicy = (
    runId: string,
  ): { acceptedTools: string[]; acceptedToolBindings: Array<{ grantId: string; scope: string; scopeId: string | null; serverId: string; toolName: string; alias: string; wireAlias: string }> } => {
    const finalBindings = acceptedToolBindings(ctx.db, ctx.mcp, chatId, chatRow?.project_id ?? null, {
      selection,
      runId,
    }).map((b) => ({ ...b, wireAlias: encodeToolAlias(b.serverId, b.toolName) }));
    const finalTools = [...new Set(finalBindings.map((b) => b.wireAlias))];
    return { acceptedTools: finalTools, acceptedToolBindings: finalBindings };
  };

  const appended = repo.conversations.submitTurn(
    { owner: repo.owner, runs: repo.runs },
    {
    userId,
    idempotencyKey: body.idempotencyKey,
    requestDigest,
    chatId,
    branchId,
    expectedHeadMessageId: expectedHead,
    editFrom,
    text: body.text,
    // Attachments ride the USER message settings so the transcript shows
    // what was sent (chips with filenames) even after the run frozen input
    // is no longer visible (audit P1: sent attachments disappear).
    settings: {
      effort: body.effort ?? null,
      detail: effectiveDetail,
      workScope: body.workScope,
      attachments: effectiveAttachmentRefs.map((a) => ({ filename: a.filename, attachmentId: a.attachmentId })),
      // Edit-resend must inherit the turn's scope: without these the
      // edited turn silently drops images and source scope (audit P1-1).
      sourceScopeIds: body.sourceScopeIds ?? [],
      imageSelections: (body.imageSelections ?? []).map((s) => ({
        selectionId: s.selectionId,
        revisionId: s.revisionId,
        delivery: s.delivery,
      })),
    },
    run: {
      workScope: body.workScope,
      connectionId,
      modelId,
      budget,
      frozenInput: buildAcceptedInput({ operation: "turn", payload: ({
        text: body.text,
        attachmentIds: effectiveAttachmentIds,
        attachmentRefs: effectiveAttachmentRefs,
        imageSelections: frozenImageSelections,
        sourceScopeIds: dedupedSourceIds,
        connectionConfigRevision: connectionId ? repo.catalog.getConnectionRevision(connectionId) : null,
        // Freeze applicable instructions and pins at acceptance (audit flow):
        // queued work keeps the accepted snapshot; a pin added later or an
        // edited personal instruction cannot silently rewrite an accepted
        // prompt. Preview + execution render this exact list.
        frozenInstructions: [
          ...applicableInstructionParts(ctx.db, userId, chatId, chatRow?.project_id ?? null, Boolean(chatRow?.temporary))
            .map((text) => ({ id: null as string | null, kind: "instruction" as const, text })),
          ...selectApplicablePins(ctx.db, {
            projectId: chatRow?.project_id ?? null,
            chatId,
            branchId,
          }).map((p) => ({ id: p.id as string | null, kind: "pin" as const, text: p.text })),
        ],
        // Explicit (sourceId, versionId) pairs + backward-compatible parallel array.
        sourceRefs: frozenSourceRefs,
        sourceVersionIds: frozenSourceRefs.map((r) => r.versionId),
        effortSelection, detail: resolution.effectiveDetail, workScope: body.workScope,
        // §behavioral: policy frozen at acceptance. Resolved by the ONE
        // mechanism inside this transaction; execution never re-reads live
        // profile configuration (a later profile edit cannot rewrite an
        // accepted turn's methodology). Investigation work scopes freeze
        // their per-stage policies INTO the snapshot here (review P0:
        // stage emphasis is accepted content, not dispatch-time config).
        behavioralPolicy: resolveBehavioralPolicy(
          ctx.db,
          userId,
          body.behavioralProfile != null ? { profileId: body.behavioralProfile } : null,
          // Only investigation scopes freeze per-stage policies. Workflow
          // runs the conversational tool loop (no stage acceptance).
          body.workScope === "chat" || body.workScope === "workflow"
            ? undefined
            : INVESTIGATION_STAGES,
        ).accepted,
        writeFormat: body.writeFormat ?? null,
        temperature: body.temperature ?? null,
        topP: body.topP ?? null,
        maxOutputTokens: body.maxOutputTokens ?? null,
        subagents: { ...effectiveSubagents, childBindings },
        // Accepted tool ceiling (§review round 3 item 2) — P0 §1.2: both the
        // tool names AND the grant identities are computed by the policy
        // callback INSIDE the acceptance transaction (after the turn grants
        // are reserved), so this frozen payload is authoritative at INSERT.
        // There is no post-commit rewrite. Selection metadata alone can
        // never widen authority: an explicit allowOnce decision is required
        // to mint the run-bound turn grants created below.
        acceptedTools: [],
        acceptedToolBindings: [],
        // A placeholder resolved by the transaction via mcpPolicy below —
        // the store overwrites these two keys with the callback result
        // before the run row INSERT (single write, final at first read).
        mcpSelection: selection ?? { mode: "default" },
      }) }),
    },
    // §7 P0: run-bound "allow once" grants are created ONLY for servers the
    // user EXPLICITLY approved this turn (allowOnce) that have no standing
    // grant already covering them. Selection metadata without the decision
    // creates nothing; a withdrawn standing grant stays withdrawn.
    mcpPolicy,
    turnGrants:
      selection.mode === "selected" && allowOnce.length > 0
        ? allowOnce
            .filter((a) => {
              const standing = acceptedToolBindings(ctx.db, ctx.mcp, chatId, chatRow?.project_id ?? null, { selection });
              return !standing.some((b) => b.serverId === a.serverId);
            })
            .map((a) => ({ serverId: a.serverId, note: "Allow once (this turn only)" }))
        : [],
    assistantSettings: { effort: resolution.effective, detail: resolution.effectiveDetail, workScope: body.workScope, model: modelId, connectionId },
    resolution: effortSelection,
    deriveTitle: true,
  });
  if (!appended.ok) {
    if (appended.reason === "replayed") return { outcome: "replayed", response: appended.response as unknown as Record<string, unknown> };
    if (appended.reason === "idempotency_conflict") {
      return { outcome: "conflict", message: "Idempotency key reused with a different payload" };
    }
    // Unsettled predecessor (audit continuity): the branch head is still
    // streaming/queued. The client must decide to wait, not silently send
    // a follow-up that cannot include the predecessor's answer.
    if (appended.reason === "predecessor_unsettled") {
      return {
        outcome: "conflict",
        message: "The previous turn on this branch has not finished; wait for it, stop it, or queue this request explicitly",
        details: { activeRunId: appended.activeRunId, actualHead: appended.actualHead },
      };
    }
    return {
      outcome: "conflict",
      message: "Branch head changed; reload and resubmit against the current head",
      details: { expectedHead: expectedHead, actualHead: appended.actualHead },
    };
  }
  // P0 §1.2: no post-commit rewrite exists — the frozen payload was final
  // inside the transaction (mcpPolicy), so the queue can never observe a
  // row without its accepted bindings.
  return {
    outcome: "accepted",
    response: {
      ...(appended as unknown as Record<string, unknown>),
      branchId: appended.branchId,
      // Canonical resolution matches what is persisted in the idempotency record.
      resolution: effortSelection,
    },
  };
}
