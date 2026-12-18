import { RUN_EVENT_TYPES, type Chat, type Message, type RunEvent, type RunView, type EffortSelection } from "@noesis/contracts";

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
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      // ignore parse errors
    }
    throw new ApiError(message, res.status);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}

export interface HealthResponse {
  status: string;
  bootstrapped: boolean;
  version: string;
}

export interface ChatListResponse { chats: Chat[]; }
export interface ChatDetailResponse {
  chat: Chat;
  branches: Array<{ id: string; parent_id: string | null; head_message_id: string | null }>;
  messages: Message[];
  activeBranchId?: string;
  headMessageId?: string | null;
}
export interface ConnectionListResponse { connections: Array<Record<string, unknown>>; }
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
  bootstrap: (setupSecret: string, password: string) =>
    request<{ ok: boolean }>("/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret, password }) }),
  login: (password: string) => request<{ ok: boolean }>("/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => request<{ ok: boolean }>("/logout", { method: "POST" }),

  listChats: () => request<ChatListResponse>("/chats"),
  saveDraft: (branchId: string, text: string, attachmentIds?: string[]) =>
    request<{ ok: boolean }>("/drafts", { method: "PUT", body: JSON.stringify({ branchId, text, attachmentIds }) }),
  listDrafts: () => request<{ drafts: Array<{ branch_id: string; text: string }> }>("/drafts"),
  getChat: (idOrPath: string) => request<ChatDetailResponse>(`/chats/${idOrPath.includes("?") ? idOrPath : encodeURIComponent(idOrPath)}`),
  createChat: (title?: string, temporary?: boolean) =>
    request<{ chat: Chat }>("/chats", { method: "POST", body: JSON.stringify({ title, temporary: temporary ?? false }) }),
  updateChat: (id: string, patch: Record<string, unknown>) =>
    request<{ chat: Chat }>(`/chats/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteChat: (id: string) => request<{ ok: boolean }>(`/chats/${encodeURIComponent(id)}`, { method: "DELETE" }),

  search: (q: string) => request<SearchResponse>(`/search?q=${encodeURIComponent(q)}`),

  submitTurn: (chatId: string, body: Record<string, unknown>) =>
    request<TurnResponse>(`/chats/${encodeURIComponent(chatId)}/turns`, { method: "POST", body: JSON.stringify(body) }),

  branchFrom: (chatId: string, fromMessageId: string, idempotencyKey: string, mode: "branch" | "fork" = "branch", title?: string) =>
    request<{ chatId: string; branchId: string; headMessageId: string | null; forked: boolean }>(`/chats/${encodeURIComponent(chatId)}/branches`, {
      method: "POST",
      body: JSON.stringify({ fromMessageId, idempotencyKey, mode, title }),
    }),

  regenerate: (chatId: string, userMessageId: string, idempotencyKey: string) =>
    request<{ runId: string; messageId: string; branchId: string; userMessageId: string }>(`/chats/${encodeURIComponent(chatId)}/regenerate`, {
      method: "POST",
      body: JSON.stringify({ userMessageId, idempotencyKey }),
    }),

  continueMessage: (chatId: string, assistantMessageId: string, idempotencyKey: string) =>
    request<{ runId: string; messageId: string; branchId: string; continues: string }>(`/chats/${encodeURIComponent(chatId)}/continue`, {
      method: "POST",
      body: JSON.stringify({ assistantMessageId, idempotencyKey }),
    }),

  /** Sibling branches sharing the same parent branch: for prev/next navigation. */
  siblingBranches: (chatId: string, _branchId: string) => request<ChatDetailResponse>(`/chats/${encodeURIComponent(chatId)}`),

  getRun: (runId: string) => request<RunResponse>(`/runs/${encodeURIComponent(runId)}`),
  runAction: (runId: string, body: Record<string, unknown>) =>
    request<RunResponse>(`/runs/${encodeURIComponent(runId)}/actions`, { method: "POST", body: JSON.stringify(body) }),

  listConnections: () => request<ConnectionListResponse>("/connections"),
  createConnection: (body: Record<string, unknown>) => request<{ connection: Record<string, unknown> }>("/connections", { method: "POST", body: JSON.stringify(body) }),
  updateConnection: (id: string, patch: Record<string, unknown>) =>
    request<{ connection: Record<string, unknown> }>(`/connections/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteConnection: (id: string) => request<{ ok: boolean }>(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listProviderPresets: () => request<{ presets: Array<{ id: string; label: string; kind: string; baseUrl: string; requiresKey: boolean; local: boolean; hint: string }> }>("/provider-presets"),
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
    return request<{ source: Record<string, unknown>; extractionStatus: string }>(`/sources/upload${qs}`, { method: "POST", body: form });
  },

  listMcpServers: () => request<{ servers: Array<Record<string, unknown>> }>("/mcp/servers"),
  addMcpServer: (body: Record<string, unknown>) => request<{ server: Record<string, unknown> }>("/mcp/servers", { method: "POST", body: JSON.stringify(body) }),
  discoverMcp: (id: string) => request<{ discovery: Record<string, unknown> }>(`/mcp/servers/${encodeURIComponent(id)}/discover`, { method: "POST" }),

  getSettings: () => request<{ settings: Record<string, unknown> | null }>("/settings"),
  updateSettings: (patch: Record<string, unknown>) => request<{ ok: boolean }>("/settings", { method: "PUT", body: JSON.stringify(patch) }),

  getUsage: () => request<{ usage: Record<string, unknown> }>("/usage"),

  listProjects: () => request<{ projects: Array<Record<string, unknown>> }>("/projects"),
  createProject: (body: Record<string, unknown>) => request<{ project: Record<string, unknown> }>("/projects", { method: "POST", body: JSON.stringify(body) }),

  getDocuments: (id: string) => request<{ document: Record<string, unknown>; revisions: Array<Record<string, unknown>> }>(`/documents/${encodeURIComponent(id)}`),
  exportDocument: (id: string, format: string) => request<Record<string, unknown>>(`/documents/${encodeURIComponent(id)}/export?format=${format}`),

  getContext: (chatId: string, branchId?: string) =>
    request<{ breakdown: Record<string, unknown> }>(`/chats/${encodeURIComponent(chatId)}/context${branchId ? `?branchId=${encodeURIComponent(branchId)}` : ""}`),
  previewContext: (chatId: string, body: Record<string, unknown>) =>
    request<{ preview: Record<string, unknown> }>(`/chats/${encodeURIComponent(chatId)}/context/preview`, { method: "POST", body: JSON.stringify(body) }),

  listPromptPresets: () => request<{ presets: Array<{ id: string; name: string; content: string }> }>("/prompt-presets"),
  createPromptPreset: (name: string, content: string) =>
    request<{ preset: { id: string; name: string; content: string } }>("/prompt-presets", { method: "POST", body: JSON.stringify({ name, content }) }),
  deletePromptPreset: (id: string) => request<{ ok: boolean }>(`/prompt-presets/${encodeURIComponent(id)}`, { method: "DELETE" }),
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

  const handleData = (data: string): void => {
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
      if (attempts > 5) {
        onError?.();
        closed = true;
        return;
      }
      onError?.();
      setTimeout(connect, Math.min(1500 * attempts, 5000));
    };
  };

  connect();
  return () => {
    closed = true;
    source?.close();
    source = null;
  };
}
