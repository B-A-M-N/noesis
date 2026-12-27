import type {
  AdapterConfig,
  DispatchRequest,
  ProviderError,
  StreamChunk,
  StreamHandle,
} from "@noesis/contracts";
import { BaseAdapter, SseParser, truncateForLog, type SseEvent } from "./sse.js";
import { emptyIterable } from "./chat-completions.js";

const ANTHROPIC_VERSION = "2023-06-01";

interface AnthropicMessage {
  role: "user" | "assistant";
  content: Array<Record<string, unknown>>;
}

function toAnthropicPayload(request: DispatchRequest): {
  system?: string;
  messages: AnthropicMessage[];
} {
  const systemParts: string[] = [];
  const messages: AnthropicMessage[] = [];

  const pushBlocks = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const m of request.messages) {
    if (m.role === "system") {
      const text = m.parts
        .filter((p) => p.kind === "text")
        .map((p) => (p as { kind: "text"; text: string }).text)
        .join("\n")
        .trim();
      if (text) systemParts.push(text);
      continue;
    }

    if (m.role === "tool") {
      const blocks: Array<Record<string, unknown>> = [];
      for (const p of m.parts) {
        if (p.kind === "tool_result") {
          blocks.push({
            type: "tool_result",
            tool_use_id: p.callId,
            content: p.content,
            ...(p.isError ? { is_error: true } : {}),
          });
        }
      }
      // Anthropic Messages requires tool_result blocks inside a user message.
      pushBlocks("user", blocks);
      continue;
    }

    const blocks: Array<Record<string, unknown>> = [];
    for (const p of m.parts) {
      if (p.kind === "text") {
        if (p.text.length > 0) blocks.push({ type: "text", text: p.text });
      } else if (p.kind === "image") {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: p.mediaType, data: p.data },
        });
      } else if (p.kind === "tool_call") {
        blocks.push({
          type: "tool_use",
          id: p.id,
          name: p.name,
          input: p.arguments,
        });
      }
    }
    pushBlocks(m.role as "user" | "assistant", blocks);
  }

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join("\n\n") } : {}),
    messages,
  };
}

function buildAnthropicBody(request: DispatchRequest): Record<string, unknown> {
  const { system, messages } = toAnthropicPayload(request);
  let maxTokens = request.maxOutputTokens || 4096;

  const body: Record<string, unknown> = {
    model: request.model,
    stream: true,
    messages,
    max_tokens: maxTokens,
  };
  // Explicit prompt caching: mark the stable prefix (tools, then system) so
  // repeated rounds over the same conversation hit the provider cache. The
  // system prompt is sent as content blocks with cache_control on its LAST
  // block — the cache breakpoint covers everything before it, tools included.
  if (request.tools.length > 0) {
    const tools = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema ?? { type: "object", properties: {} },
    }));
    const lastTool = tools[tools.length - 1] as Record<string, unknown>;
    lastTool["cache_control"] = { type: "ephemeral" };
    body["tools"] = tools;
  }
  if (system) {
    const systemBlocks = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
    body["system"] = systemBlocks;
  }

  // Thinking budget mapping: NEVER raise max_tokens above request.maxOutputTokens (§2).
  // Fit thinking budget strictly inside the authorized allowance, reserving visible answer space.
  // The resolver sizes request.maxOutputTokens as the TOTAL budget when
  // reasoning shares the output ceiling (wireMaxOutputTokens: visible
  // target + reasoning, clamped to the model allowance), so elevated
  // effort EXPANDS max_tokens instead of starving the answer. The desired
  // budget prefers the resolver's computed reasoningTokens, then the
  // model's own numeric preset value, then the level map.
  const eff = request.effortSelection.effective;
  const wire = request.effortSelection.wire;
  if (wire && eff && eff !== "off") {
    const budgetMap: Record<string, number> = {
      low: 1024,
      medium: 4096,
      high: 10240,
      max: 24576,
    };
    const selectionBudget = request.effortSelection.reasoningTokens;
    const desiredBudget =
      typeof wire.value === "number"
        ? wire.value
        : selectionBudget != null && selectionBudget > 0
          ? selectionBudget
          : budgetMap[eff];
    if (desiredBudget && desiredBudget >= 1024) {
      // Visible answer reserve: at least 1024 tokens, a quarter of the
      // ceiling when that is larger. Only a user-pinned tiny output cap
      // (frozen.maxOutputTokens) shrinks the reasoning budget below the
      // resolver's target.
      const minAnswerReserve = Math.max(1024, Math.floor(maxTokens / 8));
      const maxThinking = maxTokens - minAnswerReserve;
      if (maxThinking >= 1024) {
        body["thinking"] = { type: "enabled", budget_tokens: Math.min(desiredBudget, maxThinking) };
      } else if (request.effortSelection.requested !== "auto") {
        throw {
          code: "unsupported_setting",
          message: `Authorized output limit (${maxTokens} tokens) is too small to enable Anthropic thinking (requires >1024 tokens).`,
          retryable: false,
        } satisfies ProviderError;
      }
    }
  }

  // Anthropic forbids setting temperature when thinking is enabled.
  if (!body["thinking"]) {
    if (request.temperature != null) body["temperature"] = request.temperature;
    if (request.topP != null) body["top_p"] = request.topP;
  }

  return body;
}

