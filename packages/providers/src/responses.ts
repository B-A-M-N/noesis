import type {
  DispatchRequest,
  PortableMessage,
  ProviderError,
  StreamChunk,
  StreamHandle,
} from "@noesis/contracts";
import { BaseAdapter, SseParser, truncateForLog } from "./sse.js";

interface ResponsesInputItem {
  type: string;
  role?: string;
  content?: unknown;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: unknown;
  id?: string;
}

function toInputItems(messages: PortableMessage[]): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      items.push({ type: "message", role: "system", content: m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("\n") });
      continue;
    }
    // Consecutive text/image parts of ONE message form ONE wire message
    // with [input_text, input_image] content — splitting them into separate
    // items reordered alternation and broke providers that require content
    // parts of a message to share an item.
    const contentParts: Array<{ type: "input_text"; text: string } | { type: "input_image"; image_url: string }> = [];
    let sawText = 0;
    // Text/image parts accumulate; tool calls/results flush the pending
    // segment first so wire order mirrors the original part order — a
    // message that interleaves prose and tool calls must not have its
    // prose segments merged or moved after the function items.
    const flushContent = () => {
      if (contentParts.length === 0) return;
      const content = sawText === 1 && contentParts.length === 1 && contentParts[0]!.type === "input_text"
        ? contentParts[0]!.text // single text part keeps the plain-string shape
        : contentParts;
      items.push({ type: "message", role: m.role, content: Array.isArray(content) ? [...content] : content });
      contentParts.length = 0;
      sawText = 0;
    };
    for (const part of m.parts) {
      if (part.kind === "text") {
        sawText += 1;
        contentParts.push({ type: "input_text", text: part.text });
      } else if (part.kind === "image") {
        contentParts.push({ type: "input_image", image_url: `data:${part.mediaType};base64,${part.data}` });
      } else if (part.kind === "tool_call") {
        flushContent();
        items.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.arguments) });
      } else if (part.kind === "tool_result") {
        flushContent();
        items.push({ type: "function_call_output", call_id: part.callId, output: part.content });
      }
    }
    flushContent();
  }
  return items;
}

function buildBody(request: DispatchRequest, baseUrl: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    stream: true,
    input: toInputItems(request.messages),
    max_output_tokens: request.maxOutputTokens,
  };
  // Avoid adding optional fields to unverified Responses-compatible gateways.
  // openai.com joins longcat: the official Responses endpoint accepts the
  // cache hint, and omitting it there defeats prompt-cache routing for
  // repeated turns.
  const endpoint = baseUrl.replace(/\/+$/, "");
  const host = new URL(baseUrl).hostname;
  if (request.promptCacheKey && (endpoint === "https://api.longcat.chat/openai/v1" || /(^|\.)openai\.com$/.test(host))) {
    body["prompt_cache_key"] = request.promptCacheKey;
  }
  if (request.tools.length > 0) {
    body["tools"] = request.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));
  }
  const wire = request.effortSelection.wire;
  if (wire && typeof wire.value === "string") {
    // Reasoning effort travels as a top-level reasoning field on Responses,
    // and its value must be the enum string. A numeric_budget preset value
    // (an integer) is protocol-invalid here and is withheld — the effort
    // stays at the provider default rather than failing the whole request.
    const reasoning: Record<string, unknown> = { effort: wire.value };
    // Reasoning summaries ride only the official endpoint: verified
    // Responses-compatible gateways reject unknown fields inside reasoning.
    if (/(^|\.)openai\.com$/.test(host)) {
      reasoning["summary"] =
        request.effortSelection.effective === "high" || request.effortSelection.effective === "max"
          ? "detailed"
          : "auto";
    }
    body["reasoning"] = reasoning;
  }
  if (request.temperature != null) body["temperature"] = request.temperature;
  // Parity with the Chat Completions and Anthropic adapters: topP was the
  // only sampling control silently dropped.
  if (request.topP != null) body["top_p"] = request.topP;
  return body;
}

interface ResponseCompletedUsage {
  input_tokens?: number;
  output_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number };
  input_tokens_details?: { cached_tokens?: number };
}

function mapHttpError(status: number, bodyText: string): ProviderError {
  if (status === 401 || status === 403) {
    return { code: "auth_failed", message: "The provider rejected the credential. Check the connection's API key.", retryable: false, httpStatus: status };
  }
  if (status === 429) {
    return { code: "rate_limited", message: "The provider rate-limited this request. Wait and retry.", retryable: true, httpStatus: status };
  }
  if (status === 400 || status === 422) {
    const lower = bodyText.toLowerCase();
    if (lower.includes("context") && (lower.includes("length") || lower.includes("token"))) {
      return { code: "context_overflow", message: "The conversation exceeds this model's context window.", retryable: false, httpStatus: status };
    }
    if (lower.includes("effort") || lower.includes("reasoning")) {
      return { code: "unsupported_setting", message: "The provider rejected the reasoning setting for this model.", retryable: false, httpStatus: status };
    }
    return { code: "malformed_response", message: "The provider rejected the request as invalid.", retryable: false, httpStatus: status };
  }
  if (status >= 500) {
    return { code: "server_error", message: "The provider returned a server error. Retry may succeed.", retryable: true, httpStatus: status };
  }
  return { code: "unknown", message: `Provider returned HTTP ${status}.`, retryable: status >= 500, httpStatus: status };
}

