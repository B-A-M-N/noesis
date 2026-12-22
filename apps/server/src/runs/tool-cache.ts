// Tool result cache (cost workstream §3): cache eligible READ-ONLY tool
// results with explicit freshness rules and deduplicate identical concurrent
// requests. Single responsibility: (serverId, toolName, canonical args, user)
// → cached result. Authorization is NEVER cached — every hit re-runs the
// caller's live approval check (executeExternalToolCall step 4) before the
// cached value is returned.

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

/** Canonical JSON of already-validated args — key component. */
export function canonicalArgsKey(args: unknown): string {
  return JSON.stringify(args, (_k, v: unknown) => (v === undefined ? null : v), 0);
}

export class ToolResultCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, ToolResultCacheEntry>();
  /** In-flight dedup: identical key shares one promise. */
  private readonly inflight = new Map<string, Promise<ToolResultCacheEntry>>();

  constructor(options: ToolResultCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.maxEntries = options.maxEntries ?? 256;
  }

  private key(userId: string, serverId: string, toolName: string, argsKey: string): string {
    // Scope by user: results are never reused across unauthorized scopes.
    return `${userId}\u0000${serverId}\u0000${toolName}\u0000${argsKey}`;
  }

  get(userId: string, serverId: string, toolName: string, argsKey: string, nowMs?: number): ToolResultCacheEntry | null {
    const entry = this.entries.get(this.key(userId, serverId, toolName, argsKey));
    if (!entry) return null;
    const now = nowMs ?? Date.now();
    if (now - entry.cachedAtMs > this.ttlMs) {
      this.entries.delete(this.key(userId, serverId, toolName, argsKey));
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

  /** Deduplicate an identical in-flight execution. `run` is only invoked
   * when no cache hit and no identical promise exists. The authorization
   * check must happen inside `run` (never here). */
  dedupe(
    userId: string,
    serverId: string,
    toolName: string,
    argsKey: string,
    run: () => Promise<Omit<ToolResultCacheEntry, "cachedAtMs">>,
    nowMs?: number,
  ): Promise<ToolResultCacheEntry> {
    const hit = this.get(userId, serverId, toolName, argsKey, nowMs);
    if (hit) return Promise.resolve(hit);
    const k = this.key(userId, serverId, toolName, argsKey);
    const existing = this.inflight.get(k);
    if (existing) return existing;
    const p = run()
      .then((v) => {
        this.set(userId, serverId, toolName, argsKey, v, nowMs);
        return { ...v, cachedAtMs: nowMs ?? Date.now() };
      })
      .finally(() => {
        this.inflight.delete(k);
      });
    this.inflight.set(k, p);
    return p;
  }

  /** Config-change invalidation: a server's results are dropped wholesale
   * when its configuration or tool approval set changes. */
  invalidateServer(serverId: string): void {
    for (const k of [...this.entries.keys()]) {
      if (k.split("\u0000")[1] === serverId) this.entries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }
}
