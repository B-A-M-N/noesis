import { z } from "zod";
import { ClaimStatus, ClaimType, Detail, ExtractionStatus, ID, ISO, QuestionState, Role, SourceKind, WorkScope } from "./enums.js";

export const Chat = z.object({
  id: ID,
  title: z.string(),
  projectId: ID.nullable(),
  createdAt: ISO,
  updatedAt: ISO,
  archived: z.boolean(),
  pinned: z.boolean(),
});
export type Chat = z.infer<typeof Chat>;

export const Branch = z.object({
  id: ID,
  chatId: ID,
  parentId: ID.nullable(),
  headMessageId: ID.nullable(),
  createdAt: ISO,
});
export type Branch = z.infer<typeof Branch>;

export const Citation = z.object({
  evidenceId: ID,
  label: z.string(),
  sourceVersionId: ID,
  locator: z.string(),
  excerpt: z.string(),
  contextBefore: z.string().optional(),
  contextAfter: z.string().optional(),
  url: z.string().nullable().optional(),
  retrievedAt: ISO,
});
export type Citation = z.infer<typeof Citation>;

export const Message = z.object({
  id: ID,
  chatId: ID,
  branchId: ID,
  parentId: ID.nullable(),
  role: Role,
  content: z.string(),
  status: z.enum(["streaming", "complete", "partial", "failed", "cancelled"]),
  createdAt: ISO,
  contextExcluded: z.boolean().optional(),
  citations: z.array(Citation).default([]),
  settings: z
    .object({
      effort: z.string().nullable().optional(),
      detail: Detail.nullable().optional(),
      workScope: WorkScope.nullable().optional(),
      model: z.string().nullable().optional(),
      connectionId: ID.nullable().optional(),
    })
    .nullable()
    .optional(),
  usage: z
    .object({
      inputTokens: z.number().int(),
      outputTokens: z.number().int(),
      reasoningTokens: z.number().int().nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type Message = z.infer<typeof Message>;

export const SourceVersion = z.object({
  id: ID,
  sourceId: ID,
  chatId: ID.nullable(),
  projectId: ID.nullable(),
  kind: SourceKind,
  origin: z.string(),
  locator: z.string(),
  contentHash: z.string(),
  revision: z.string().nullable(),
  observedAt: ISO,
  extractionStatus: ExtractionStatus,
  byteSize: z.number().int().nonnegative(),
  lineCount: z.number().int().nonnegative().nullable().optional(),
  parserCoverage: z.string().nullable().optional(),
  accessScope: z.enum(["owner", "project", "chat"]),
});
export type SourceVersion = z.infer<typeof SourceVersion>;

export const Evidence = z.object({
  id: ID,
  sourceVersionId: ID,
  branchId: ID,
  locator: z.string(),
  excerpt: z.string(),
  captureMethod: z.enum(["direct_read", "search", "line_read", "tool", "user_supplied", "mcp_resource"]),
  retrievedAt: ISO,
  truncated: z.boolean(),
  symbol: z.string().nullable().optional(),
  lineStart: z.number().int().nullable().optional(),
  lineEnd: z.number().int().nullable().optional(),
  page: z.number().int().nullable().optional(),
});
export type Evidence = z.infer<typeof Evidence>;

export const Question = z.object({
  id: ID,
  branchId: ID,
  parentId: ID.nullable(),
  text: z.string(),
  decisionAffected: z.string().nullable().optional(),
  priority: z.number().int(),
  state: QuestionState,
  nextUsefulCheck: z.string().nullable().optional(),
  blocker: z.string().nullable().optional(),
  createdAt: ISO,
});
export type Question = z.infer<typeof Question>;

export const Claim = z.object({
  id: ID,
  branchId: ID,
  statement: z.string(),
  type: ClaimType,
  supportingEvidenceIds: z.array(ID),
  conflictingEvidenceIds: z.array(ID),
  dependencies: z.array(ID),
  status: ClaimStatus,
  lastCheckedAt: ISO.nullable().optional(),
  semanticCheck: z
    .object({
      verdict: z.enum(["supports", "does_not_support", "unclear"]),
      note: z.string(),
      checkedAt: ISO,
      method: z.enum(["deterministic", "semantic_model"]),
    })
    .nullable()
    .optional(),
});
export type Claim = z.infer<typeof Claim>;

export const Decision = z.object({
  id: ID,
  branchId: ID,
  selectedOption: z.string(),
  authorizingTurnId: ID.nullable(),
  rationale: z.string(),
  alternatives: z.array(z.string()),
  constraints: z.array(z.string()),
  affectedClaimIds: z.array(ID),
  reversalConditions: z.array(z.string()),
  supersededBy: ID.nullable().optional(),
  createdAt: ISO,
});
export type Decision = z.infer<typeof Decision>;

export const DocumentSection = z.object({
  id: ID,
  documentId: ID,
  order: z.number().int(),
  title: z.string(),
  text: z.string(),
  supportingClaimIds: z.array(ID),
  referencedDecisionIds: z.array(ID),
  freshness: z.enum(["fresh", "stale", "unknown"]),
  author: z.enum(["model", "user"]),
  revision: z.number().int(),
});
export type DocumentSection = z.infer<typeof DocumentSection>;

export const Document = z.object({
  id: ID,
  chatId: ID,
  branchId: ID,
  title: z.string(),
  format: z.enum(["design", "decision_record", "implementation_brief", "exact_edits", "custom"]),
  currentRevision: z.number().int(),
  createdAt: ISO,
  updatedAt: ISO,
  sections: z.array(DocumentSection).default([]),
});
export type Document = z.infer<typeof Document>;

export const EditRecord = z.object({
  id: ID,
  requires: z.array(ID),
  target: z.object({
    path: z.string(),
    kind: z.enum(["existing", "proposed"]),
    symbol: z.string().nullable().optional(),
    revision: z.string().nullable().optional(),
  }),
  evidence: z.array(z.string()),
  current: z.string(),
  change: z.string(),
  invariant: z.string(),
  blockedBy: z.array(z.string()),
  tests: z.array(
    z.object({
      id: ID,
      given: z.string(),
      when: z.string(),
      expect: z.string(),
      status: z.enum(["proposed", "observed"]),
    }),
  ),
});
export type EditRecord = z.infer<typeof EditRecord>;

export const DocumentRevision = z.object({
  id: ID,
  documentId: ID,
  revision: z.number().int(),
  createdAt: ISO,
  author: z.enum(["model", "user"]),
  baseRevision: z.number().int(),
  sections: z.array(DocumentSection),
  editRecords: z.array(EditRecord).default([]),
  changeSummary: z.string().nullable().optional(),
});
export type DocumentRevision = z.infer<typeof DocumentRevision>;

export const Project = z.object({
  id: ID,
  name: z.string(),
  instructions: z.string().default(""),
  allowedConnectionIds: z.array(ID).nullable(),
  createdAt: ISO,
});
export type Project = z.infer<typeof Project>;

export const Grant = z.object({
  id: ID,
  subject: z.object({ kind: z.enum(["tool", "source", "connection"]), id: ID }),
  scope: z.enum(["project", "chat", "branch"]),
  scopeId: ID,
  grantedAt: ISO,
  revokedAt: ISO.nullable().optional(),
  note: z.string().nullable().optional(),
});
export type Grant = z.infer<typeof Grant>;

export const ConnectionConfig = z.object({
  id: ID,
  name: z.string(),
  kind: z.enum(["responses", "chat_completions"]),
  baseUrl: z.string(),
  modelIds: z.array(z.string()).default([]),
  defaultModelId: z.string().nullable(),
  enabled: z.boolean(),
  createdAt: ISO,
  updatedAt: ISO,
  verifiedFeatures: z
    .object({
      tools: z.boolean().nullable().optional(),
      streaming: z.boolean().nullable().optional(),
      reasoning: z.boolean().nullable().optional(),
      structuredOutput: z.boolean().nullable().optional(),
      checkedAt: ISO.nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type ConnectionConfig = z.infer<typeof ConnectionConfig>;

export const Settings = z.object({
  theme: z.enum(["system", "light", "dark"]).default("system"),
  personalInstructions: z.string().default(""),
  defaultEffort: z.string().nullable().default(null),
  defaultDetail: z.enum(["adaptive", "brief", "standard", "comprehensive"]).default("adaptive"),
  sendOnEnter: z.boolean().default(true),
  usageCapTokensPerDay: z.number().int().nullable().default(null),
});
export type Settings = z.infer<typeof Settings>;