export class ResponsesAdapter extends BaseAdapter {
  readonly id = "responses";

  async stream(request: DispatchRequest, signal: AbortSignal): Promise<StreamHandle> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/responses`;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });

    let res: Response;
    try {
      res = await this.fetchImpl()(url, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(buildBody(request, this.config.baseUrl)),
        signal: controller.signal,
      });
    } catch (err) {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        return { chunks: emptyIterable(), cancel: () => {} };
      }
      throw {
        code: "connection_failed",
        message: `Could not reach the provider endpoint: ${truncateForLog(String(err))}`,
        retryable: true,
      } satisfies ProviderError;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      signal.removeEventListener("abort", onAbort);
      throw mapHttpError(res.status, text);
    }
    if (!res.body) {
      signal.removeEventListener("abort", onAbort);
      throw { code: "premature_eof", message: "The provider response had no body.", retryable: true } satisfies ProviderError;
    }

    const parser = new SseParser();
    const reader = res.body.getReader();
    let finished = false;
    let sawTerminal = false;
    // Adapter-local tool-call accumulator scoped to this response. Responses
    // identifies a function call by item id in argument-delta events but by
    // call_id in added/done events; correlate the two here so downstream
    // consumers see only the provider call_id.
    const toolAccumulator = new ToolCallAccumulator();
    // eslint-disable-next-line typescript/no-this-alias -- async generator method has its own `this`
    const self = this;
    const chunks: AsyncIterable<StreamChunk> = {
      async *[Symbol.asyncIterator]() {
        try {
          while (!finished && !signal.aborted) {
            let result: ReadableStreamReadResult<Uint8Array>;
            try {
              result = await reader.read();
            } catch (err) {
              if (signal.aborted) break;
              // No synthetic finish before the throw: a terminal event on a
              // FAILED stream made callers treat the error as a completed
              // (empty) turn and swallow the ProviderError.
              throw {
                code: "connection_failed",
                message: `Stream read failed: ${truncateForLog(String(err))}`,
                retryable: true,
              } satisfies ProviderError;
            }
            if (result.done) {
              // EOF without a terminal indication is a partial stream.
              if (!sawTerminal) {
                for (const evt of parser.flush()) {
                  for (const chunk of self.translateEvent(evt, toolAccumulator)) {
                    if (chunk.kind === "finish") sawTerminal = true;
                    yield chunk;
                  }
                }
                if (!sawTerminal) {
                  sawTerminal = true;
                  yield { kind: "finish", reason: "unknown" };
                }
              }
              break;
            }
            const events = parser.push(result.value);
            for (const evt of events) {
              for (const chunk of self.translateEvent(evt, toolAccumulator)) {
                if (chunk.kind === "finish") sawTerminal = true;
                yield chunk;
              }
            }
          }
        } finally {
          finished = true;
          signal.removeEventListener("abort", onAbort);
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
        }
      },
    };

    return {
      chunks,
      cancel: () => {
        controller.abort();
      },
    };
  }

  /** Honest terminal signal for a rejected tool call: logged with safe
   * identifiers only, surfaced as a protocol_violation chunk so the run
   * layer records partial/error instead of an empty success. */
  private rejectionChunks(accumulator: ToolCallAccumulator, rejection: ToolCallRejection): StreamChunk[] {
    console.error(`[noesis-provider] rejected tool call from provider stream: ${accumulator.describeRejection(rejection)}`);
    return [
      {
        kind: "protocol_violation",
        itemId: rejection.itemId,
        callId: "callId" in rejection ? rejection.callId : null,
        reason: accumulator.describeRejection(rejection),
      },
    ];
  }

  private translateEvent(evt: { event?: string; data: string }, accumulator?: ToolCallAccumulator): StreamChunk[] {
    if (evt.data.trim() === "" || evt.data === "[DONE]") return [];
    let obj: unknown;
    try {
      obj = JSON.parse(evt.data);
    } catch {
      return [];
    }
    if (obj == null || typeof obj !== "object") return [];
    const o = obj as Record<string, unknown>;
    const type = typeof o["type"] === "string" ? (o["type"] as string) : "";

    switch (evt.event ?? type) {
      case "response.output_text.delta": {
        const delta = o["delta"];
        return typeof delta === "string" && delta.length > 0 ? [{ kind: "delta", text: delta }] : [];
      }
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta": {
        const delta = o["delta"] ?? o["text"];
        return typeof delta === "string" && delta.length > 0 ? [{ kind: "reasoning_delta", text: delta }] : [];
      }
      case "response.function_call_arguments.delta": {
        if (!accumulator) return [];
        // Buffer early fragments by item id until identity resolves; the
        // accumulator remaps them to the provider call_id.
        const delta = o["delta"];
        if (typeof delta !== "string") return [];
        const outputIndex = typeof o["output_index"] === "number" ? String(o["output_index"]) : undefined;
        accumulator.addArguments(String(o["item_id"] ?? ""), delta, outputIndex);
        return accumulator.drain();
      }
      case "response.function_call_arguments.done": {
        // Some gateways emit this as the authoritative snapshot and omit
        // `arguments` on the later output_item.done. Record the snapshot
        // WITHOUT sealing the item: a later output_item.done can still
        // carry a contradictory call_id or arguments, and only the item's
        // terminal event ends it. A contradiction HERE is a protocol
        // violation that must surface as an honest terminal state.
        if (!accumulator) return [];
        const args = o["arguments"];
        if (typeof args !== "string") return [];
        const itemId = String(o["item_id"] ?? "");
        const callId = typeof o["call_id"] === "string" ? o["call_id"] : "";
        const outputIndex = typeof o["output_index"] === "number" ? String(o["output_index"]) : undefined;
        const outcome = accumulator.recordArgumentsDone(itemId, callId, args, outputIndex);
        if (!outcome.ok) return this.rejectionChunks(accumulator, outcome.rejection);
        return [];
      }
      case "response.output_item.added": {
        const item = o["item"] as Record<string, unknown> | undefined;
        if (item && item["type"] === "function_call") {
          const callId = String(item["call_id"] ?? "");
          const itemId = String(item["id"] ?? "");
          if (!accumulator) {
            return [ { kind: "tool_call_delta", callId, name: typeof item["name"] === "string" ? item["name"] : null, argumentsDelta: "" } ];
          }
          const addedIndex = typeof o["output_index"] === "number" ? String(o["output_index"]) : undefined;
          const registered = accumulator.registerItem(itemId, callId, typeof item["name"] === "string" ? item["name"] : null, addedIndex);
          if (!registered.ok) return this.rejectionChunks(accumulator, registered.rejection);
          return accumulator.drain();
        }
        return [];
      }
      case "response.output_item.done": {
        const item = o["item"] as Record<string, unknown> | undefined;
        if (item && item["type"] === "function_call") {
          const callId = String(item["call_id"] ?? "");
          const itemId = String(item["id"] ?? "");
          if (!accumulator) return [ { kind: "tool_call_end", callId } ];
          // Completed arguments are the complete value; never append a
          // duplicate full value on top of the fragments.
          const outputIndex = typeof o["output_index"] === "number" ? String(o["output_index"]) : undefined;
          const outcome = accumulator.completeItem(itemId, callId, typeof item["arguments"] === "string" ? item["arguments"] : null, outputIndex);
          // A done item that contradicts the buffered identity or arguments
          // is a provider protocol violation for THAT item: the call is
          // rejected (never emitted, so it can never reach MCP execution),
          // the violation is logged with safe identifiers and lengths only —
          // never raw argument values — and the stream continues so sibling
          // calls are unaffected. Repeats of the terminal event cannot
          // reconstruct the rejected call.
          if (!outcome.ok) return this.rejectionChunks(accumulator, outcome.rejection);
          return accumulator.drain();
        }
        return [];
      }
      case "response.completed":
      case "response.done": {
        const reason = mapFinishReason(o);
        const resp = (o["response"] as Record<string, unknown> | undefined) ?? o;
        const usage = resp["usage"] as ResponseCompletedUsage | undefined;
        // Safety net for non-standard gateways that end the response without
        // per-item terminal events: seal items holding identity + complete
        // value; fragment-only items stay dropped.
        const out: StreamChunk[] = accumulator ? accumulator.flushPendingOnCompleted() : [];
        if (usage) {
          out.push({
            kind: "usage",
            usage: {
              // Absent frame counters stay undefined — a missing counter is
              // not a measured zero and must not settle an incomplete bill.
              ...(usage.input_tokens != null ? { inputTokens: usage.input_tokens } : {}),
              ...(usage.output_tokens != null ? { outputTokens: usage.output_tokens } : {}),
              reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? null,
              ...(usage.input_tokens_details?.cached_tokens != null && usage.input_tokens_details.cached_tokens >= 0 && usage.input_tokens != null
                ? { cachedInputTokens: Math.min(usage.input_tokens_details.cached_tokens, usage.input_tokens) }
                : {}),
            },
          });
        }
        out.push({ kind: "finish", reason });
        return out;
      }
      case "response.incomplete": {
        const resp = (o["response"] as Record<string, unknown> | undefined) ?? o;
        const details = resp["incomplete_details"] as { reason?: string } | undefined;
        const incReason = details?.reason;
        const usage = resp["usage"] as ResponseCompletedUsage | undefined;
        const out: StreamChunk[] = accumulator ? accumulator.flushPendingOnCompleted() : [];
        if (usage) {
          out.push({
            kind: "usage",
            usage: {
              // Same completeness rule as response.completed (see above).
              ...(usage.input_tokens != null ? { inputTokens: usage.input_tokens } : {}),
              ...(usage.output_tokens != null ? { outputTokens: usage.output_tokens } : {}),
              reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? null,
              ...(usage.input_tokens_details?.cached_tokens != null && usage.input_tokens_details.cached_tokens >= 0 && usage.input_tokens != null
                ? { cachedInputTokens: Math.min(usage.input_tokens_details.cached_tokens, usage.input_tokens) }
                : {}),
            },
          });
        }
        if (incReason === "max_output_tokens") {
          out.push({ kind: "finish", reason: "length" });
          return out;
        }
        if (incReason === "content_filter") {
          out.push({ kind: "finish", reason: "content_filter" });
          return out;
        }
        out.push({ kind: "finish", reason: "unknown" });
        return out;
      }
      case "response.failed": {
        const status = o["response"] as Record<string, unknown> | undefined;
        const err = status?.["error"] as Record<string, unknown> | undefined;
        const msg = typeof err?.["message"] === "string" ? err["message"] : "The provider reported a failed response.";
        throw { code: "server_error", message: msg, retryable: false } satisfies ProviderError;
      }
      case "error": {
        const err = o["error"] as Record<string, unknown> | undefined;
        throw {
          code: "server_error",
          message: typeof err?.["message"] === "string" ? err["message"] : "Provider stream error.",
          retryable: true,
        } satisfies ProviderError;
      }
      default:
        return [];
    }
  }

  async listModels(): Promise<string[]> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/models`;
    const res = await this.fetchImpl()(url, { headers: this.authHeaders() });
    if (!res.ok) throw mapHttpError(res.status, await res.text().catch(() => ""));
    const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
    const data = Array.isArray(body?.data) ? body.data : [];
    return data
      .map((m) => (m && typeof m === "object" && typeof (m as Record<string, unknown>)["id"] === "string" ? ((m as Record<string, unknown>)["id"] as string) : null))
      .filter((x): x is string => x !== null);
  }
}