function mapStopReason(reason: string | null | undefined): "stop" | "length" | "tool_calls" | "content_filter" | "unknown" {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

function mapHttpError(status: number, bodyText: string): ProviderError {
  if (status === 401 || status === 403) {
    return {
      code: "auth_failed",
      message: "Anthropic rejected the API key. Check the connection's x-api-key credential.",
      retryable: false,
      httpStatus: status,
    };
  }
  if (status === 429) {
    return {
      code: "rate_limited",
      message: "Anthropic rate-limited this request. Wait and retry.",
      retryable: true,
      httpStatus: status,
    };
  }
  if (status === 400 || status === 422) {
    const lower = bodyText.toLowerCase();
    if (lower.includes("context") || lower.includes("too many tokens") || lower.includes("prompt is too long")) {
      return {
        code: "context_overflow",
        message: "The request exceeded the model's context window.",
        retryable: false,
        httpStatus: status,
      };
    }
    if (lower.includes("thinking") || lower.includes("budget_tokens") || lower.includes("effort")) {
      return {
        code: "unsupported_setting",
        message: "The model rejected the thinking/effort parameter.",
        retryable: false,
        httpStatus: status,
      };
    }
    return {
      code: "malformed_response",
      message: `Anthropic rejected the request (${status}): ${truncateForLog(bodyText, 240)}`,
      retryable: false,
      httpStatus: status,
    };
  }
  if (status >= 500 || status === 529) {
    return {
      code: "server_error",
      message: `Anthropic returned ${status}.`,
      retryable: true,
      httpStatus: status,
    };
  }
  return {
    code: "unknown",
    message: `Unexpected Anthropic status ${status}: ${truncateForLog(bodyText, 240)}`,
    retryable: false,
    httpStatus: status,
  };
}

export class AnthropicMessagesAdapter extends BaseAdapter {
  readonly id = "anthropic_messages";
  readonly kind = "anthropic_messages" as const;

  constructor(config: AdapterConfig) {
    super(config);
  }

  private url(path: string): string {
    return `${this.config.baseUrl.replace(/[/]+$/, "")}${path}`;
  }

  private anthropicHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": ANTHROPIC_VERSION,
      ...this.config.headers,
    };
    if (this.config.apiKey) {
      h["x-api-key"] = this.config.apiKey;
    }
    return h;
  }

  async listModels(): Promise<string[]> {
    const res = await this.fetchImpl()(this.url("/models"), {
      method: "GET",
      headers: this.anthropicHeaders(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw mapHttpError(res.status, text);
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    return (json.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
  }

  async testConnection(signal: AbortSignal): Promise<{ ok: boolean; models?: string[]; error?: ProviderError }> {
    try {
      const res = await this.fetchImpl()(this.url("/models"), {
        method: "GET",
        headers: this.anthropicHeaders(),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return { ok: false, error: mapHttpError(res.status, text) };
      }
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = (json.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
      return { ok: true, models };
    } catch (err) {
      return {
        ok: false,
        error: { code: "connection_failed", message: `Anthropic connection check failed: ${String(err)}`, retryable: true },
      };
    }
  }

  async stream(request: DispatchRequest, signal: AbortSignal): Promise<StreamHandle> {
    const body = buildAnthropicBody(request);
    // Normalized transport errors: an uncaught fetch rejection leaked raw
    // TypeError/AbortError to callers expecting ProviderError; aborts must
    // return an empty iterable (cancellation, not failure).
    let res: Response;
    try {
      res = await this.fetchImpl()(this.url("/messages"), {
        method: "POST",
        headers: this.anthropicHeaders(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) return { chunks: emptyIterable(), cancel: () => {} };
      throw { code: "connection_failed", message: err instanceof Error ? err.message : "connection failed", retryable: true } satisfies ProviderError;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw mapHttpError(res.status, text);
    }
    if (!res.body) {
      throw { code: "premature_eof", message: "Anthropic response had no body", retryable: false } satisfies ProviderError;
    }

    const reader = res.body.getReader();
    const parser = new SseParser();

    async function* generate(): AsyncGenerator<StreamChunk> {
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      let sawUsage = false;
      let cacheReadTokens: number | undefined;
      let cacheWriteTokens: number | undefined;
      /** UNCACHED plain input as reported; the inclusive total is derived at
       * emission from plain + read + write (Anthropic exclusive semantics). */
      let rawInputTokens: number | undefined;
      let finishReason: "stop" | "length" | "tool_calls" | "content_filter" | "unknown" = "unknown";
      let finishEmitted = false;

      // Indexed content block tracker (supports sequential & interleaved text/thinking/tool_use blocks).
      const blocks = new Map<
        number,
        { type: string; id?: string; name?: string; started?: boolean; closed?: boolean }
      >();

      // One event handler for BOTH the streaming loop and the EOF flush:
      // trailing message_delta / message_stop frames buffered without a
      // final blank line were previously dropped on `done`, losing the
      // closing usage and finish reason.
      const handleEvent = async function* (ev: SseEvent): AsyncGenerator<StreamChunk> {
        if (!ev.data || ev.data === "[DONE]") return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const eventType = (parsed["type"] as string | undefined) ?? ev.event ?? "";

        switch (eventType) {
          case "message_start": {
            const msg = parsed["message"] as {
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            } | undefined;
            if (msg?.usage) {
              sawUsage = true;
              // Anthropic reports EXCLUSIVE components: input_tokens is
              // the UNCACHED count, reads and writes are separate. Noesis
              // requires an INCLUSIVE total (reads+writes are subsets of
              // input). Cache fields may be ABSENT (no cache telemetry)
              // or PRESENT WITH 0 — preserve that distinction; do not
              // invent cache numbers from a missing field.
              // Presence, not zero, is what settlement judges: an
              // absent counter stays undefined (unknown bill), an
              // explicit zero stays a measured zero.
              if (typeof msg.usage.input_tokens === "number") rawInputTokens = msg.usage.input_tokens;
              if (typeof msg.usage.cache_read_input_tokens === "number" && msg.usage.cache_read_input_tokens >= 0) {
                cacheReadTokens = msg.usage.cache_read_input_tokens;
              }
              if (typeof msg.usage.cache_creation_input_tokens === "number" && msg.usage.cache_creation_input_tokens >= 0) {
                cacheWriteTokens = msg.usage.cache_creation_input_tokens;
              }
              if (msg.usage.output_tokens != null) outputTokens = msg.usage.output_tokens;
              if (rawInputTokens != null || cacheReadTokens != null || cacheWriteTokens != null) {
                inputTokens = (rawInputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
              }
            }
            break;
          }
          case "content_block_start": {
            const index = Number(parsed["index"] ?? 0);
            const block = parsed["content_block"] as { type?: string; id?: string; name?: string; text?: string; thinking?: string } | undefined;
            if (!block?.type) break;
            blocks.set(index, { type: block.type, id: block.id, name: block.name, started: true });
            if (block.type === "text" && block.text) {
              yield { kind: "delta", text: block.text };
            } else if (block.type === "thinking" && block.thinking) {
              yield { kind: "reasoning_delta", text: block.thinking };
            } else if (block.type === "tool_use" && block.id && block.name) {
              yield { kind: "tool_call_delta", callId: block.id, name: block.name, argumentsDelta: "" };
            }
            break;
          }
          case "content_block_delta": {
            const index = Number(parsed["index"] ?? 0);
            const delta = parsed["delta"] as { type?: string; text?: string; thinking?: string; partial_json?: string } | undefined;
            const entry = blocks.get(index);
            if (!delta?.type) break;
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              yield { kind: "delta", text: delta.text };
            } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
              yield { kind: "reasoning_delta", text: delta.thinking };
            } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && entry?.id) {
              yield {
                kind: "tool_call_delta",
                callId: entry.id,
                name: entry.name,
                argumentsDelta: delta.partial_json,
              };
            }
            break;
          }
          case "content_block_stop": {
            const index = Number(parsed["index"] ?? 0);
            const entry = blocks.get(index);
            if (entry && entry.type === "tool_use" && entry.id && !entry.closed) {
              entry.closed = true;
              yield { kind: "tool_call_end", callId: entry.id };
            }
            break;
          }
          case "message_delta": {
            const delta = parsed["delta"] as { stop_reason?: string | null } | undefined;
            if (delta?.stop_reason) {
              finishReason = mapStopReason(delta.stop_reason);
            }
            const usage = parsed["usage"] as {
              output_tokens?: number;
              input_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            } | undefined;
            if (usage) {
              sawUsage = true;
              if (usage.output_tokens != null) outputTokens = usage.output_tokens;
              // Same exclusive→inclusive normalization as message_start;
              // each component updates ONLY when this frame reports it and
              // the inclusive total derives from the COMBINED state.
              if (typeof usage.input_tokens === "number" && usage.input_tokens >= 0) rawInputTokens = usage.input_tokens;
              if (typeof usage.cache_read_input_tokens === "number" && usage.cache_read_input_tokens >= 0) cacheReadTokens = usage.cache_read_input_tokens;
              if (typeof usage.cache_creation_input_tokens === "number" && usage.cache_creation_input_tokens >= 0) cacheWriteTokens = usage.cache_creation_input_tokens;
              if (rawInputTokens != null || cacheReadTokens != null || cacheWriteTokens != null) {
                inputTokens = (rawInputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
              }
            }
            break;
          }
          case "message_stop": {
            if (sawUsage) {
              yield {
                kind: "usage",
                usage: {
                  inputTokens,
                  outputTokens,
                  ...(cacheReadTokens != null && inputTokens != null
                    ? { cachedInputTokens: Math.min(cacheReadTokens, inputTokens) }
                    : {}),
                  ...(cacheWriteTokens != null ? { cacheWriteInputTokens: cacheWriteTokens } : {}),
                },
              };
              sawUsage = false;
            }
            if (!finishEmitted) {
              finishEmitted = true;
              yield { kind: "finish", reason: finishReason };
            }
            break;
          }
          case "error": {
            const errObj = parsed["error"] as { type?: string; message?: string } | undefined;
            throw {
              code: errObj?.type === "overloaded_error" ? "server_error" : "premature_eof",
              message: errObj?.message ?? "Anthropic stream error",
              retryable: errObj?.type === "overloaded_error",
            } satisfies ProviderError;
          }
        }
      };

      try {
        while (true) {
          if (signal.aborted) break;
          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await reader.read();
          } catch (err) {
            // Mid-stream reset: normalized ProviderError (abort stays clean).
            if (signal.aborted) break;
            throw { code: "connection_failed", message: err instanceof Error ? err.message : "stream read failed", retryable: true } satisfies ProviderError;
          }
          const { done, value } = readResult;
          if (done) {
            for (const ev of parser.flush()) yield* handleEvent(ev);
            break;
          }
          for (const ev of parser.push(value)) yield* handleEvent(ev);
        }

        // Flush trailing usage/finish if stream closed after message_delta without message_stop.
        if (sawUsage) {
          yield {
            kind: "usage",
            usage: {
              inputTokens,
              outputTokens,
              ...(cacheReadTokens != null && inputTokens != null
                ? { cachedInputTokens: Math.min(cacheReadTokens, inputTokens) }
                : {}),
              ...(cacheWriteTokens != null ? { cacheWriteInputTokens: cacheWriteTokens } : {}),
            },
          };
        }
        if (!finishEmitted && !signal.aborted) {
          yield { kind: "finish", reason: finishReason };
        }
      } finally {
        // cancel() (not releaseLock()) releases the HTTP body: a caller
        // breaking out of iteration early left the socket open with
        // releaseLock alone.
        await reader.cancel().catch(() => {});
      }
    }

    return {
      chunks: generate(),
      cancel: () => {
        void reader.cancel().catch(() => {});
      },
    };
  }
}
