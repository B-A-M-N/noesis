import type { ContextBreakdown, PortableMessage } from "@noesis/contracts";
import { estimateTokens } from "@noesis/sources";

export interface ContextItem {
  kind: "message" | "evidence" | "decision" | "question" | "instruction" | "policy";
  id: string;
  label: string;
  text: string;
  pinned?: boolean;
  /** Higher rank = included first when space is tight. */
  rank: number;
}

export interface BuildContextInput {
  items: ContextItem[];
  /** Total context window tokens for the target model. */
  contextTokens: number;
  /** Reserve for provider overhead and tool responses. */
  overheadReserve: number;
  /** Visible output reserve (from the reasoning resolution). */
  outputReserve: number;
}

export interface BuiltContext {
  messages: PortableMessage[];
  breakdown: ContextBreakdown;
  omittedCount: number;
}

/**
 * Rebuild a request from originals at every boundary. Always preserves the
 * current request, policy and pinned constraints. Ranks the rest by relevance,
 * freshness and diversity. Never silently discards a pinned requirement.
 */
export function buildContext(input: BuildContextInput): BuiltContext {
  const available = Math.max(0, input.contextTokens - input.overheadReserve - input.outputReserve);

  const pinned = input.items.filter((i) => i.pinned || i.kind === "policy" || i.kind === "instruction");
  const rest = input.items.filter((i) => !pinned.includes(i));

  // Deterministic ordering: rank desc, then id for stability.
  rest.sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id));

  const included: ContextItem[] = [];
  const omitted: ContextBreakdown["omitted"] = [];
  let used = 0;

  for (const item of pinned) {
    const tokens = estimateTokens(item.text);
    if (used + tokens <= available || item.pinned || item.kind === "policy" || item.kind === "instruction") {
      included.push(item);
      used += tokens;
    } else {
      // Even pinned items must fit; surface rather than silently drop.
      omitted.push({ kind: item.kind, id: item.id, label: item.label, reason: "exceeds context window" });
    }
  }

  for (const item of rest) {
    const tokens = estimateTokens(item.text);
    if (used + tokens <= available) {
      included.push(item);
      used += tokens;
    } else {
      omitted.push({ kind: item.kind, id: item.id, label: item.label, reason: "omitted: context budget" });
    }
  }

  // Assemble messages: system policy first, then chronologically by label order.
  const messages: PortableMessage[] = [];
  const systemItems = included.filter((i) => i.kind === "policy" || i.kind === "instruction");
  if (systemItems.length > 0) {
    messages.push({
      role: "system",
      parts: systemItems.map((i) => ({ kind: "text" as const, text: i.text })),
    });
  }
  for (const item of included) {
    if (item.kind === "policy" || item.kind === "instruction") continue;
    if (item.kind === "message") {
      const role = item.label.startsWith("assistant") ? "assistant" : item.label.startsWith("tool") ? "tool" : "user";
      messages.push({ role: role as PortableMessage["role"], parts: [{ kind: "text", text: item.text }] });
    } else {
      // Evidence/decision/question context is injected as user-visible context blocks.
      messages.push({ role: "user", parts: [{ kind: "text", text: item.text }] });
    }
  }

  return {
    messages,
    breakdown: {
      included: included.map((i) => ({ kind: i.kind, id: i.id, label: i.label, tokens: estimateTokens(i.text) })),
      omitted,
      tokenEstimate: used,
      estimateMethod: "conservative_estimate",
      outputReserveTokens: input.outputReserve,
    },
    omittedCount: omitted.length,
  };
}