/**
 * Adapter-local correlation of Responses tool-call identities. Wire facts:
 * - `response.output_item.added` carries both item `id` and provider `call_id`.
 * - `response.function_call_arguments.delta` carries only `item_id`.
 * - `response.output_item.done` carries both plus the complete `arguments`.
 * Downstream consumers must see only the provider `call_id`.
 */

/**
 * Deep-equality for JSON values: whitespace and object-key ordering are
 * never semantic differences. Non-JSON strings compare literally.
 */
export function jsonEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  const parse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa === undefined || pb === undefined) return false;
  return JSON.stringify(pa) === JSON.stringify(pb)
    ? true
    : stableStringify(pa) === stableStringify(pb);
}

/** Key-order-independent JSON stringify for plain objects/arrays. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v != null && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${stableStringify(val)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Why a tool call was rejected, with safe identifiers only. */
export type ToolCallRejection =
  | { kind: "identity_conflict"; itemId: string; beganCallId: string; completedCallId: string }
  | { kind: "argument_conflict"; itemId: string; callId: string | null; streamedLength: number; completedLength: number }
  /** A distinct item claimed a call_id already bound to another item. */
  | { kind: "duplicate_call_id"; itemId: string; callId: string | null; boundItemId: string }
  /** A distinct item claimed an output index already bound to another item. */
  | { kind: "duplicate_output_index"; itemId: string; outputIndex: string; boundItemId: string; callId: string | null };

