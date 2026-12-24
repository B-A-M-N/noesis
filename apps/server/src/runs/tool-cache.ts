// Tool result cache (cost workstream §3; round-3 P0 §3): cache eligible
// READ-ONLY tool results with explicit freshness rules and deduplicate
// identical concurrent requests. Single responsibility: (serverId, toolName,
// canonical args, user) → cached result. Authorization is NEVER cached —
// every hit re-runs the caller's live approval check (step 4 of
// executeExternalToolCall) before the cached value is returned.
//
// Configuration identity (round-3 P0 §3): the cache keeps a per-server EPOCH
// bumped by invalidateServer() — which the server's registration hook calls
// on EVERY identity change (endpoint, credential, approval, disablement,
// unregister/re-add). Stored entries are dropped wholesale and in-flight
// promises are detached: a completion captured before the change can never
// write stored state, so no old-identity bytes are ever served after a
// replacement.

export interface ToolResultCacheEntry {
  content: string;
  structuredContent: unknown | null;
  isError: boolean;
  cachedAtMs: number;
}

export interface ToolResultCacheOptions {
  /** TTL in ms; entries older than this are stale. Default 5 minutes. */
  ttlMs?: number;
  /** Maximum entries; oldest evicted first. Default 256. */
  maxEntries?: number;
  nowMs?: number;
}

/** Annotation shape we consult (advisory read-only hint from discovery). */
export function isReadOnlyHint(annotations: Record<string, unknown> | undefined | null): boolean {
  if (!annotations) return false;
  return annotations["readOnlyHint"] === true;
}

/** Canonical JSON of already-validated args — key component. Object keys
 * are sorted recursively (stable across key insertion order); arrays keep
 * their order (element order is semantic for tool arguments). */
export function canonicalArgsKey(args: unknown): string {
  return JSON.stringify(sortKeysDeep(args), (_k, v: unknown) => (v === undefined ? null : v), 0);
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** Dedupe result: the entry plus whether it came from the store or a
 * shared/current execution (cache-flag provenance for tool events). */
export type DedupeResult = ToolResultCacheEntry & { fromCache: boolean };

interface PendingRead {
  controller: AbortController;
  result: Promise<DedupeResult>;
  subscribers: number;
  settled: boolean;
}

function cancelledRead(): DedupeResult {
  return { content: "Read cancelled", isError: true, structuredContent: null, cachedAtMs: 0, fromCache: false };
}

export class ToolResultCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, ToolResultCacheEntry>();
  /** In-flight dedup: identical key + epoch shares one promise. */
  private readonly inflight = new Map<string, PendingRead>();
  /** Per-server configuration epoch; bumped by invalidateServer. */
  private readonly epochs = new Map<string, number>();
  private revision = 0;

  generation(serverId: string): string {
    return String(this.revision) + ":" + String(this.epochs.get(serverId) ?? 0);
  }

  constructor(options: ToolResultCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.maxEntries = options.maxEntries ?? 256;
  }

  private key(userId: string, serverId: string, toolName: string, argsKey: string): string {
    // Scope by user: results are never reused across unauthorized scopes.
    return `${userId}\u0000${serverId}\u0000${toolName}\u0000${argsKey}`;
  }

  get(userId: string, serverId: string, toolName: string, argsKey: string, nowMs?: number): ToolResultCacheEntry | null {
    const k = this.key(userId, serverId, toolName, argsKey);
    const entry = this.entries.get(k);
    if (!entry) return null;
    const now = nowMs ?? Date.now();
    if (now - entry.cachedAtMs > this.ttlMs) {
      this.entries.delete(k);
      return null;
    }
    return entry;
  }

  set(userId: string, serverId: string, toolName: string, argsKey: string, value: Omit<ToolResultCacheEntry, "cachedAtMs">, nowMs?: number): void {
    if (value.isError) return; // never cache failures — not even via direct set
    const now = nowMs ?? Date.now();
    const k = this.key(userId, serverId, toolName, argsKey);
    // Refresh-insert keeps recency order for eviction.
    this.entries.delete(k);
    this.entries.set(k, { ...value, cachedAtMs: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * Deduplicate an identical in-flight execution. `run` is only invoked when
   * no cache hit and no identical promise exists. The authorization check
   * must happen inside `run` (never here).
   *
   * The epoch is captured at call time. A completion under a stale epoch is
   * returned to its own (already per-waiter-validated) awaiters but NEVER
   * written into the store, and the finally handler deletes only its own
   * inflight slot — a replacement execution under the new epoch is untouched.
   */
  dedupe(
    userId: string,
    serverId: string,
    toolName: string,
    argsKey: string,
    run: (signal: AbortSignal) => Promise<Omit<ToolResultCacheEntry, "cachedAtMs">>,
    nowMs?: number,
    signal?: AbortSignal,
  ): Promise<DedupeResult> {
    if (signal?.aborted) return Promise.resolve(cancelledRead());
    const hit = this.get(userId, serverId, toolName, argsKey, nowMs);
    if (hit) return Promise.resolve({ ...hit, fromCache: true });
    const k = this.key(userId, serverId, toolName, argsKey);
    const existing = this.inflight.get(k);
    if (existing) return this.subscribe(k, existing, signal);
    const epoch = this.generation(serverId);
    const controller = new AbortController();
    const pending: PendingRead = {
      controller, subscribers: 0, settled: false,
      result: run(controller.signal)
        .then((v) => {
          if (!controller.signal.aborted && this.generation(serverId) === epoch) {
            this.set(userId, serverId, toolName, argsKey, v, nowMs);
          }
          return { ...v, cachedAtMs: nowMs ?? Date.now(), fromCache: false };
        })
        .finally(() => {
          pending.settled = true;
          if (this.inflight.get(k) === pending) this.inflight.delete(k);
        }),
    };
    this.inflight.set(k, pending);
    return this.subscribe(k, pending, signal);
  }

  /** Each waiter owns its lifetime. Only the last departure cancels the transport. */
  private subscribe(key: string, pending: PendingRead, signal?: AbortSignal): Promise<DedupeResult> {
    pending.subscribers++;
    return new Promise((resolve, reject) => {
      let done = false;
      const detach = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", abort);
        pending.subscribers--;
        if (!pending.settled && pending.subscribers === 0) {
          if (this.inflight.get(key) === pending) this.inflight.delete(key);
          pending.controller.abort();
        }
        return true;
      };
      const abort = () => {
        if (detach()) resolve(cancelledRead());
      };
      pending.result.then(
        (value) => { if (detach()) resolve(value); },
        (error: unknown) => { if (detach()) reject(error); },
      );
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** Config-change invalidation: a server's results are dropped wholesale
   * when its configuration or tool approval set changes, and its epoch
   * advances so in-flight completions from the previous identity can no
   * longer refill the cache. */
  invalidateServer(serverId: string): void {
    this.epochs.set(serverId, (this.epochs.get(serverId) ?? 0) + 1);
    for (const k of this.entries.keys()) {
      if (k.split("\u0000")[1] === serverId) this.entries.delete(k);
    }
    for (const k of this.inflight.keys()) {
      if (k.split("\u0000")[1] === serverId) this.inflight.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.revision++;
    this.epochs.clear();
  }
}
