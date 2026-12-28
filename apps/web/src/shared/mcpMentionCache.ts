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

export function invalidateMentionCache(): void {
  mentionCache.items = [];
  mentionCache.at = 0;
}
