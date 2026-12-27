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

/** Artifact-producing work scopes only — the run path never accepts `chat`. */
export const AviarchyRunWorkScope = z.enum(["investigate", "review", "write"]);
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

export const AviarchyRunDetailView = z.object({
  run: AviarchyRunView,
  /** The run's final assistant message, when the run reached one. */
  assistantMessage: z.object({
    id: z.string(),
    content: z.string(),
    status: z.string(),
    createdAt: z.string(),
  }).nullable(),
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
