import { RUN_EVENT_TYPES, type ProviderPreset, type Chat, type Message, type RunEvent, type RunView, type EffortSelection } from "@noesis/contracts";
import type { ConversationError } from "./shared/types.js";

export interface UsageResponse {
  usage: {
    inputTokens: number;
    outputTokens: number;
    exactCostMicros: number | null;
    costByCurrency: Array<{ currency: string; amount: number; exact_micros: number | null }>;
    unpricedCount: number;
  };
  unresolvedLiabilities?: Array<{
    attemptId: string;
    state: string;
    reason: string | null;
    reservedCostAmount: number | null;
    reservedCostCurrency: string | null;
    reservedPriceVersion: string | null;
    reservedTotalTokens: number | null;
    recordedAt: string;
  }>;
  byModel?: Array<{ key: string | null; inputTokens: number; outputTokens: number; cachedInputTokens: number; costAmount: number | null; costCurrency: string | null }>;
  byConnection?: Array<{ key: string | null; inputTokens: number; outputTokens: number; cachedInputTokens: number; costAmount: number | null; costCurrency: string | null }>;
  spendCaps?: {
    currency: string | null;
    daily: { cap: number; used: number } | null;
    weekly: { cap: number; used: number } | null;
    monthly: { cap: number; used: number } | null;
  } | null;
  cache?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    reasoningTokens: number;
    cacheHitPercent: number | null;
    telemetryCoverage: { withTelemetry: number; total: number };
  };
}

const BASE = "/api/v1";

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  // FormData sets its own multipart boundary; only default JSON for string bodies.
  const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (!isForm && init.body != null && !("content-type" in headers)) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    credentials: "same-origin",
    headers,
    ...init,
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let details: unknown;
    let requestId: string | undefined;
    let code: string | undefined;
    let serverRetryable: boolean | undefined;
    try {
      const body = (await res.json()) as {
        error?: { message?: string; details?: unknown; requestId?: string | null; code?: unknown; retryable?: unknown };
      };
      if (body.error?.message) message = body.error.message;
      details = body.error?.details;
      requestId = body.error?.requestId ?? undefined;
      // Stable server decision code, allowlisted form: lowercase identifiers
      // only. Arbitrary server strings never reach the clipboard surface.
      if (typeof body.error?.code === "string" && /^[a-z0-9_]+$/.test(body.error.code)) code = body.error.code;
      // Preserve an explicit false; the server knows its own retry policy.
      if (typeof body.error?.retryable === "boolean") serverRetryable = body.error.retryable;
    } catch {
      // ignore parse errors
    }
    const err = new ApiError(message, res.status, details, requestId, code);
    if (serverRetryable !== undefined) err.serverRetryable = serverRetryable;
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) return (await res.json()) as T;
  // Markdown/text exports (e.g. GET /chats/:id/export?format=md) come back
  // as plain text — parsing them as JSON would throw or corrupt the body.
  return (await res.text()) as unknown as T;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly details?: unknown,
    /** Stable server-generated ID for quoting a failed action in support/logs. */
    readonly requestId?: string,
    /** Server-provided error code, when the envelope carried one. */
    readonly code?: string,
  ) {
    super(requestId ? `${message} (request ${requestId})` : message);
    this.name = "ApiError";
  }

  /** Explicit server retry decision (true/false); undefined = unknown. */
  serverRetryable?: boolean;
}

/**
 * Build the safe banner/copy record for a failed action. `message` is the
 * display text only — it NEVER flows into the copy payload. Retryable is
 * classified only when a disposition is actually known: 5xx and network-type
 * failures are retryable, 4xx (except 409/429) are not; anything else stays
 * unknown and is omitted from diagnostics.
 */
export function toConversationError(
  err: unknown,
  operation: string,
): ConversationError {
  if (err instanceof ApiError) {
    // The server's explicit decision always wins — it knows the actual
    // policy (idempotency conflicts, stale heads, paid actions are NOT
    // blanket-retryable despite generic 409/408 heuristics). When absent:
    // 5xx/429 retryable, 4xx not, unknown stays omitted.
    const retryable =
      err.serverRetryable !== undefined
        ? err.serverRetryable
        : err.status >= 500 || err.status === 429
          ? true
          : err.status >= 400 && err.status < 500
            ? false
            : undefined;
    return {
      message: err.message,
      status: err.status,
      code: err.code,
      requestId: err.requestId,
      ...(retryable === undefined ? {} : { retryable }),
      operation,
    };
  }
  // Non-HTTP failure (TypeError from fetch, abort, etc.): keep the display
  // text; no status/code/ID exist and the retry disposition is unknown.
  return { message: err instanceof Error ? err.message : String(err), operation };
}