export type CompleteOutcome = { ok: true; duplicate: boolean } | { ok: false; rejection: ToolCallRejection };

interface ToolCallEntry {
  itemId: string;
  outputIndex?: string;
  callId: string | null;
  name: string | null;
  args: string;
  completeArgs: string | null;
  /** A terminal event for this item arrived (even without arguments). */
  done: boolean;
}

export class ToolCallAccumulator {
  private items = new Map<string, ToolCallEntry>();
  private byItem = new Map<string, string>(); // item id -> internal key
  private byOutputIndex = new Map<string, string>(); // output index -> internal key
  private nextKey = 0;
  /** Item ids that completed under a contradiction: never emitted, never rebuilt. */
  private rejectedItems = new Set<string>();
  /** Item ids that already emitted their exactly-once normalized chunks. */
  private emittedItems = new Set<string>();
  /** Call ids already bound to a distinct item: never re-correlated. */
  private duplicateCallIds = new Set<string>();
  /** Call ids already emitted under an item id, kept after drain for diagnostics. */
  private emittedCallOwner = new Map<string, string>();

  private keyFor(itemId: string, callId: string | null, outputIndex?: string): string {
    // A rejected or already-emitted item is terminal: no later fragment or
    // completion may rebuild buffered state for it. Fence by BOTH identities
    // (item id and output index) so mixed-id gateways cannot bypass fencing.
    if (itemId && (this.rejectedItems.has(itemId) || this.emittedItems.has(itemId))) {
      // A fence hit on a FRESH item id whose call_id is already bound to a
      // different item is still a duplicate-execution-identity violation:
      // report it instead of treating the newcomer as an unknown repeat.
      const bound = callId ? this.callIdBoundItem(callId) : undefined;
      if (callId && bound && itemId && bound !== itemId) {
        this.duplicateCallIds.add(callId);
        return `duplicate:${itemId}:${callId}`;
      }
      return `terminal:${itemId}`;
    }
    if (outputIndex && (this.rejectedItems.has(`idx:${outputIndex}`) || this.emittedItems.has(`idx:${outputIndex}`))) {
      const boundKey = this.byOutputIndex.get(outputIndex);
      const bound = boundKey != null ? this.items.get(boundKey) : undefined;
      const boundItem = bound?.itemId ?? (callId ? this.emittedCallOwner.get(callId) : undefined);
      if (boundItem && itemId && boundItem !== itemId) {
        this.duplicateCallIds.add(callId ?? "");
        return `duplicate:${itemId}:${callId ?? ""}:idx${outputIndex}`;
      }
      return `terminal:idx:${outputIndex}`;
    }
    if (callId) {
      // Any earlier buffered fragments under this item id rejoin here.
      const existingByItem = itemId ? this.byItem.get(itemId) : undefined;
      if (existingByItem != null) {
        const entry = this.items.get(existingByItem);
        if (entry && (entry.callId == null || entry.callId === callId)) {
          entry.callId = callId;
          return existingByItem;
        }
        // Conflicting completion for the same item: keep the original.
        return existingByItem;
      }
      // A call_id-keyed entry may already exist: only for a DIFFERENT item,
      // this is a duplicate execution identity — the contract forbids one
      // call_id from driving two executions, so the newcomer is rejected
      // rather than silently merged into (or replacing) the earlier entry.
      // Id-less events (gateway omits item id) still join by call_id, and
      // an entry that has no item id yet may adopt this one.
      for (const [key, entry] of this.items) {
        if (entry.callId !== callId) continue;
        if (!itemId) return key;
        if (!entry.itemId) return this.adopt(key, itemId, outputIndex);
        if (entry.itemId === itemId) return key;
        this.duplicateCallIds.add(callId);
        return `duplicate:${itemId}:${callId}`;
      }
    }
    // Cross-lookup by EITHER identity regardless of which one this event
    // carries, so `added` with item_id + delta without it still join.
    if (itemId) {
      const existing = this.byItem.get(itemId);
      if (existing != null) return this.adopt(existing, itemId, outputIndex);
    }
    if (outputIndex) {
      const existing = this.byOutputIndex.get(outputIndex);
      if (existing != null) {
        const bound = this.items.get(existing);
        if (bound && bound.itemId && itemId && bound.itemId !== itemId) {
          // A distinct item is claiming an output index already bound to
          // another item: reject the newcomer (its own call_id join, or the
          // item-id join above, decides its real entry first, so reaching
          // here means the index itself is the collision).
          return `terminal:${itemId}`;
        }
        return this.adopt(existing, itemId, outputIndex);
      }
    }
    const key = `k${this.nextKey++}`;
    if (!this.items.has(key)) this.items.set(key, { itemId, outputIndex, callId, name: null, args: "", completeArgs: null, done: false });
    if (itemId) this.byItem.set(itemId, key);
    if (outputIndex) this.byOutputIndex.set(outputIndex, key);
    return key;
  }

