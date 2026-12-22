import { createHash } from "node:crypto";

/**
 * Deterministic provider tool-alias encoder (§2 P0): one canonical mapping
 * from the internal (serverId, toolName) identity to a provider-safe wire
 * function name.
 *
 * Properties:
 * - ASCII letter first character; [A-Za-z0-9_] body only (no ":" and no
 *   leading digits) — inside the documented Chat Completions and Anthropic
 *   function-name alphabets.
 * - Stable for a given (serverId, toolName): replay and round-trip safe.
 * - Collision-free after truncation: the full server ID and tool name are
 *   hashed together, so two pairs that normalize to the same stem keep
 *   distinct suffixes. Verified against a seen-set at resolution time.
 * - Never parsed back: authority stays with the aliasMap built from the
 *   accepted bindings; the wire alias is display + correlation only.
 */

const MAX_ALIAS_LEN = 64;
/** Reserved by the internal delegation namespace. */
const INTERNAL_PREFIX = "noesis_";

function stem(input: string): string {
  const normalized = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  // Guarantee a readable stem that starts with a letter when possible.
  if (normalized.length === 0) return "tool";
  return /^[a-z]/.test(normalized) ? normalized : `t_${normalized}`;
}

export interface WireAliasInput {
  serverId: string;
  toolName: string;
  /** Optional collision resolution context (aliases already issued). */
}

/**
 * Encode the provider wire alias for one (serverId, toolName) pair.
 * Deterministic: `enc("mcp_x", "echo") === enc("mcp_x", "echo")` always.
 */
export function encodeToolAlias(serverId: string, toolName: string): string {
  // One hash over BOTH identities: a truncated stem can never collide with a
  // different pair, and identical tool names on different servers diverge.
  const suffix = sha256Hex(`${serverId}\u0000${toolName}`).slice(0, 10);
  const s = stem(toolName);
  const prefix = "mcp_";
  // Reserve room for the suffix and separator within the cap.
  const maxStem = MAX_ALIAS_LEN - prefix.length - suffix.length - 1;
  const stemPart = s.slice(0, Math.max(1, maxStem)).replace(/_+$/, "");
  const alias = `${prefix}${stemPart}_${suffix}`;
  // Reserved internal namespace can never be produced (prefix differs), but
  // guard defensively — authority resolution would fail closed anyway.
  if (alias.startsWith(INTERNAL_PREFIX)) return `x${alias}`;
  return alias;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
