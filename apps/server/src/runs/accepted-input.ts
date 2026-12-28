/**
 * AcceptedInputV2 — the ONE versioned, runtime-validated accepted-operation
 * contract (§A). Every executable job enters execution through exactly one
 * of these variants:
 *
 * - `turn`            — chat/investigate/review/write provider turns
 * - `image_generate`  — image generation
 * - `image_edit`      — regional/whole-image edit
 *
 * The producer side builds jobs only through `buildAcceptedInput`, which
 * validates required destination binding at acceptance time. The consumer
 * side (worker) decodes only through `decodeAcceptedInput`, which fails
 * closed: a shape that cannot be proven executable yields a typed
 * non-executable record. No production caller re-parses `frozen_input_json`
 * with a cast; `decodeAcceptedInput` is the single decode path.
 *
 * Invariants (§A / §2):
 * - Credentials never enter a job.
 * - `connectionConfigRevision` is mandatory for executable jobs; a legacy
 *   row without one decodes to `{ executable: false }` and is stopped
 *   before any I/O with a recoverable resubmit explanation.
 * - Runtime validation (never a TypeScript cast) at the trust boundary.
 */
import { z } from "zod";
// §behavioral: the frozen policy snapshot rides the accepted payload.
// Immutability is by CONTENT (policyText is stored verbatim) — see the
// contract docs. A MISSING/null `behavioralPolicy` (legacy rows accepted
// before this layer existed) means LEGACY EXECUTION: no behavioral-policy
// block is injected. It does NOT mean doctrine-only — that distinction
// belongs to an accepted "default" profile, which DOES carry the doctrine
// text (review P2).
import { AcceptedBehavioralPolicy } from "@noesis/contracts";

const positiveInt = z.number().int().positive();
const nonNegativeInt = z.number().int().nonnegative();
const id = z.string().min(1).max(200);

/** Frozen instruction/pin snapshot item (accepted content, never live-resolved). */
export const FrozenInstructionItem = z.object({
  id: z.string().nullable(),
  kind: z.enum(["instruction", "pin", "memory"]),
  text: z.string(),
});

/** Frozen explicit (sourceId, versionId) pair — immutable reference, not bytes. */
export const FrozenSourceRef = z.object({
  sourceId: id,
  versionId: id,
});

/** Frozen attachment reference with immutable version/blob identity. */
export const FrozenAttachmentRef = z.object({
  attachmentId: id,
  sourceId: z.string().nullable(),
  sourceVersionId: z.string().nullable(),
  blobRef: z.string().nullable(),
  normalizedBlobRef: z.string().nullable().optional(),
  filename: z.string(),
  mimeType: z.string().nullable(),
});

/** Accepted image region selection (crop materialization frozen at acceptance). */
export const FrozenImageSelection = z.object({
  selectionId: id,
  revisionId: id,
  assetId: id,
  parentAttachmentId: z.string().nullable().optional(),
  label: z.string(),
  note: z.string(),
  kind: z.string(),
  bbox: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  blobRef: z.string(),
  maskBlobRef: z.string().nullable(),
  delivery: z.enum(["crop", "crop_and_overview", "full"]),
});

/** Immutable child destination binding resolved inside the acceptance transaction (§A). */
export const FrozenChildBinding = z.object({
  /** Catalog model row for an explicitly configured child model; null for
   * the same-provider default binding that reuses the parent's accepted
   * destination (the common delegation flow). */
  modelRefId: z.string().max(200),
  connectionId: id,
  /** Revision of the child connection captured at acceptance. */
  connectionConfigRevision: positiveInt,
  protocol: z.enum(["chat_completions", "responses", "anthropic_messages"]),
  modelId: z.string(),
  /** Same-provider children need no cross-provider consent; cross ones do. */
  crossProvider: z.boolean(),
  /** Owner consent flag captured at acceptance (may only shrink at use). */
  consentAtAcceptance: z.boolean(),
});

/** Frozen subagent/delegation ceiling. */
export const FrozenSubagents = z.object({
  enabled: z.boolean().default(false),
  maxChildren: nonNegativeInt.max(8).default(2),
  modelRefId: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  allowedReadTools: z.array(z.string()).default([]),
  crossProviderConsent: z.boolean().default(false),
  /** Named role profile requested for spawned children (§roles). Resolved
   * against the owner's registry at dispatch; unknown IDs decline. */
  roleId: z.string().min(1).max(64).optional(),
  /**
   * Exact allowed child destinations resolved at acceptance. When present it
   * is the ONLY set a child may dispatch against; live configuration can
   * shrink it (disable/revocation), never expand it.
   */
  childBindings: z.array(FrozenChildBinding).max(4).optional(),
});

/**
 * Common core of every accepted job: who accepted it, where it belongs, the
 * destination binding (mandatory), and the operation identity. The revision
 * binds THIS job to a specific connection configuration; a worker must
 * re-verify enabled+revision at every dispatch (the reservation does this).
 */
