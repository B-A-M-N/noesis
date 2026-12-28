/**
 * Shared web-only data types that genuinely cross feature boundaries.
 *
 * Owns the `PendingSelectionItem` contract produced by the image workspace
 * and consumed by conversation turn submission. Features import the type from
 * here instead of reaching into a sibling feature's internals (§4 boundary
 * rule): internal hooks stay private, only data types are shared.
 */

export interface PendingSelectionItem {
  selectionId: string;
  revisionId: string;
  parentAttachmentId: string | null;
  label: string;
  delivery: "crop" | "crop_and_overview" | "full";
}

/**
 * Typed failure surfaced in the conversation error banner. Display text
 * (`message`) is shown to the user; the remaining fields are the safe,
 * structured copy surface (see CopyErrorDetails) — never free-form provider
 * text, prompts or URLs. `retryable` is a known tri-state: omitted when the
 * disposition cannot be classified (e.g. a network failure with no status).
 */
export interface ConversationError {
  message: string;
  status?: number;
  code?: string;
  requestId?: string;
  retryable?: boolean;
  /** Known originating operation, e.g. "send_turn", "compare". Omit when unknown. */
  operation?: string;
}

/** §6: composer submission contract shared with the conversations feature. */
export interface ComposerSubmitPayload {
  text: string;
  effort: string;
  /** null = untouched: the server resolves the saved default (§6). */
  detail: string | null;
  workScope: string;
  /** B1: Write-only deliverable preset; present only for workScope=write. */
  writeFormat?: string;
  /** §behavioral: null = untouched (inherit owner default); an explicit
   * pick, including "default", is a real one-turn choice. */
  behavioralProfile?: string | null;
  attachmentIds: string[];
  useSubagents: boolean;
  idempotencyKey: string;
  /** §6 per-turn MCP selection (chips). Omitted = default behavior. */
  mcpSelection: { mode: "default" } | { mode: "none" } | { mode: "selected"; servers: Array<{ serverId: string }> };
  /** §7 P0: the explicit Allow-once decision captured by the permission
   * dialog. Present ONLY when the user approved this turn; never derived
   * from selection state, and never persisted in drafts. */
  allowOnce?: { servers: Array<{ serverId: string }> };
}

export type ComposerSubmitResult =
  | { outcome: "accepted"; resolvedBranchId?: string | null }
  | { outcome: "rejected"; message: string; resolvedBranchId?: string | null }
  | { outcome: "uncertain"; message: string; resolvedBranchId?: string | null };