  /** Backfill an entry's learned identities when an event carries new ones. */
  private adopt(key: string, itemId: string, outputIndex?: string): string {
    const entry = this.items.get(key);
    if (!entry) return key;
    if (itemId && !entry.itemId) {
      entry.itemId = itemId;
      this.byItem.set(itemId, key);
    }
    if (outputIndex && !entry.outputIndex) {
      entry.outputIndex = outputIndex;
      this.byOutputIndex.set(outputIndex, key);
    }
    return key;
  }

  /** An added item: fixes the item id to call id mapping and name. */
  registerItem(itemId: string, callId: string, name: string | null, outputIndex?: string): CompleteOutcome {
    const key = this.keyFor(itemId, callId || null, outputIndex);
    const entry = this.items.get(key);
    if (!entry) {
      const dup = this.duplicateRejectionFor(key, itemId, callId || null, outputIndex);
      if (dup) {
        // The rejected newcomer must never accumulate state: fence every
        // identity it presented, like a contradiction rejection would.
        this.fenceRejectedItem(itemId, outputIndex);
        return { ok: false, rejection: dup };
      }
      return { ok: true, duplicate: true };
    }
    if (entry.callId == null) entry.callId = callId || null;
    if (name != null) entry.name = name;
    return { ok: true, duplicate: false };
  }