const CommonCore = {
  /** Contract version. V2 is the only executable version; older rows fail closed. */
  version: z.literal(2),
  operation: z.string(),
  // Identity/scoping fields live on the authoritative run row; a job MAY
  // duplicate them, but the row — not the payload — is the trust anchor.
  userId: id.optional(),
  idempotencyKey: z.string().max(300).optional(),
  requestDigest: z.string().max(200).optional(),
  chatId: z.string().nullable().optional(),
  branchId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  connectionId: id.optional(),
  modelId: id.optional(),
  /** Accepted destination revision. Mandatory: missing → non-executable legacy job. */
  connectionConfigRevision: positiveInt,
};

const TurnJob = z.object({
  ...CommonCore,
  operation: z.literal("turn"),
  workScope: z.enum(["chat", "investigate", "review", "write"]),
  text: z.string().max(2_000_000),
  parentMessageId: z.string().nullable().optional(),
  expectedHeadMessageId: z.string().nullable().optional(),
  // Operation identity for replay/digest decisions (explicit op + edit origin).
  editMessageId: z.string().nullable().optional(),
  // Optional: the executor resolves reasoning per turn when the job omits
  // it (automations enqueue builds exactly such a job — the schedule may
  // outlive a model swap, so no wire parameter is frozen).
  effortSelection: z.unknown().optional(),
  detail: z.enum(["adaptive", "brief", "standard", "comprehensive"]),
  // §behavioral: the accepted behavioral-policy snapshot, frozen at
  // acceptance. Execution reads THIS — never live profile configuration —
  // so a later profile edit cannot retroactively alter accepted work.
  // null/absent = legacy row (pre-behavioral): the executor applies the
  // core doctrine alone, which is exactly what those runs did.
  behavioralPolicy: AcceptedBehavioralPolicy.nullable().default(null),
  // C6 provenance: the service-principal submission that created this job.
  // Carried through decode so the executor can attribute the run; stripped
  // never (it is part of the accepted contract, not an unknown key).
  aviarchy: z
    .object({ bindingId: id, principalId: id })
    .optional(),
  writeFormat: z.string().nullable().optional(),
  temperature: z.number().nullable().optional(),
  topP: z.number().nullable().optional(),
  maxOutputTokens: positiveInt.nullable().optional(),
  liveTools: z.boolean().default(true),
  /**
   * Accepted tool selection (§review round 3 item 2): the exact MCP tool
   * names advertised at acceptance. An empty array is the explicit "no
   * external tools accepted" ceiling. A later grant can NEVER widen an
   * accepted job; each newly accepted job recomputes from current grants.
   * `null` = legacy row: resolution fails closed per-call (no widening).
   */
  acceptedTools: z.array(z.string()).nullable().default(null),
  /**
   * §review round 3 item 2 / §R02: grant identity behind each accepted
   * tool. Dispatch requires the ACCEPTED grant to still be active; a
   * distinct later grant never revives this job. null = legacy row
   * (fail closed per call).
   */
  acceptedToolBindings: z
    .array(
      z.object({
        grantId: z.string().min(1),
        scope: z.string().min(1),
        scopeId: z.string().nullable(),
        serverId: z.string().min(1),
        toolName: z.string().min(1),
        alias: z.string().min(1),
        // P0 §2: provider wire alias issued at acceptance (ASCII-safe). It
        // names the tool on the model wire; `toolName` stays the raw MCP
        // identity for the SDK call. Older rows may omit it (legacy).
        wireAlias: z.string().min(1).max(64).optional(),
      }),
    )
    .nullable()
    .default(null),
  /**
   * §6 per-turn MCP selection record. Acceptance-time fact for history and
   * the model hint — the authority itself is acceptedTools/Bindings above;
   * a missing/legacy field decodes to { mode: "default" }.
   */
  mcpSelection: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("default") }),
      z.object({ mode: z.literal("none") }),
      z.object({
        mode: z.literal("selected"),
        servers: z.array(z.object({ serverId: id, selectedToolNames: z.array(z.string()).optional() })).default([]),
      }),
    ])
    .default({ mode: "default" }),
  frozenInstructions: z.array(FrozenInstructionItem).default([]),
  sourceRefs: z.array(FrozenSourceRef).default([]),
  sourceScopeIds: z.array(id).default([]),
  sourceVersionIds: z.array(id).default([]),
  attachmentIds: z.array(id).default([]),
  attachmentRefs: z.array(FrozenAttachmentRef).default([]),
  imageSelections: z.array(FrozenImageSelection).default([]),
  subagents: FrozenSubagents.default({ enabled: false, maxChildren: 2, modelRefId: null, effort: null, allowedReadTools: [], crossProviderConsent: false }),
  // Continuation support (explicit operator flow, not a separate variant:
  // the payload references the original answer and carries its prefix).
  continueOf: z.string().nullable().optional(),
  prefix: z.string().nullable().optional(),
});

