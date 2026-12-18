import type { Chat, Message, RunEvent, RunView, EffortSelection } from "@noesis/contracts";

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
export interface TurnResponse { messageId: string; runId: string; resolution: EffortSelection; }
export interface RunResponse { run: RunView; }
export interface SearchResponse { results: Array<Record<string, unknown>>; }

export const api = {
  health: () => request<HealthResponse>("/health"),
  bootstrap: (setupSecret: string, password: string) =>
    request<{ ok: boolean }>("/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret, password }) }),
  login: (password: string) => request<{ ok: boolean }>("/login", { method: "POST", body: JSON.stringify({ password }) }),
  logout: () => request<{ ok: boolean }>("/logout", { method: "POST" }),

  listChats: () => request<ChatListResponse>("/chats"),
  saveDraft: (branchId: string, text: string) =>
    request<{ ok: boolean }>("/drafts", { method: "PUT", body: JSON.stringify({ branchId, text }) }),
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
  listProviderPresets: () => request<{ presets: Array<{ id: string; label: string; kind: string; baseUrl: string; requiresKey: boolean; local: boolean; hint: string }> }>("/provider-presets"),
  testConnection: (body: Record<string, unknown>) => request<{ ok: boolean; models?: string[]; error?: string; inferenceTested?: boolean }>("/connections/test", { method: "POST", body: JSON.stringify(body) }),
  saveConnectionModels: (id: string, body: Record<string, unknown>) =>
    request<{ ok: boolean; defaultModelId: string | null }>(`/connections/${encodeURIComponent(id)}/models`, { method: "POST", body: JSON.stringify(body) }),
  listModels: () => request<{ models: Array<Record<string, unknown>> }>("/models"),

  listSources: () => request<{ sources: Array<Record<string, unknown>> }>("/sources"),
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

  getContext: (chatId: string) => request<{ breakdown: Record<string, unknown> }>(`/chats/${encodeURIComponent(chatId)}/context`),
};

/** Open an EventSource for a run, reconnecting with Last-Event-ID. */
export function openRunStream(runId: string, onEvent: (event: RunEvent) => void, onError?: () => void): () => void {
  let lastSeq = 0;
  let closed = false;
  let source: EventSource | null = null;

  const connect = () => {
    if (closed) return;
    const url = `${BASE}/runs/${encodeURIComponent(runId)}/events`;
    source = new EventSource(url);
    source.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data) as RunEvent;
        if (typeof event.seq === "number") lastSeq = Math.max(lastSeq, event.seq);
        onEvent(event);
      } catch {
        // ignore malformed events
      }
    };
    source.onerror = () => {
      source?.close();
      if (!closed) {
        onError?.();
        setTimeout(connect, 1500);
      }
    };
  };

  connect();
  return () => {
    closed = true;
    source?.close();
  };
}