  /** Fence a rejected item's identities so later events cannot rebuild it. */
  private fenceRejectedItem(itemId: string, outputIndex?: string): void {
    if (itemId) this.rejectedItems.add(itemId);
    if (outputIndex) {
      // Fence the index ONLY when it is not currently bound to another live
      // item: a colliding index is owned by the original item, and fencing
      // it here would suppress the original item's own completion.
      const boundKey = this.byOutputIndex.get(outputIndex);
      const bound = boundKey != null ? this.items.get(boundKey) : undefined;
      if (!bound || !bound.itemId || bound.itemId === itemId) {
        this.rejectedItems.add(`idx:${outputIndex}`);
      }
    }
  }

  /** Classify a sentinel key from keyFor into a duplicate-identity rejection. */
  private duplicateRejectionFor(key: string, itemId: string, callId: string | null, outputIndex?: string): ToolCallRejection | null {
    if (key.startsWith("duplicate:")) {
      return { kind: "duplicate_call_id", itemId: itemId || "(no id)", callId, boundItemId: this.callIdBoundItem(callId) ?? "(unknown)" };
    }
    if (key.startsWith("terminal:") && !this.rejectedItems.has(itemId) && !this.emittedItems.has(itemId)) {
      // keyFor fenced the newcomer against an output index bound to a
      // different item (item-id fence itself was clean).
      const boundOutputIndex = outputIndex ? this.byOutputIndex.get(outputIndex) : undefined;
      const bound = boundOutputIndex != null ? this.items.get(boundOutputIndex) : undefined;
      if (bound && bound.itemId && bound.itemId !== itemId) {
        return { kind: "duplicate_output_index", itemId: itemId || "(no id)", outputIndex: outputIndex ?? "(unknown)", boundItemId: bound.itemId, callId };
      }
    }
    return null;
  }

  /** Which live item id currently owns this call_id, if any. */
  private callIdBoundItem(callId: string | null): string | undefined {
    if (callId == null) return undefined;
    for (const entry of this.items.values()) {
      if (entry.callId === callId && entry.itemId) return entry.itemId;
    }
    return this.emittedCallOwner.get(callId);
  }

  /** Argument fragments. Identity may be item id before call id is known. */
  addArguments(itemId: string, delta: string, outputIndex?: string): void {
    const key = this.keyFor(itemId, null, outputIndex);
    // Sentinel keys (rejected, emitted, or duplicate-identity fenced items)
    // have no entry: fragments for them must be dropped, never buffered
    // into a fresh entry that a later terminal event could drain.
    if (key.includes(":") && !key.startsWith("k")) return;
    const entry = this.items.get(key);
    if (entry) entry.args += delta;
  }

  /**
   * A done item: finalize THIS item only. Completed arguments are the
   * complete value when fragments were absent; a syntactically incomplete
   * fragment prefix is superseded by a matching complete final value; a
   * benign duplicate completion emits nothing more.
   *
   * Rejection is LOCAL to the correlated item: a contradiction (different
   * call id for the same item id, or independently valid JSON that conflicts
   * with the accumulated fragments) rejects that one call — siblings are
   * unaffected, and the rejected identity can never be re-emitted by a later
   * event for the same item id. Diagnostic outcomes carry identifiers and
   * lengths only; raw argument values are never interpolated into messages.
   */
  /**
   * An authoritative argument snapshot from `function_call_arguments.done`,
   * BEFORE the item's terminal event. Validates against fragments already
   * streamed (and a prior snapshot, should a gateway send two) but does
   * NOT seal the item: the later output_item.done can still carry a
   * contradictory call_id or arguments, and only that terminal event ends
   * the item. Non-standard streams that never send output_item.done are
   * drained by `flushPendingOnCompleted` at response end.
   */
  recordArgumentsDone(itemId: string, callId: string, completeArgs: string, outputIndex?: string): CompleteOutcome {
    const fenceKey = itemId || (outputIndex ? `idx:${outputIndex}` : "");
    if (fenceKey && (this.rejectedItems.has(fenceKey) || this.emittedItems.has(fenceKey))) {
      return { ok: true, duplicate: true };
    }
    const key = this.keyFor(itemId, callId || null, outputIndex);
    const entry = this.items.get(key);
    if (!entry) return { ok: true, duplicate: false };
    const conflict = this.reconcileCompletion(entry, callId, completeArgs, itemId);
    if (conflict) {
      this.rejectItem(itemId, key, conflict, outputIndex);
      return { ok: false, rejection: conflict };
    }
    if (entry.callId == null) entry.callId = callId || null;
    entry.completeArgs = completeArgs;
    return { ok: true, duplicate: false };
  }

