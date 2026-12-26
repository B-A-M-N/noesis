import type { ContextBreakdown, PortableMessage } from "@noesis/contracts";
import { estimateTokens } from "@noesis/sources/util";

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

  // `pinned` is constructed from exactly this predicate, so the inclusion
  // condition is always true here — the old else branch was dead code.
  for (const item of pinned) {
    included.push(item);
    used += estimateTokens(item.text);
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

/** Inputs to the authoritative request assembly, resolved by the caller. */
export interface RequestAssemblyInput {
  /** Chronological eligible history: role + content, ancestor order, no placeholders. */
  history: Array<{ role: "user" | "assistant"; content: string; messageId: string }>;
  /** Message IDs the user explicitly excluded from future context. */
  excludedMessageIds?: string[];
  /** Pinned material: always included ahead of history (never silently dropped). */
  pinnedItems?: Array<{ id: string; text: string }>;
  /** The current user request (always included and last). */
  currentRequest: string;
  /** System frame parts: personal instructions, approved memories, policy. */
  systemParts: string[];
  /** Granted source material blocks (already authorized at acceptance). */
  sourceBlocks: string[];
  /** Attached-file material blocks. */
  attachmentBlocks: string[];
  /** Model context window; null when unknown. */
  contextTokens: number | null;
  /** Output reserve (from the reasoning resolution). */
  outputReserve: number;
  /** Protocol/tool overhead reserve. */
  overheadReserve: number;
}

export interface AssembledRequest {
  messages: PortableMessage[];
  /** Compact report derived from the exact assembled input. */
  report: {
    systemParts: number;
    historyMessages: number;
    pinnedCount: number;
    sourceFiles: number;
    attachments: number;
    includedMessageIds: string[];
    omitted: Array<{ messageId: string; reason: string }>;
    tokenEstimate: number;
    estimateMethod: "conservative_estimate";
    contextTokens: number | null;
    outputReserve: number;
    unknownWindow: boolean;
  };
}

/**
 * The single request-assembly function used by BOTH dispatch and the context
 * inspector. The worker passes resolved history/sources; the preview route
 * resolves the same fields through the same helpers. Keeping one body is what
 * makes the inspector authoritative rather than an approximation.
 */
export function assembleRequest(input: RequestAssemblyInput): AssembledRequest {
  const messages: PortableMessage[] = [];
  const includedMessageIds: string[] = [];
  const omitted: AssembledRequest["report"]["omitted"] = [];
  let used = 0;

  if (input.systemParts.length > 0) {
    const text = input.systemParts.join("\n");
    messages.push({ role: "system", parts: [{ kind: "text", text }] });
    used += estimateTokens(text);
  }

  // Pinned requirements are mandatory context, emitted right after system.
  const pinned = input.pinnedItems ?? [];
  for (const p of pinned) {
    messages.push({ role: "user", parts: [{ kind: "text", text: `Pinned: ${p.text}` }] });
    // The wire prefix was emitted but not budgeted — undercount by 9 tokens
    // per pin compounds with the missing-`used` subtraction above.
    used += estimateTokens(`Pinned: ${p.text}`);
  }

  const sourceText = input.sourceBlocks.join("\n\n");
  const attachText = input.attachmentBlocks.join("\n\n");
  const fixedCost =
    (sourceText ? estimateTokens(`Attached source material:\n\n${sourceText}`) : 0) +
    (attachText ? estimateTokens(`Attached files:\n\n${attachText}`) : 0);

  // Essential-context refusal (audit modes): with a KNOWN window, if the
  // fixed essential content (system + pins + current request + sources +
  // attachments) plus the output reserve cannot fit, no outbound request may
  // happen with silently evicted required material. The caller surfaces
  // exactly what cannot fit so the user narrows the selection.
  if (input.contextTokens != null) {
    const essential =
      used +
      fixedCost +
      estimateTokens(input.currentRequest) +
      input.outputReserve +
      input.overheadReserve;
    if (essential > input.contextTokens) {
      throw new Error(
        `Essential context exceeds the model window: required ~${essential} tokens, available ${input.contextTokens}` +
          ` (system/pins ~${used}, sources+files ~${fixedCost}, output reserve ${input.outputReserve}, overhead ${input.overheadReserve}).` +
          ` Narrow the pinned instructions or attached material before sending.`,
      );
    }
  }

  // History is mandatory unless the window is known and cannot fit it: drop
  // whole oldest messages first, never silently truncate pinned material
  // (the current request is never droppable). Excluded IDs leave history
  // entirely: an explicit user choice, reported in the omission list.
  const excluded = new Set(input.excludedMessageIds ?? []);
  const history = input.history.filter((m) => {
    if (excluded.has(m.messageId)) {
      omitted.push({ messageId: m.messageId, reason: "excluded by user" });
      return false;
    }
    return true;
  });
  if (input.contextTokens != null) {
    const available = input.contextTokens - input.overheadReserve - input.outputReserve;
    // `used` (system parts + pins) was NOT subtracted here: with 3,000
    // tokens of instructions on an 8k window the loop still packed 6.4k of
    // history, guaranteeing a provider context_overflow 400 while the
    // Context panel reported zero omissions.
    let budget = Math.max(0, available - used - fixedCost - estimateTokens(input.currentRequest));
    // Walk newest-first, keep what fits; omit oldest overflow explicitly.
    // Omissions are collected newest-first then reversed so the report —
    // and every consumer (compaction candidates) — sees OLDEST first,
    // matching the excluded-by-user entries pushed in history order.
    // Once one message fails to fit, EVERYTHING older is omitted too:
    // without the break, an older smaller message could sneak in before an
    // omitted newer one, producing non-contiguous history (a wire format
    // that confuses models and breaks branch ancestry assumptions).
    const kept: typeof history = [];
    const budgetOmitted: typeof omitted = [];
    let overflow = false;
    for (let i = history.length - 1; i >= 0; i--) {
      if (overflow) {
        budgetOmitted.push({ messageId: history[i]!.messageId, reason: "omitted: context budget" });
        continue;
      }
      const cost = estimateTokens(history[i]!.content);
      if (cost <= budget) {
        kept.unshift(history[i]!);
        budget -= cost;
      } else {
        overflow = true;
        budgetOmitted.push({ messageId: history[i]!.messageId, reason: "omitted: context budget" });
      }
    }
    omitted.push(...budgetOmitted.reverse());
    for (const m of kept) {
      messages.push({ role: m.role, parts: [{ kind: "text", text: m.content }], messageId: m.messageId });
      includedMessageIds.push(m.messageId);
      used += estimateTokens(m.content);
    }
  } else {
    // Unknown window: include everything; the report labels the estimate.
    for (const m of history) {
      messages.push({ role: m.role, parts: [{ kind: "text", text: m.content }], messageId: m.messageId });
      includedMessageIds.push(m.messageId);
      used += estimateTokens(m.content);
    }
  }

  if (sourceText) {
    messages.push({ role: "user", parts: [{ kind: "text", text: `Attached source material:\n\n${sourceText}` }] });
    used += estimateTokens(`Attached source material:\n\n${sourceText}`);
  }
  if (attachText) {
    messages.push({ role: "user", parts: [{ kind: "text", text: `Attached files:\n\n${attachText}` }] });
    used += estimateTokens(`Attached files:\n\n${attachText}`);
  }

  // The current request is always included and last.
  messages.push({ role: "user", parts: [{ kind: "text", text: input.currentRequest }] });
  used += estimateTokens(input.currentRequest);

  return {
    messages,
    report: {
      systemParts: input.systemParts.length,
      historyMessages: includedMessageIds.length,
      pinnedCount: pinned.length,
      sourceFiles: input.sourceBlocks.length,
      attachments: input.attachmentBlocks.length,
      includedMessageIds,
      omitted,
      tokenEstimate: used,
      estimateMethod: "conservative_estimate",
      contextTokens: input.contextTokens,
      outputReserve: input.outputReserve,
      unknownWindow: input.contextTokens == null,
    },
  };
}