const ImageGenerateJob = z.object({
  ...CommonCore,
  operation: z.literal("image_generate"),
  prompt: z.string().min(1).max(20_000),
  size: z.string().max(20).optional(),
  title: z.string().max(200).optional(),
});

const ImageEditJob = z.object({
  ...CommonCore,
  operation: z.literal("image_edit"),
  prompt: z.string().min(1).max(20_000),
  size: z.string().max(20).optional(),
  assetId: id,
  sourceRevisionId: id,
  sourceBlobRef: z.string().min(1),
  sourceMimeType: z.string(),
  sourcePixelHash: z.string(),
  isMasked: z.boolean(),
  maskBlobRef: z.string().nullable(),
});

export const AcceptedInputV2 = z.discriminatedUnion("operation", [TurnJob, ImageGenerateJob, ImageEditJob]);
export type FrozenChildBinding = z.infer<typeof FrozenChildBinding>;
export type AcceptedInputV2 = z.infer<typeof AcceptedInputV2>;
export type AcceptedTurn = z.infer<typeof TurnJob>;
export type AcceptedImageGenerate = z.infer<typeof ImageGenerateJob>;
export type AcceptedImageEdit = z.infer<typeof ImageEditJob>;

/** Current input version — producers stamp it; older persisted shapes fail closed. */
export const ACCEPTED_INPUT_VERSION = 2 as const;

/**
 * Producer-side factory. Wraps a validated payload in the versioned envelope
 * and guarantees `version: 2`. Input must already be validated by the caller
 * (Zod at the route boundary); the factory re-checks the mandatory
 * destination binding so no producer can build an unbound executable job.
 */
export function buildAcceptedInput(
  job:
    | { operation: "turn"; payload: Record<string, unknown> }
    | { operation: "image_generate"; payload: Record<string, unknown> }
    | { operation: "image_edit"; payload: Record<string, unknown> },
): Record<string, unknown> {
  if (job.payload["connectionConfigRevision"] == null) {
    // Internal invariant violation, not user input: the acceptance path
    // resolved the revision in its transaction. Fail loudly.
    throw new Error(`buildAcceptedInput(${job.operation}): missing connectionConfigRevision at acceptance`);
  }
  return { operation: job.operation, ...job.payload, version: ACCEPTED_INPUT_VERSION };
}

/**
 * Routing-only classification for the worker: which executor owns this run.
 * This grants NO execution authority — the executor itself decodes through
 * `decodeAcceptedInput` and fails closed on unbound/unknown shapes.
 */
export function readAcceptedOperation(raw: string | null | undefined): "turn" | "image_generate" | "image_edit" | null {
  if (raw == null || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const op = parsed["operation"];
    if (op === "image_generate" || op === "image_edit") return op;
    return "turn";
  } catch {
    return null;
  }
}

export type DecodedAcceptedInput =
  | { executable: true; job: AcceptedInputV2 }
  | { executable: false; reason: "legacy_unbound"; message: string }
  | { executable: false; reason: "unknown_shape"; message: string };

/**
 * Consumer-side decoder — the ONE decode path for `runs.frozen_input_json`.
 * Fails closed on every shape it cannot prove executable:
 * - `version: 2` + schema-valid → executable job.
 * - legacy rows without `version` but with a present `connectionConfigRevision`
 *   still decode (versioned reads accept proven pre-V2 rows whose mandatory
 *   destination binding exists) so existing installations keep working; their
 *   execution still re-verifies the revision at every dispatch.
 * - anything without a destination revision (or unreadable) → non-executable
 *   with a recoverable resubmit explanation. Never invents authority from
 *   today's configuration.
 */
export function decodeAcceptedInput(raw: string | null | undefined): DecodedAcceptedInput {
  if (raw == null || raw.length === 0) {
    return { executable: false, reason: "unknown_shape", message: "Run has no accepted input record" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { executable: false, reason: "unknown_shape", message: "Accepted input record is unreadable" };
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { executable: false, reason: "unknown_shape", message: "Accepted input record is malformed" };
  }
  const rec = parsed as Record<string, unknown>;
  const op = typeof rec["operation"] === "string" ? rec["operation"] : "turn";
  const revision = rec["connectionConfigRevision"];
  // Destination binding is the one mandatory fact of every executable job.
  // A legacy row without it is preserved read-only and requires deliberate
  // resubmission (§A: a legacy decoder may preserve history; it may never
  // invent permission to execute).
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision <= 0) {
    const label = op === "image_generate" || op === "image_edit" ? "image job" : "turn";
    return {
      executable: false,
      reason: "legacy_unbound",
      message: `This queued ${label} predates destination binding; open the composer and resend it to a specific provider`,
    };
  }
  const result = AcceptedInputV2.safeParse(parsed);
  if (result.success) return { executable: true, job: result.data };
  // Structurally recognizable but schema-invalid: refuse with a safe message.
  return {
    executable: false,
    reason: "unknown_shape",
    message: `Accepted input record failed validation; resend the turn to rebuild it`,
  };
}