  completeItem(itemId: string, callId: string, completeArgs: string | null, outputIndex?: string): CompleteOutcome {
    const fenceKey = itemId || (outputIndex ? `idx:${outputIndex}` : "");
    if (fenceKey && (this.rejectedItems.has(fenceKey) || this.emittedItems.has(fenceKey))) {
      // Terminal for this item already: repeats and late fragments change nothing.
      return { ok: true, duplicate: true };
    }
    const key = this.keyFor(itemId, callId || null, outputIndex);
    const entry = this.items.get(key);
    if (!entry) {
      const dup = this.duplicateRejectionFor(key, itemId, callId || null, outputIndex);
      if (dup) {
        this.fenceRejectedItem(itemId, outputIndex);
        return { ok: false, rejection: dup };
      }
      return { ok: true, duplicate: false };
    }
    if (entry.callId == null) entry.callId = callId || null;
    // Identity conflict is checked UNCONDITIONALLY — the old gate inside
    // `completeArgs != null` let `output_item.done` with a contradictory
    // call id and OMITTED arguments execute the originally-bound call.
    if (entry.callId != null && callId && entry.callId !== callId) {
      const conflict: ToolCallRejection = {
        kind: "identity_conflict",
        itemId: itemId || "(no id)",
        beganCallId: entry.callId,
        completedCallId: callId,
      };
      this.rejectItem(itemId, key, conflict, outputIndex);
      return { ok: false, rejection: conflict };
    }
    if (completeArgs != null) {
      // A prior `function_call_arguments.done` snapshot counts as a claimed
      // complete value: against it only strict equivalence is acceptable
      // (two authoritative snapshots cannot "complete" each other).
      const conflict = this.reconcileCompletion(entry, callId, completeArgs, itemId);
      if (conflict) {
        this.rejectItem(itemId, key, conflict, outputIndex);
        return { ok: false, rejection: conflict };
      }
      entry.completeArgs = completeArgs;
    }
    // A terminal event may omit `arguments` entirely after fragments were
    // streamed: the item is still done, and drain must emit the fragments.
    entry.done = true;
    return { ok: true, duplicate: false };
  }

  /**
   * Shared validation for an incoming complete-value claim against what the
   * item already holds: identity (call id) and arguments. Returns the
   * rejection when contradictory, null when acceptable.
   */
  private reconcileCompletion(entry: ToolCallEntry, callId: string, completeArgs: string, itemId: string): ToolCallRejection | null {
    if (entry.callId != null && callId && entry.callId !== callId) {
      return { kind: "identity_conflict", itemId: itemId || "(no id)", beganCallId: entry.callId, completedCallId: callId };
    }
    const sources: Array<{ raw: string; priorComplete: boolean }> = [];
    if (entry.completeArgs != null) sources.push({ raw: entry.completeArgs, priorComplete: true });
    if (entry.args.length > 0) sources.push({ raw: entry.args, priorComplete: false });
    for (const { raw, priorComplete } of sources) {
      if (jsonEquivalent(raw, completeArgs)) continue;
      // Fragments may be an incomplete prefix of the final value; two
      // claimed-complete snapshots may not.
      if (!priorComplete && isPrefixOf(raw, completeArgs)) continue;
      return {
        kind: "argument_conflict",
        itemId: itemId || "(no id)",
        callId: entry.callId,
        streamedLength: raw.length,
        completedLength: completeArgs.length,
      };
    }
    return null;
  }

  /**
   * Non-standard gateways may send `function_call_arguments.done` and
   * `response.completed` with no `output_item.done`. At response end, seal
   * items that hold an identity and a complete value so they emit exactly
   * once; items with only fragments (no complete value) stay dropped so
   * incomplete calls can never execute.
   */
  flushPendingOnCompleted(): StreamChunk[] {
    for (const entry of this.items.values()) {
      if (entry.callId != null && entry.completeArgs != null) entry.done = true;
    }
    return this.drain();
  }

  private rejectItem(itemId: string, key: string, _rejection: ToolCallRejection, outputIndex?: string): void {
    // Fence EVERY identity the entry holds, so a repeat under the other
    // identity (item id vs output index) cannot rebuild the rejected item.
    const entry = this.items.get(key);
    if (entry?.itemId) this.rejectedItems.add(entry.itemId);
    if (entry?.outputIndex) this.rejectedItems.add(`idx:${entry.outputIndex}`);
    if (itemId) this.rejectedItems.add(itemId);
    if (outputIndex) this.rejectedItems.add(`idx:${outputIndex}`);
    this.items.delete(key);
    if (itemId) this.byItem.delete(itemId);
    if (outputIndex) this.byOutputIndex.delete(outputIndex);
  }