export interface HealthResponse {
  status: string;
  bootstrapped: boolean;
  version: string;
}

/** Normalize snake_case SQLite chat rows and camelCase DTOs into one typed Chat shape. */
export function normalizeChat(raw: unknown): Chat {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    id: String(r["id"] ?? ""),
    projectId: (r["projectId"] ?? r["project_id"] ?? null) as string | null,
    title: String(r["title"] ?? "New chat"),
    pinned: Boolean(r["pinned"]),
    archived: Boolean(r["archived"]),
    createdAt: String(r["createdAt"] ?? r["created_at"] ?? ""),
    updatedAt: String(r["updatedAt"] ?? r["updated_at"] ?? ""),
  };
}

export interface ChatListResponse { chats: Chat[]; }
export interface ActiveRunDescriptor {
  runId: string;
  messageId: string;
  state: string;
  stateVersion: number;
}
export interface ChatDetailResponse {
  chat: Chat;
  branches: Array<{ id: string; parent_id: string | null; head_message_id: string | null }>;
  messages: Message[];
  activeBranchId?: string;
  headMessageId?: string | null;
  branchModelRefId?: string | null;
  activeRun?: ActiveRunDescriptor | null;
  lastRunId?: string | null;
  /** Present when the read was anchored to a search hit rather than the head. */
  anchorMessageId?: string | null;
  /** True when older ancestors exist beyond this page (§G backfill contract). */
  historyTruncated?: boolean;
  /** Oldest message on the returned page; the backfill anchor for loading more. */
  oldestMessageId?: string | null;
  /** §R10: newest message on a forward page; the cursor for loading newer. */
  newestMessageId?: string | null;
}
export interface ConnectionListResponse { connections: Array<Record<string, unknown>>; }
/** P0 §2: typed composer → POST /turns body. `allowOnce` carries the user's
 * explicit one-turn approval decision (composer dialog), kept OUT of drafts. */
export interface TurnPostBody {
  text: string;
  branchId?: string;
  expectedHeadMessageId?: string | null;
  editMessageId?: string;
  effort?: string;
  detail?: string;
  workScope: string;
  /** §behavioral: omitted = inherit owner default; explicit = one-turn choice. */
  behavioralProfile?: string;
  attachmentIds: string[];
  imageSelections: Array<{ selectionId: string; revisionId: string; delivery: string }>;
  sourceScopeIds: string[];
  subagents: { enabled: boolean };
  modelRefId: string;
  idempotencyKey: string;
  mcpSelection?: { mode: "default" } | { mode: "none" } | { mode: "selected"; servers: Array<{ serverId: string; selectedToolNames?: string[] }> };
  allowOnce?: { servers: Array<{ serverId: string; selectedToolNames?: string[] }> };
}

export interface TurnResponse {
  userMessageId: string;
  messageId: string;
  runId: string;
  branchId: string;
  headMessageId: string;
  stateVersion: number;
  resolution: EffortSelection;
}
export interface RunResponse { run: RunView; }
export interface SearchResponse { results: Array<Record<string, unknown>>; }

