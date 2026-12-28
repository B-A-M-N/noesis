/**
 * §4 cached sanitized mention catalog (composer + settings share it).
 * Cache-only: consumers never contact servers through this module.
 */
import { api } from "../api.js";

export interface McpMentionOption {
  serverId: string;
  name: string;
  alias: string;
  toolCount: number;
  approvedCount: number;
  approvedToolNames: string[];
  connected: boolean;
  disabled: boolean;
  /** P1-01: optional per-tool narrowing attached when a chip's selection
   * was explicitly reviewed/narrowed (undefined = whole approved set). */
  selectedToolNames?: string[];
}

const mentionCache: { at: number; items: McpMentionOption[] } = { at: 0, items: [] };
const MENTION_TTL_MS = 30_000;

export async function fetchMentions(): Promise<McpMentionOption[]> {
  const now = Date.now();
  if (mentionCache.items.length > 0 && now - mentionCache.at < MENTION_TTL_MS) return mentionCache.items;
  const res = await api.listMcpMentions();
  mentionCache.items = res.mentions;
  mentionCache.at = now;
  return mentionCache.items;
}

// Settings mutations call invalidateMentionCache(); a mounted composer's
// MentionCatalogStore must hear about it too, otherwise the picker keeps a
// stale approved-set until the next open (release review P1-4: the store's
// invalidateCatalog had no callers at all). One listener list is enough —
// there is one composer per workspace.
type InvalidationListener = () => void;
const listeners = new Set<InvalidationListener>();

/** Subscribe to catalog invalidations. Returns an unsubscribe function. */
export function subscribeMentionCatalogInvalidation(listener: InvalidationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function invalidateMentionCache(): void {
  mentionCache.items = [];
  mentionCache.at = 0;
  // Snapshot the listener set: a listener may unsubscribe during dispatch.
  const snapshot = Array.from(listeners);
  for (const listener of snapshot) {
    try {
      listener();
    } catch {
      // A broken listener must never break a settings mutation.
    }
  }
}
