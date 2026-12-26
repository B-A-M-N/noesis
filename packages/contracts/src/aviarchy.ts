/**
 * Aviarchy integration contracts (P3-A, contract delta v1.1.1).
 *
 * Shared by `apps/server/src/routes/aviarchy.ts` (the authority: it parses
 * with these exact schemas) and by Aviarchy's `NoesisApiClient` so any
 * schema drift fails on either side. Definitions were moved verbatim from
 * the route file — the wire contract is unchanged.
 */
import { z } from "zod";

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
