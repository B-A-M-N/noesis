/** Investigation type contracts (G-1 decomposition). Extracted verbatim
 * from investigation.ts; the facade re-exports everything. */
import type Database from "better-sqlite3";
import type {
  AcceptedBehavioralPolicy,
  ContentPart,
  DispatchRequest,
  EffortSelection,
  ProviderAdapter,
} from "@noesis/contracts";
import type { BlobStore } from "../../storage/blobs.js";
import type { SecretVault } from "../../storage/vault.js";
import type { LeaseToken } from "../dispatch-attempt.js";
import type { RoutingResponsibility } from "../../conversations/model-routing.js";
import type { RemoteReceipt } from "../investigation-plan.js";
import type { ValidatedEvidencePacket } from "../evidence-store.js";
import type { MaterialFile } from "../evidence-store.js";

export interface InvestigationFrozenInput {
  text?: string;
  attachments?: Array<{ id: string; name?: string }>;
  attachmentIds?: string[];
  sourceRefs?: FrozenSourceRefLite[];
  attachmentRefs?: FrozenAttachmentRefLite[];
  writeFormat?: string | null;
  frozenInstructions?: Array<{ id: string | null; kind: "instruction" | "pin" | "memory"; text: string }>;
  behavioralPolicy?: AcceptedBehavioralPolicy | null;
  mcpSelection?: { mode: "default" | "none" | "selected"; servers?: Array<{ serverId: string }> } | null;
  imageSelections?: Array<{ id: string; crop?: { x: number; y: number; width: number; height: number } }>;
}

export interface RunInvestigationParams {
  db: Database.Database;
  sources: import("@noesis/sources").SourceService;
  blobs: BlobStore;
  mcp?: McpClientManagerLite;
  runId: string;
  chatId: string;
  branchId: string;
  assistantMessageId: string;
  userId: string;
  connectionId: string | null;
  modelId: string | null;
  adapter: ProviderAdapter;
  effortSelection: EffortSelection;
  workScope: "chat" | "workflow" | "investigate" | "review" | "write";
  frozen: InvestigationFrozenInput;
  signal: AbortSignal;
  lease?: LeaseToken;
  routeFor?: ((responsibility: RoutingResponsibility) => { connectionId: string; modelId: string; source: "responsibility" | "turn" }) | null;
  vault: SecretVault;
  hasDeadline?: boolean;
}

type McpClientManagerLite = import("@noesis/sources").McpClientManager;

export interface FrozenSourceRefLite {
  id: string;
  kind: string;
  label?: string;
  versionId?: string | null;
}

export interface FrozenAttachmentRefLite {
  id: string;
  name?: string;
}

/** Mutable run accumulators threaded through the settlement phase (G-1):
 * the exact closure variables the original runInvestigation body mutated. */
export interface InvestigationState {
  remoteReceipts: RemoteReceipt[];
  inaccessibleSources: string[];
  coverageLimits: string[];
  /** C2: sources whose CONTENT was actually cut in this run (host-clipped,
   * peer-truncated without a resolvable continuation). Distinct from
   * coverageLimits, which mixes general budget/stop messages. */
  truncatedSources: string[];
  evidenceJson: string[];
  evidencePackets: ValidatedEvidencePacket[];
  sourceDependent: boolean;
  allProposalsRejected: boolean;
  acceptedEvidenceCount: number;
  validatedRejectedCount: number;
  routedCritiqueIdentity: { connectionId: string; modelId: string } | null;
  /** C1 (review §C1): the ACTUAL published synthesis author. Independence
   * is critique-vs-synthesis, never critique-vs-turn-destination — the
   * synthesis may be independently routed via finalSynthesis. */
  routedSynthesisIdentity: { connectionId: string; modelId: string } | null;
  comparisonJson: string | null;
  critiqueJson: string | null;
  frameJson: string | null;
  synthesisRaw: string | null;
  editsRaw: string | null;
  checksJson: string | null;
  consecutiveNoProgress: number;
  lastEvidenceCount: number;
  partial: boolean;
  stopReason: string | null;
  stageWindows: Partial<Record<string, boolean>>;
}

export type { ContentPart, DispatchRequest, EffortSelection, ProviderAdapter, Database, MaterialFile };