  /** Safe one-line log description; identifiers and sizes only, no values. */
  describeRejection(rejection: ToolCallRejection): string {
    if (rejection.kind === "identity_conflict") {
      return `item ${rejection.itemId} began as call_id ${rejection.beganCallId} but completed as call_id ${rejection.completedCallId}`;
    }
    if (rejection.kind === "duplicate_call_id") {
      return `item ${rejection.itemId} claims call_id ${rejection.callId} already bound to item ${rejection.boundItemId}`;
    }
    if (rejection.kind === "duplicate_output_index") {
      return `item ${rejection.itemId} claims output index ${rejection.outputIndex} already bound to item ${rejection.boundItemId}`;
    }
    return `item ${rejection.itemId} streamed ${rejection.streamedLength} chars of arguments but completed with ${rejection.completedLength} conflicting chars`;
  }

  /**
   * Emit exactly-once normalized chunks. A call emits one complete delta and
   * one end only when its `done` item has arrived; fragments or identity
   * alone never execute. Incomplete calls at stream end are dropped, so
   * partial fragments cannot trigger side effects. Rejected item ids can
   * never re-enter the buffer (a repeated terminal event reconstructs
   * nothing), and state is discarded naturally at the end of the response.
   */
  drain(): StreamChunk[] {
    const out: StreamChunk[] = [];
    for (const [key, entry] of this.items) {
      if (entry.callId == null) continue; // identity not yet resolved: buffer
      if (!entry.done) continue; // no terminal event yet: buffer
      if (entry.itemId && this.emittedItems.has(entry.itemId)) continue;
      out.push({ kind: "tool_call_delta", callId: entry.callId, name: entry.name, argumentsDelta: entry.completeArgs ?? entry.args });
      out.push({ kind: "tool_call_end", callId: entry.callId });
      if (entry.itemId) this.emittedItems.add(entry.itemId);
      if (entry.outputIndex) this.emittedItems.add(`idx:${entry.outputIndex}`);
      if (entry.callId && entry.itemId) this.emittedCallOwner.set(entry.callId, entry.itemId);
      this.items.delete(key);
    }
    return out;
  }
}

/**
 * True when `fragment` is a truncated prefix of `final` — including a
 * syntactically incomplete JSON head like `{"q":`. A fragment that is itself
 * complete JSON and NOT a string prefix of the final value is a semantic
 * conflict, handled by the caller.
 */
function isPrefixOf(fragment: string, final: string): boolean {
  // Only an independently INVALID fragment may be completed by the final
  // value, and the final value must itself be valid JSON — a corrupted
  // suffix over already-valid streamed JSON is a conflict, not a completion.
  try {
    JSON.parse(fragment);
    return false;
  } catch {
    /* expected for a truncated fragment */
  }
  try {
    JSON.parse(final);
  } catch {
    return false;
  }
  if (final.startsWith(fragment)) return true;
  // Gateways routinely reformat the final JSON (streamed fragments carry
  // `{"a": 1, ` with spaces; the final body is compact `{"a":1,...}`).
  // Strip INSIGNIFICANT whitespace outside string literals from both sides
  // and compare again before declaring a conflict.
  return stripJsonWhitespace(final).startsWith(stripJsonWhitespace(fragment));
}

/** Remove whitespace outside quoted strings (respecting \" and \\ escapes). */
function stripJsonWhitespace(s: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inString && ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') inString = !inString;
    if (!inString && (ch === " " || ch === "\t" || ch === "\n" || ch === "\r")) continue;
    out += ch;
  }
  return out;
}

function emptyIterable(): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined as never }),
    }),
  };
}

function mapFinishReason(root: Record<string, unknown>): "stop" | "length" | "tool_calls" | "content_filter" | "unknown" {
  const resp = (root["response"] as Record<string, unknown> | undefined) ?? root;
  const status = resp["status"];
  const incomplete = resp["incomplete_details"] as Record<string, unknown> | undefined;
  if (status === "incomplete") {
    const r = incomplete?.["reason"];
    if (r === "max_output_tokens") return "length";
    if (r === "content_filter") return "content_filter";
    return "unknown";
  }
  // An ordinary provider failure is NOT a content filter: mapping it so
  // surfaced the refusal copy to users on plain server errors.
  if (status === "failed") return "unknown";
  // A completed response that emitted function_call items finished with
  // tool calls, not a plain stop.
  const output = resp["output"];
  if (Array.isArray(output) && output.some((i) => (i as Record<string, unknown> | undefined)?.["type"] === "function_call")) {
    return "tool_calls";
  }
  return "stop";
}
