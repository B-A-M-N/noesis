/**
 * Aviarchy integration contracts (P3-A, contract delta v1.1.1).
 *
 * Shared by `apps/server/src/routes/aviarchy.ts` (the authority: it parses
 * with these exact schemas) and by Aviarchy's `NoesisApiClient` so any
 * schema drift fails on either side. Definitions were moved verbatim from
 * the route file — the wire contract is unchanged.
 */
import { z } from "zod";
import { EffortRequest, WriteFormat } from "./enums.js";
import { ReasoningCapability } from "./reasoning.js";

/** Aviarchy project references are opaque UUID v4 (delta §1.1(3)). */
export const AviarchyProjectRefV4 = z
  .string()
  .uuid({ version: "v4" })
  .refine((value) => value[14] === "4", "aviarchyProjectRef must be UUID v4");

export const AviarchyCreateBindingRequest = z
  .object({
    aviarchyProjectRef: AviarchyProjectRefV4,
    actorRef: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict();
export type AviarchyCreateBindingRequest = z.infer<typeof AviarchyCreateBindingRequest>;

/** The binding view both peers agree on (minted by Noesis, delta §1.1(3-4)). */
export const AviarchyProjectBindingView = z.object({
  id: z.string().min(1),
  aviarchyProjectRef: AviarchyProjectRefV4,
  state: z.enum(["active", "revoked"]),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  actorRef: z.string().nullable(),
});
export type AviarchyProjectBindingView = z.infer<typeof AviarchyProjectBindingView>;

/** Orchestratable run scopes — the run path never accepts `chat`. `workflow`
 * produces conversational tool-loop runs (no document artifact). */
export const AviarchyRunWorkScope = z.enum(["workflow", "investigate", "review", "write"]);
export type AviarchyRunWorkScope = z.infer<typeof AviarchyRunWorkScope>;

export const AviarchyRunDetail = z.enum(["adaptive", "brief", "standard", "comprehensive"]);
export type AviarchyRunDetail = z.infer<typeof AviarchyRunDetail>;

export const AviarchyRunSubmissionRequest = z
  .object({
    bindingId: z.string().min(1).max(200),
    chatId: z.string().min(1).max(200).optional(),
    objective: z.string().min(1).max(100_000),
    workScope: AviarchyRunWorkScope,
    detail: AviarchyRunDetail.default("adaptive"),
    modelRefId: z.string().min(1).max(200),
    sourceScopeIds: z.array(z.string().min(1).max(200)).max(50).default([]),
    idempotencyKey: z.string().min(8).max(200),
    // U-2: reasoning depth controls, resolved at acceptance and frozen
    // into the run's accepted input (fail-closed 422 on incompatibility).
    effort: EffortRequest.default("auto"),
    /** Honored when workScope === "write". */
    writeFormat: WriteFormat.optional(),
    subagents: z
      .object({
        enabled: z.boolean(),
        maxChildren: z.number().int().min(1).max(4).optional(),
      })
      .optional(),
  })
  .strict();
export type AviarchyRunSubmissionRequest = z.infer<typeof AviarchyRunSubmissionRequest>;

export const AviarchyRunSubmissionResponse = z.object({
  runId: z.string().min(1),
  chatId: z.string().min(1),
  branchId: z.string().min(1),
  bindingId: z.string().min(1),
  workScope: AviarchyRunWorkScope,
  replayed: z.boolean(),
});
export type AviarchyRunSubmissionResponse = z.infer<typeof AviarchyRunSubmissionResponse>;

export const AviarchyReconciliationRequest = z
  .object({
    bindingId: z.string().min(1).max(200),
    executionId: z.string().min(1).max(200).regex(/^[^:]+$/),
    investigationId: z.string().min(1).max(200).regex(/^[^:]+$/),
    sequence: z.number().int().positive(),
    payload: z.record(z.string(), z.unknown()),
    supersedesReceiptId: z.string().min(1).max(200).optional(),
  })
  .strict();
export type AviarchyReconciliationRequest = z.infer<typeof AviarchyReconciliationRequest>;

/** Catalog read views (scope `aviarchy:catalog:read`). Only enabled
 * connections' models and binding-visible indexed sources are listed. */
export const AviarchyCatalogModelView = z.object({
  id: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().nullable(),
  connectionId: z.string().min(1),
  connectionName: z.string(),
  contextTokens: z.number().nullable(),
  maxOutputTokens: z.number().nullable(),
  /** U-2: the model's verified reasoning capability, null when unknown. */
  reasoning: ReasoningCapability.nullable(),
});
export type AviarchyCatalogModelView = z.infer<typeof AviarchyCatalogModelView>;

export const AviarchyCatalogSourceView = z.object({
  id: z.string().min(1),
  title: z.string(),
  kind: z.string(),
  origin: z.string(),
  accessScope: z.string(),
  revision: z.string().nullable(),
  updatedAt: z.string(),
});
export type AviarchyCatalogSourceView = z.infer<typeof AviarchyCatalogSourceView>;

/** Run observation views (scope `aviarchy:runs:read`). Binding-pinned. */
export const AviarchyRunView = z.object({
  runId: z.string().min(1),
  chatId: z.string().min(1),
  state: z.string(),
  workScope: AviarchyRunWorkScope,
  modelId: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type AviarchyRunView = z.infer<typeof AviarchyRunView>;

/** §behavioral: the accepted policy snapshot governing a run (null on legacy runs). */
export const AviarchyBehavioralPolicyView = z.object({
  profileId: z.string(),
  explicitlySelected: z.boolean(),
  moduleIds: z.array(z.string()),
  moduleVersions: z.array(z.string()).optional(),
  policyText: z.string().optional(),
  contentDigest: z.string(),
  stagePolicies: z
    .array(z.object({ stage: z.string(), moduleIds: z.array(z.string()) }))
    .optional(),
});
export type AviarchyBehavioralPolicyView = z.infer<typeof AviarchyBehavioralPolicyView>;

export const AviarchyBehavioralVerificationView = z.object({
  intact: z.boolean(),
  tampered: z.string().nullable(),
  tamperedStage: z.string().nullable(),
  registryDrift: z.boolean(),
  structurallyInvalid: z.boolean().optional(),
});
export type AviarchyBehavioralVerificationView = z.infer<typeof AviarchyBehavioralVerificationView>;

export const AviarchyContextPreviewResponse = z.object({
  preview: z.object({
    chatId: z.string().min(1),
    branchId: z.string().min(1),
    headMessageId: z.string().nullable(),
    report: z.unknown(),
    messageCount: z.number().int().nonnegative(),
    modelContextTokens: z.number().nullable().optional(),
    effectiveOutputReserve: z.number().nullable().optional(),
    behavioralPolicy: z.object({
      profileId: z.string(),
      explicitlySelected: z.boolean(),
      moduleIds: z.array(z.string()),
    }).optional(),
  }),
});
export type AviarchyContextPreviewResponse = z.infer<typeof AviarchyContextPreviewResponse>;

export const AviarchyRunDetailView = z.object({
  run: AviarchyRunView,
  /** The run's final assistant message, when the run reached one. */
  assistantMessage: z.object({
    id: z.string(),
    content: z.string(),
    status: z.string(),
    createdAt: z.string(),
  }).nullable(),
  /** §behavioral: accepted snapshot + integrity/drift verdicts (auditable from Aviarchy). */
  behavioralPolicy: AviarchyBehavioralPolicyView.nullable().optional(),
  behavioralPolicyVerification: AviarchyBehavioralVerificationView.optional(),
});
export type AviarchyRunDetailView = z.infer<typeof AviarchyRunDetailView>;

export const AviarchyRunArtifactView = z.object({
  documentId: z.string().min(1),
  title: z.string(),
  revision: z.number().int().positive(),
  changeSummary: z.string().nullable(),
  sections: z.unknown(),
  citations: z.unknown(),
  createdAt: z.string(),
});
export type AviarchyRunArtifactView = z.infer<typeof AviarchyRunArtifactView>;

export const AviarchyReconciliationReceiptView = z.object({
  id: z.string().min(1),
  identity: z.string().min(1),
  executionId: z.string().min(1),
  investigationId: z.string().min(1),
  sequence: z.number().int().positive(),
  bindingId: z.string().min(1),
  payloadDigest: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  supersedesReceiptId: z.string().nullable(),
  receivedAt: z.string(),
});
export type AviarchyReconciliationReceiptView = z.infer<typeof AviarchyReconciliationReceiptView>;

/** P0-5: a workspace snapshot pushed from Aviarchy (binding-scoped).
 * Files are bounded and path-checked; content digests dedupe replays. */
export const AviarchySourceSnapshotRequest = z.object({
  title: z.string().min(1).max(200),
  files: z.array(z.object({
    path: z.string().min(1).max(400),
    content: z.string().max(2_000_000),
  })).min(1).max(200),
  contentDigest: z.string().max(128).optional(),
});
export type AviarchySourceSnapshotRequest = z.infer<typeof AviarchySourceSnapshotRequest>;

export const AviarchySourceSnapshotResponse = z.object({
  sourceId: z.string().min(1),
  versionId: z.string().min(1),
  replayed: z.boolean(),
});
export type AviarchySourceSnapshotResponse = z.infer<typeof AviarchySourceSnapshotResponse>;

// ---------------------------------------------------------------------------
// W1: binding-scoped Research-surface reads. These mirror the route response
// shapes in apps/server/src/routes/aviarchy.ts so Aviarchy's renderer can
// parse every payload through a named contract instead of ad-hoc casts.
// ---------------------------------------------------------------------------

export const AviarchyChatSummary = z.object({
  chatId: z.string().min(1),
  title: z.string(),
  branchId: z.string().nullable(),
  lastRunId: z.string().nullable(),
  lastRunState: z.string().nullable(),
  workScope: z.string().nullable(),
  messageCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type AviarchyChatSummary = z.infer<typeof AviarchyChatSummary>;

export const AviarchyChatThread = z.object({
  chat: z.object({
    chatId: z.string().min(1),
    title: z.string(),
    projectId: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  activeBranchId: z.string().nullable().optional(),
  messages: z.array(z.object({
    id: z.string().min(1),
    branchId: z.string(),
    parentMessageId: z.string().nullable(),
    role: z.string(),
    content: z.string(),
    status: z.string(),
    settings: z.unknown().nullable(),
    usage: z.unknown().nullable(),
    createdAt: z.string(),
  })),
  runs: z.array(z.object({
    runId: z.string().min(1),
    state: z.string(),
    workScope: z.string().nullable(),
    assistantMessageId: z.string().nullable(),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
  })),
});
export type AviarchyChatThread = z.infer<typeof AviarchyChatThread>;

export const AviarchyDocumentSummary = z.object({
  documentId: z.string().min(1),
  chatId: z.string(),
  branchId: z.string(),
  title: z.string(),
  format: z.string(),
  currentRevision: z.number().int().nonnegative(),
  latestVersionId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AviarchyDocumentSummary = z.infer<typeof AviarchyDocumentSummary>;

export const AviarchyDocumentSection = z.object({
  id: z.string().optional(),
  title: z.string(),
  text: z.string(),
  order: z.number().int().nonnegative().optional(),
});
export type AviarchyDocumentSection = z.infer<typeof AviarchyDocumentSection>;

export const AviarchyDocumentDetail = z.object({
  document: z.object({
    documentId: z.string().min(1),
    chatId: z.string(),
    branchId: z.string(),
    title: z.string(),
    format: z.string(),
    currentRevision: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }),
  revisions: z.array(z.object({
    versionId: z.string().min(1),
    revision: z.number().int().nonnegative(),
    author: z.enum(["model", "user"]),
    baseRevision: z.number().int().nonnegative(),
    sections: z.array(z.unknown()),
    editRecords: z.array(z.unknown()),
    changeSummary: z.string().nullable(),
    createdAt: z.string(),
  })),
});
export type AviarchyDocumentDetail = z.infer<typeof AviarchyDocumentDetail>;

export const AviarchyDocumentRevisionRequest = z.object({
  baseRevision: z.number().int().nonnegative(),
  author: z.enum(["model", "user"]).default("user"),
  sections: z.array(AviarchyDocumentSection).min(1),
  /** P1-03 scoped regeneration parity with the in-app contract: when
   * present, sections lists ONLY regenerated sections and untouched base
   * sections carry forward byte-identically. */
  scopedSectionIds: z.array(z.string().min(1)).optional(),
  changeSummary: z.string().max(2000).optional(),
});
export type AviarchyDocumentRevisionRequest = z.infer<typeof AviarchyDocumentRevisionRequest>;

export const AviarchyDocumentRevisionResult = z.object({
  document: z.object({
    documentId: z.string().min(1),
    currentRevision: z.number().int().nonnegative(),
  }),
  versionId: z.string().min(1),
});
export type AviarchyDocumentRevisionResult = z.infer<typeof AviarchyDocumentRevisionResult>;

export const AviarchyDecisionRow = z.object({
  id: z.string().min(1),
  branchId: z.string(),
  selectedOption: z.string(),
  authorizingTurnId: z.string().nullable(),
  rationale: z.string(),
  alternatives: z.array(z.unknown()),
  constraints: z.array(z.unknown()),
  affectedClaims: z.array(z.unknown()),
  reversalConditions: z.array(z.unknown()),
  supersededBy: z.string().nullable(),
  // H-4 (audit): decision topic scope, surfaced to Aviarchy consumers.
  topic: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type AviarchyDecisionRow = z.infer<typeof AviarchyDecisionRow>;

export const AviarchyDecisionReverseRequest = z.object({
  reason: z.string().min(1).max(8000),
  authorizingTurnId: z.string().min(1),
});
export type AviarchyDecisionReverseRequest = z.infer<typeof AviarchyDecisionReverseRequest>;

export const AviarchyContextPreviewRequest = z.object({
  chatId: z.string().min(1),
  branchId: z.string().optional(),
  text: z.string().default(""),
  sourceScopeIds: z.array(z.string()).default([]),
  modelRefId: z.string().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});
export type AviarchyContextPreviewRequest = z.infer<typeof AviarchyContextPreviewRequest>;

// Superseded by AviarchyContextPreviewResponse (which adds behavioralPolicy
// and non-nullable branchId). Kept as a deprecated alias so any external
// import keeps typechecking; do not use in new code (audit round-3: two
// independent preview shapes were an API-contract drift point).
export const AviarchyContextPreview = AviarchyContextPreviewResponse.shape.preview;
export type AviarchyContextPreview = z.infer<typeof AviarchyContextPreview>;