export const api = {
  health: () => request<HealthResponse>("/health"),
  // P1 §5.1: the ONE authenticated probe the shell awaits. 401 = signed
  // out; 200 = setup or authenticated. Protected responses can no longer
  // race the composer into view.
  sessionProbe: () =>
    request<{ state: "setup" | "authenticated"; userId?: string }>("/session"),
  bootstrap: (setupSecret: string, password: string) =>
    request<{ ok: boolean }>("/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret, password }) }),
  login: (password: string) => request<{ ok: boolean }>("/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => request<{ ok: boolean }>("/logout", { method: "POST" }),

  listChats: async (includeArchived = false): Promise<ChatListResponse> => {
    const res = await request<{ chats: unknown[] }>(`/chats${includeArchived ? "?includeArchived=1" : ""}`);
    return { chats: (res.chats ?? []).map(normalizeChat) };
  },
  // attachmentIds === undefined (unresolved map) travels as an omitted
  // field: the server keeps stored IDs instead of wiping them (check 12).
  saveDraft: (branchId: string, text: string, attachmentIds?: string[], mcpSelection?: unknown) =>
    request<{ ok: boolean }>("/drafts", {
      method: "PUT",
      body: JSON.stringify({
        branchId,
        text,
        ...(attachmentIds === undefined ? {} : { attachmentIds }),
        // §10: an explicit selection (even {mode:"none"}-like empties from
        // the composer) travels; undefined keeps the stored one.
        ...(mcpSelection === undefined ? {} : { mcpSelection }),
      }),
    }),
  getAttachmentMeta: (id: string) =>
    request<{ id: string; filename: string; mimeType: string | null; byteSize: number }>(
      `/attachments/${encodeURIComponent(id)}`,
    ),
  listDrafts: () =>
    request<{ drafts: Array<{ branch_id: string; text: string; attachmentIds?: string[]; mcpSelection?: unknown }> }>("/drafts"),
  getChat: async (idOrPath: string): Promise<ChatDetailResponse> => {
    const res = await request<ChatDetailResponse>(`/chats/${idOrPath.includes("?") ? idOrPath : encodeURIComponent(idOrPath)}`);
    return { ...res, chat: normalizeChat(res.chat) };
  },
  /** Older-history backfill: the bounded page ENDING just before beforeMessageId (§G). */
  getOlderMessages: async (chatId: string, branchId: string, beforeMessageId: string): Promise<ChatDetailResponse> => {
    const params = new URLSearchParams({ branchId, beforeMessageId });
    const res = await request<ChatDetailResponse>(`/chats/${encodeURIComponent(chatId)}?${params.toString()}`);
    return { ...res, chat: normalizeChat(res.chat) };
  },
  /** §R10: newer-history forward fill: the bounded page STARTING just after afterMessageId. */
  getNewerMessages: async (chatId: string, branchId: string, afterMessageId: string): Promise<ChatDetailResponse> => {
    const params = new URLSearchParams({ branchId, afterMessageId });
    const res = await request<ChatDetailResponse>(`/chats/${encodeURIComponent(chatId)}?${params.toString()}`);
    return { ...res, chat: normalizeChat(res.chat) };
  },
  createChat: async (title?: string, temporary?: boolean, projectId?: string | null): Promise<{ chat: Chat }> => {
    const res = await request<{ chat: unknown }>("/chats", {
      method: "POST",
      body: JSON.stringify({ title, temporary: temporary ?? false, projectId: projectId ?? null }),
    });
    return { chat: normalizeChat(res.chat) };
  },
  updateChat: async (id: string, patch: Record<string, unknown>): Promise<{ chat: Chat }> => {
    const res = await request<{ chat: unknown }>(`/chats/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
    return { chat: normalizeChat(res.chat) };
  },
  deleteChat: (id: string) => request<{ ok: boolean }>(`/chats/${encodeURIComponent(id)}`, { method: "DELETE" }),
  deleteMessage: (chatId: string, messageId: string, branchId: string) =>
    request<{ ok: boolean; deleted: number }>(`/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
      body: JSON.stringify({ branchId }),
    }),
  refreshSource: (id: string, body?: { text?: string }) =>
    // changedSourceFiles() returns plain path strings.
    request<{ changed: boolean; changedFiles: string[] }>(`/sources/${encodeURIComponent(id)}/refresh`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),
  deleteSource: (id: string) => request<{ ok: boolean }>(`/sources/${encodeURIComponent(id)}`, { method: "DELETE" }),
  deleteDocument: (id: string) =>
    request<{ ok: boolean }>(`/documents/${encodeURIComponent(id)}`, { method: "DELETE" }),
  exportChat: (id: string) => request<Record<string, unknown>>(`/chats/${encodeURIComponent(id)}/export`),
  exportChatMarkdown: (id: string) =>
    request<string>(`/chats/${encodeURIComponent(id)}/export?format=md`, { headers: { accept: "text/markdown" } }),
  importChat: async (payload: Record<string, unknown>): Promise<{ chat: Chat }> => {
    const res = await request<{ chat: unknown }>("/chats/import", { method: "POST", body: JSON.stringify(payload) });
    return { chat: normalizeChat(res.chat) };
  },
  setMessageExcluded: (messageId: string, excluded: boolean) =>
    request<{ ok: boolean; messageId: string; excluded: boolean }>(
      `/messages/${encodeURIComponent(messageId)}/context-exclusion`,
      { method: "PATCH", body: JSON.stringify({ excluded }) },
    ),

  search: (q: string) => request<SearchResponse>(`/search?q=${encodeURIComponent(q)}`),
  searchFiltered: (
    q: string,
    filters: { projectId?: string; chatId?: string; from?: string; to?: string; modelId?: string },
  ) => {
    const params = new URLSearchParams({ q });
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    return request<SearchResponse>(`/search?${params.toString()}`);
  },

  // P0 §2 (typed send): the composer path serializes through this typed
  // shape — never an untyped record. mcpSelection and the explicit one-turn
  // decision travel with the body so the provider sees EXACTLY what the
  // composer displayed.
  submitTurn: (chatId: string, body: TurnPostBody) =>
    request<TurnResponse>(`/chats/${encodeURIComponent(chatId)}/turns`, { method: "POST", body: JSON.stringify(body) }),

  branchFrom: (chatId: string, fromMessageId: string, idempotencyKey: string, mode: "branch" | "fork" = "branch", title?: string) =>
    request<{ chatId: string; branchId: string; headMessageId: string | null; forked: boolean }>(`/chats/${encodeURIComponent(chatId)}/branches`, {
      method: "POST",
      body: JSON.stringify({ fromMessageId, idempotencyKey, mode, title }),
    }),

  regenerate: (
    chatId: string,
    userMessageId: string,
    idempotencyKey: string,
    assistantMessageId?: string,
    destination?: { connectionId: string; modelId: string },
  ) =>
    request<{ runId: string; messageId: string; branchId: string; userMessageId: string }>(`/chats/${encodeURIComponent(chatId)}/regenerate`, {
      method: "POST",
      body: JSON.stringify({
        userMessageId,
        idempotencyKey,
        ...(assistantMessageId ? { assistantMessageId } : {}),
        ...(destination ? { connectionId: destination.connectionId, modelId: destination.modelId } : {}),
      }),
    }),

  compareTurn: (body: Record<string, unknown>) =>
    request<{
      runs: Array<{ runId: string; messageId: string; branchId: string; connectionId: string; modelId: string }>;
    }>("/compare", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  continueMessage: (
    chatId: string,
    assistantMessageId: string,
    idempotencyKey: string,
    opts?: { branchId?: string | null; expectedHeadMessageId?: string | null },
  ) =>
    request<{ runId: string; messageId: string; branchId: string; continues: string }>(`/chats/${encodeURIComponent(chatId)}/continue`, {
      method: "POST",
      body: JSON.stringify({
        assistantMessageId,
        idempotencyKey,
        ...(opts?.branchId ? { branchId: opts.branchId } : {}),
        ...(opts?.expectedHeadMessageId ? { expectedHeadMessageId: opts.expectedHeadMessageId } : {}),
      }),
    }),

  /** Sibling branches sharing the same parent branch: for prev/next navigation. */
  siblingBranches: (chatId: string, _branchId: string) => request<ChatDetailResponse>(`/chats/${encodeURIComponent(chatId)}`),

  getRun: (runId: string) => request<RunResponse>(`/runs/${encodeURIComponent(runId)}`),
  runAction: (runId: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
    request<RunResponse>(`/runs/${encodeURIComponent(runId)}/actions`, { method: "POST", body: JSON.stringify(body), headers }),

  listConnections: () => request<ConnectionListResponse>("/connections"),
  createConnection: (body: Record<string, unknown>) => request<{ connection: Record<string, unknown> }>("/connections", { method: "POST", body: JSON.stringify(body) }),
  updateConnection: (id: string, patch: Record<string, unknown>) =>
    request<{ connection: Record<string, unknown> }>(`/connections/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteConnection: (id: string) => request<{ ok: boolean }>(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listProviderPresets: () => request<{ presets: ProviderPreset[] }>("/provider-presets"),
  testConnection: (body: Record<string, unknown>) => request<{ ok: boolean; models?: string[]; error?: string; inferenceTested?: boolean }>("/connections/test", { method: "POST", body: JSON.stringify(body) }),
  saveConnectionModels: (id: string, body: Record<string, unknown>) =>
    request<{ ok: boolean; defaultModelId: string | null }>(`/connections/${encodeURIComponent(id)}/models`, { method: "POST", body: JSON.stringify(body) }),
  listModels: () => request<{ models: Array<Record<string, unknown>> }>("/models"),

  listSources: (chatId?: string) =>
    request<{ sources: Array<Record<string, unknown>> }>(`/sources${chatId ? `?chatId=${encodeURIComponent(chatId)}` : ""}`),
  createSource: (body: Record<string, unknown>) => request<{ source: Record<string, unknown> }>("/sources", { method: "POST", body: JSON.stringify(body) }),
  uploadSource: (file: File, chatId?: string) => {
    const form = new FormData();
    form.append("file", file);
    const qs = chatId ? `?chatId=${encodeURIComponent(chatId)}` : "";
    return request<{
      source: Record<string, unknown> | null;
      extractionStatus: string;
      attachmentId?: string;
      assetId?: string;
      revisionId?: string;
      width?: number;
      height?: number;
    }>(`/sources/upload${qs}`, { method: "POST", body: form });
  },

  // --- Images (Stages 2 & 3) ---
  listImages: (chatId?: string) =>
    request<{ images: Array<Record<string, unknown>> }>(`/images${chatId ? `?chatId=${encodeURIComponent(chatId)}` : ""}`),
  getImage: (assetId: string) =>
    request<{
      asset: Record<string, unknown>;
      revisions: Array<Record<string, unknown>>;
      selections: Array<Record<string, unknown>>;
    }>(`/images/${encodeURIComponent(assetId)}`),
  createImageSelection: (revisionId: string, body: Record<string, unknown>) =>
    request<{ selection: Record<string, unknown> }>(`/images/revisions/${encodeURIComponent(revisionId)}/selections`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateImageSelection: (id: string, patch: { label?: string; note?: string }) =>
    request<{ selection: Record<string, unknown> }>(`/images/selections/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteImageSelection: (id: string) =>
    request<{ ok: boolean }>(`/images/selections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  generateImage: (body: Record<string, unknown>) =>
    request<{
      assetId: string;
      revisionId: string;
      attachmentId: string;
      runId: string;
      chatId: string | null;
      branchId: string | null;
      projectId: string | null;
      width: number;
      height: number;
    }>("/images/generate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  editImage: (assetId: string, body: Record<string, unknown>) =>
    request<{ assetId: string; revisionId: string; status: string; changedInsideMask: boolean; protectedPixelsVerified: boolean }>(
      `/images/${encodeURIComponent(assetId)}/edit`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  acceptImageRevision: (assetId: string, revisionId: string, expectedHeadRevisionId: string) =>
    request<{ ok: boolean; headRevisionId: string }>(
      `/images/${encodeURIComponent(assetId)}/revisions/${encodeURIComponent(revisionId)}/accept`,
      { method: "POST", body: JSON.stringify({ expectedHeadRevisionId }) },
    ),
  rejectImageRevision: (assetId: string, revisionId: string) =>
    request<{ ok: boolean }>(
      `/images/${encodeURIComponent(assetId)}/revisions/${encodeURIComponent(revisionId)}/reject`,
      { method: "POST" },
    ),
  restoreImageRevision: (assetId: string, revisionId: string, expectedHeadRevisionId: string) =>
    request<{ ok: boolean; headRevisionId: string }>(
      `/images/${encodeURIComponent(assetId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
      { method: "POST", body: JSON.stringify({ expectedHeadRevisionId }) },
    ),

  listMcpServers: () => request<{ servers: Array<Record<string, unknown>> }>("/mcp/servers"),
  listMcpLaunchProfiles: () => request<{ profiles: Array<{ id: string; command: string }> }>("/mcp/launch-profiles"),
  // §4 mention catalog: sanitized display data for the composer picker.
  listMcpMentions: () =>
    request<{
      mentions: Array<{
        serverId: string;
        name: string;
        alias: string;
        toolCount: number;
        approvedCount: number;
        approvedToolNames: string[];
        connected: boolean;
        disabled: boolean;
        needsGrantHint: boolean;
      }>;
    }>("/mcp/mentions"),
  // §7 grants (incl. one-turn): listing + creation + revocation.
  listGrants: () => request<{ grants: Array<Record<string, unknown>> }>("/grants"),
  createGrant: (body: { subjectKind: "mcp_server"; subjectId: string; scope: "chat" | "project" | "global" | "turn"; scopeId: string; note?: string }) =>
    request<{ grant: { id: string } }>("/grants", { method: "POST", body: JSON.stringify(body) }),
  revokeGrant: (id: string) => request<{ ok: boolean }>(`/grants/${encodeURIComponent(id)}`, { method: "DELETE" }),
  addMcpServer: (body: Record<string, unknown>) => request<{ server: Record<string, unknown> }>("/mcp/servers", { method: "POST", body: JSON.stringify(body) }),
  discoverMcp: (id: string) => request<{ discovery: Record<string, unknown> }>(`/mcp/servers/${encodeURIComponent(id)}/discover`, { method: "POST" }),
  listInstalledMcp: () => request<{ discovered: Array<{ source: string; configPath: string; name: string; transport: "stdio" | "http"; command?: string; argsCount: number; url?: string; envKeys: string[] }> }>("/mcp/discover-installed"),
  importInstalledMcp: (names: string[]) => request<{ results: Array<{ name: string; ok: boolean; serverId?: string; tools?: number; error?: string }> }>("/mcp/import-installed", { method: "POST", body: JSON.stringify({ names }) }),
  updateMcpServer: (id: string, patch: { approvedToolNames?: string[]; disabled?: boolean; mentionAlias?: string | null; bearerToken?: string }) =>
    request<{ server: Record<string, unknown> }>(`/mcp/servers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMcpServer: (id: string) => request<{ ok: boolean }>(`/mcp/servers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** Start PKCE OAuth: requires the server's OAuth endpoint config. Returns
   * the provider's authorization URL to open in a new tab. */
  startMcpOAuth: (id: string, body: { authorizationEndpoint: string; tokenEndpoint: string; clientId: string; redirectUri: string; scope?: string }) =>
    request<{ authorizationUrl: string; state: string; expiresAt: number }>(`/mcp/servers/${encodeURIComponent(id)}/oauth/start`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** Exchange the pasted authorization code (the redirect lands where the
   * operator pointed it; Noesis pastes the code back). */
  completeMcpOAuth: (id: string, body: { code: string; state: string; redirectUri: string }) =>
    request<{ ok: boolean }>(`/mcp/servers/${encodeURIComponent(id)}/oauth/callback`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  clearMcpOAuth: (id: string) =>
    request<{ ok: boolean }>(`/mcp/servers/${encodeURIComponent(id)}/oauth`, { method: "DELETE" }),

  getSettings: () => request<{ settings: Record<string, unknown> | null }>("/settings"),
  updateSettings: (patch: Record<string, unknown>) => request<{ ok: boolean }>("/settings", { method: "PUT", body: JSON.stringify(patch) }),

  getUsage: () => request<UsageResponse>("/usage"),

  listProjects: (includeArchived = false) =>
    request<{ projects: Array<Record<string, unknown>> }>(`/projects${includeArchived ? "?includeArchived=1" : ""}`),
  getProject: (id: string) =>
    request<{
      project: Record<string, unknown>;
      chats: Array<Record<string, unknown>>;
      sources: Array<Record<string, unknown>>;
      documents: Array<Record<string, unknown>>;
      memories: Array<Record<string, unknown>>;
    }>(`/projects/${encodeURIComponent(id)}`),
  createProject: (body: Record<string, unknown>) => request<{ project: Record<string, unknown> }>("/projects", { method: "POST", body: JSON.stringify(body) }),
  updateProject: (id: string, patch: Record<string, unknown>) =>
    request<{ project: Record<string, unknown> }>(`/projects/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteProject: (id: string, deleteChats = false) =>
    request<{ ok: boolean }>(`/projects/${encodeURIComponent(id)}${deleteChats ? "?deleteChats=1" : ""}`, { method: "DELETE" }),

  listMemories: (scope?: string, scopeId?: string) => {
    const qs = new URLSearchParams();
    if (scope) qs.set("scope", scope);
    if (scopeId) qs.set("scopeId", scopeId);
    const q = qs.toString();
    return request<{ memories: Array<Record<string, unknown>> }>(`/memories${q ? `?${q}` : ""}`);
  },
  createMemory: (body: { content: string; scope?: "global" | "chat" | "project"; scopeId?: string | null }) =>
    request<{ memory: Record<string, unknown> }>("/memories", { method: "POST", body: JSON.stringify(body) }),
  updateMemory: (id: string, content: string) =>
    request<{ ok: boolean }>(`/memories/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ content }) }),
  deleteMemory: (id: string) => request<{ ok: boolean }>(`/memories/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listAllPins: (scope?: "branch" | "chat" | "project") =>
    request<{ pins: Array<{ id: string; scope: string; scope_id: string; text: string; created_at: string }> }>(
      scope ? `/pins?scope=${encodeURIComponent(scope)}` : "/pins",
    ),
  listPins: (scope: "branch" | "chat" | "project", scopeId: string) =>
    request<{ pins: Array<{ id: string; scope: string; scope_id: string; text: string; created_at: string }> }>(
      `/pins?scope=${encodeURIComponent(scope)}&scopeId=${encodeURIComponent(scopeId)}`,
    ),
  createPin: (scope: "branch" | "chat" | "project", scopeId: string, text: string) =>
    request<{ pin: { id: string; scope: string; scopeId: string; text: string } }>("/pins", {
      method: "POST",
      body: JSON.stringify({ scope, scopeId, text }),
    }),
  deletePin: (id: string) => request<{ ok: boolean }>(`/pins/${encodeURIComponent(id)}`, { method: "DELETE" }),
  updatePin: (id: string, text: string) =>
    request<{ ok: boolean }>(`/pins/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ text }) }),

  listDocuments: (opts: { chatId?: string; projectId?: string } = {}) => {
    const qs = new URLSearchParams();
    if (opts.chatId) qs.set("chatId", opts.chatId);
    if (opts.projectId) qs.set("projectId", opts.projectId);
    const q = qs.toString();
    return request<{ documents: Array<Record<string, unknown>> }>(`/documents${q ? `?${q}` : ""}`);
  },
  createDocument: (body: Record<string, unknown>) =>
    request<{ document: Record<string, unknown>; sections?: Array<{ title: string; text: string }> }>("/documents", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getDocuments: (id: string) => request<{ document: Record<string, unknown>; revisions: Array<Record<string, unknown>> }>(`/documents/${encodeURIComponent(id)}`),
  reviseDocument: (id: string, body: Record<string, unknown>) =>
    request<{ document: { id: string; currentRevision: number } }>(`/documents/${encodeURIComponent(id)}/revisions`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  restoreDocument: (id: string, targetRevision: number, baseRevision: number, changeSummary?: string) =>
    request<{ document: { id: string; currentRevision: number } }>(`/documents/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      body: JSON.stringify({ targetRevision, baseRevision, changeSummary }),
    }),
  exportDocument: (id: string, format: string, revision?: number) =>
    request<Record<string, unknown>>(
      `/documents/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}${revision ? `&revision=${revision}` : ""}`,
    ),
  exportDocumentBlob: async (id: string, format: "markdown" | "json", revision?: number): Promise<{ blob: Blob; filename: string }> => {
    const url = `${BASE}/documents/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}${revision ? `&revision=${revision}` : ""}`;
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) throw new ApiError(`Export failed (HTTP ${res.status})`, res.status);
    const disp = res.headers.get("content-disposition") ?? "";
    const match = /filename="([^"]+)"/.exec(disp);
    const filename = match?.[1] ?? `${id}-r${revision ?? 1}.${format === "markdown" ? "md" : "json"}`;
    const blob = await res.blob();
    return { blob, filename };
  },

  getContext: (chatId: string, branchId?: string) =>
    request<{ breakdown: Record<string, unknown> }>(`/chats/${encodeURIComponent(chatId)}/context${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ""}`),
  previewContext: (chatId: string, body: Record<string, unknown>) =>
    request<{ preview: Record<string, unknown> }>(`/chats/${encodeURIComponent(chatId)}/context/preview`, { method: "POST", body: JSON.stringify(body) }),
  resolveLiability: (attemptId: string, body: { resolution: "reconciled" | "written_off"; note?: string }) =>
    request<{ ok: boolean }>(`/usage/liabilities/${encodeURIComponent(attemptId)}/resolve`, { method: "POST", body: JSON.stringify(body) }),
  listAutomations: () => request<{ schedules: Array<Record<string, unknown>> }>("/automations"),
  createAutomation: (body: Record<string, unknown>) =>
    request<{ schedule: Record<string, unknown> }>("/automations", { method: "POST", body: JSON.stringify(body) }),
  updateAutomation: (id: string, patch: Record<string, unknown>) =>
    request<{ schedule: Record<string, unknown> }>(`/automations/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteAutomation: (id: string) =>
    request<{ ok: boolean }>(`/automations/${encodeURIComponent(id)}`, { method: "DELETE" }),
  automationHistory: (id: string) =>
    request<{ runs: Array<Record<string, unknown>> }>(`/automations/${encodeURIComponent(id)}/history`),
  listDecisions: (branchId?: string) =>
    request<{ decisions: Array<Record<string, unknown>> }>(`/decisions${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ""}`),
  createDecision: (body: Record<string, unknown>) =>
    request<{ decision: Record<string, unknown> }>("/decisions", { method: "POST", body: JSON.stringify(body) }),
  reverseDecision: (id: string, body: { reason: string; authorizingTurnId: string }) =>
    request<{ decision: Record<string, unknown> }>(`/decisions/${encodeURIComponent(id)}/reverse`, { method: "POST", body: JSON.stringify(body) }),
  listSessions: () => request<{ sessions: Array<Record<string, unknown>> }>("/sessions"),
  listTokens: () => request<{ tokens: Array<Record<string, unknown>> }>("/tokens"),
  createToken: (body: { name: string; expiresAt?: string | null }) =>
    request<{ token: Record<string, unknown>; secret: string }>("/tokens", { method: "POST", body: JSON.stringify(body) }),
  revokeToken: (id: string) => request<{ ok: boolean }>(`/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),
  revokeSession: (id: string) =>
    request<{ ok: boolean }>(`/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getAutomation: (id: string) =>
    request<{ schedule: Record<string, unknown> }>(`/automations/${encodeURIComponent(id)}`),
  runAutomationNow: (id: string) =>
    request<{ ok: boolean; scheduledFor: string }>(`/automations/${encodeURIComponent(id)}/run`, { method: "POST" }),
  compactPreview: (chatId: string, body?: { contextTokens?: number; branchId?: string }) =>
    request<{ compactionNeeded: boolean; candidateMessageIds: string[]; estimatedTokens: number }>(`/chats/${encodeURIComponent(chatId)}/compact`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),
  compactApply: (chatId: string, body: { summaryText: string; coversThroughMessageId: string; branchId?: string }) =>
    request<{ ok: boolean }>(`/chats/${encodeURIComponent(chatId)}/compact/apply`, { method: "POST", body: JSON.stringify(body) }),

  listPromptPresets: () => request<{ presets: Array<{ id: string; name: string; content: string }> }>("/prompt-presets"),
  createPromptPreset: (name: string, content: string) =>
    request<{ preset: { id: string; name: string; content: string } }>("/prompt-presets", { method: "POST", body: JSON.stringify({ name, content }) }),
  deletePromptPreset: (id: string) => request<{ ok: boolean }>(`/prompt-presets/${encodeURIComponent(id)}`, { method: "DELETE" }),
  updatePromptPreset: (id: string, name: string, content: string) =>
    request<{ ok: boolean }>(`/prompt-presets/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name, content }) }),
};

/** Open an EventSource for a run, reconnecting with Last-Event-ID.
 * The server emits named frames (`event: <type>`) whose data is one validated
 * event object `{ seq, type, at, payload }`. Listeners are derived directly
 * from the public contract (`RUN_EVENT_TYPES`) so client and server never drift. */
export const RUN_EVENT_NAMES = RUN_EVENT_TYPES;

export function openRunStream(runId: string, onEvent: (event: RunEvent) => void, onError?: () => void): () => void {
  let lastSeq = 0;
  let closed = false;
  let source: EventSource | null = null;
  let attempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const handleData = (data: string): void => {
    // Any successfully parsed frame proves the connection is healthy —
    // reset the reconnect backoff ladder (see onerror).
    attempts = 0;
    try {
      const frame = JSON.parse(data) as { seq?: number; type?: string; payload?: unknown };
      const seq = typeof frame.seq === "number" ? frame.seq : NaN;
      // Server frames nest the event body under `payload`; the frame carries
      // seq and type. Merge so the callback sees one validated event with
      // runId/seq/type/at and its typed payload fields at top level.
      const body = (frame.payload ?? {}) as Record<string, unknown>;
      const resolved = { ...body, type: frame.type, seq: Number.isNaN(seq) ? (body["seq"] as number | undefined) : seq } as unknown as RunEvent & { seq: number };
      if (typeof resolved.seq === "number" && !Number.isNaN(resolved.seq)) {
        if (resolved.seq <= lastSeq) return; // deduplicate replayed events
        lastSeq = resolved.seq;
      }
      onEvent(resolved as RunEvent);
    } catch {
      // ignore malformed frames
    }
  };

  const connect = () => {
    if (closed) return;
    const url = `${BASE}/runs/${encodeURIComponent(runId)}/events${lastSeq > 0 ? `?lastEventId=${lastSeq}` : ""}`;
    source = new EventSource(url);
    for (const name of RUN_EVENT_NAMES) {
      source.addEventListener(name, (e) => handleData((e as MessageEvent).data));
    }
    // Also accept default-message frames (no event name) for compatibility.
    source.onmessage = (e) => handleData(e.data);
    source.onerror = () => {
      source?.close();
      source = null;
      if (closed) return;
      attempts += 1;
      // Only the FINAL failure is terminal: firing onError on every retry
      // made the UI surface transient dropouts as fatal stream errors.
      if (attempts > 5) {
        onError?.();
        closed = true;
        return;
      }
      // A successfully opened connection (any frame received) resets the
      // backoff ladder — otherwise one dropout an hour ago still capped
      // this connection's retries.
      reconnectTimer = setTimeout(connect, Math.min(1500 * attempts, 5000));
    };
  };

  connect();
  return () => {
    closed = true;
    source?.close();
    source = null;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  };
}
