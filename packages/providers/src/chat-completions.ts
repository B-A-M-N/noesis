import type {
  DispatchRequest,
  PortableMessage,
  ProviderError,
  StreamChunk,
  StreamHandle,
} from "@noesis/contracts";
import { BaseAdapter, SseParser, truncateForLog } from "./sse.js";

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<Record<string, unknown>> | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

function toChatMessages(messages: PortableMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("\n") });
      continue;
    }
    const toolCalls = m.parts.filter((p) => p.kind === "tool_call");
    const textParts = m.parts.filter((p) => p.kind === "text" || p.kind === "image");
    if (m.role === "tool") {
      for (const p of m.parts) {
        if (p.kind === "tool_result") {
          out.push({ role: "tool", tool_call_id: p.callId, content: p.content });
        }
      }
      continue;
    }
    // A tool-call-only assistant turn must serialize content: null — strict
    // OpenAI-compatible servers (OpenAI, vLLM, Groq, llama.cpp) reject
    // { role: "assistant", content: [], tool_calls: [...] } with HTTP 400.
    const content: ChatMessage["content"] =
      textParts.length === 0
        ? toolCalls.length > 0
          ? null
          : ""
        : textParts.length === 1 && textParts[0]?.kind === "text"
          ? textParts[0].text
          : textParts.map((p) => {
              if (p.kind === "text") return { type: "text", text: p.text };
              return { type: "image_url", image_url: { url: `data:${p.mediaType};base64,${p.data}` } };
            });
    const msg: ChatMessage = { role: m.role as "user" | "assistant", content };
    if (toolCalls.length > 0) {
      msg.tool_calls = toolCalls.map((p) => ({
        id: p.id,
        type: "function" as const,
        function: { name: p.name, arguments: JSON.stringify(p.arguments) },
      }));
    }
    out.push(msg);
  }
  return out;
}

function buildBody(request: DispatchRequest, baseUrl: string): Record<string, unknown> {
  // Newer OpenAI reasoning models (o1/o3/o4/gpt-5 families) on the official
  // endpoint REJECT the legacy `max_tokens` key: the request fails before
  // generation with a parameter-validation error. `max_completion_tokens`
  // is the current key and is accepted by every OpenAI chat model, but
  // third-party OpenAI-compatible gateways (vLLM, llama.cpp, older proxies)
  // only implement `max_tokens` — so the modern key is scoped to the
  // official host AND a reasoning-model name pattern or an active reasoning
  // selection.
  const host = new URL(baseUrl).hostname;
  const isOpenAI = /(^|\.)openai\.com$/.test(host);
  const reasoningModel = /^(o[134](-|$)|gpt-5)/i.test(request.model);
  const reasoningActive =
    request.effortSelection.wire != null && request.effortSelection.effective != null;
  const useMaxCompletionTokens = isOpenAI && (reasoningModel || reasoningActive);
  const body: Record<string, unknown> = {
    model: request.model,
    stream: true,
    messages: toChatMessages(request.messages),
    [useMaxCompletionTokens ? "max_completion_tokens" : "max_tokens"]: request.maxOutputTokens,
  };
  // OpenAI caches eligible prefixes automatically; prompt_cache_key improves
  // routing to the same cache shard for repeated turns of one conversation.
  // Harmless for OpenAI, but NVIDIA NIM's gateway 422s on the field
  // ("input rejected by content safety screening" — its screener sees the
  // extra key as malformed input), so only emit it for known-tolerant
  // hosts: OpenAI itself and OpenRouter.
  const cacheKeyTolerant = /(^|\.)openai\.com$/.test(host) || /(^|\.)openrouter\.ai$/.test(host);
  if (request.promptCacheKey && cacheKeyTolerant) body["prompt_cache_key"] = request.promptCacheKey;
  // OpenAI streaming omits usage unless requested. Without the receipt,
  // settleAttemptReceipt leaves an open spend-cap liability hold
  // (usage-missing-at-settlement) on every turn. Same host gating as
  // prompt_cache_key: NIM's gateway 422s on unknown stream fields.
  if (cacheKeyTolerant) body["stream_options"] = { include_usage: true };
  if (request.tools.length > 0) {
    body["tools"] = request.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    body["tool_choice"] = "auto";
  }
  const wire = request.effortSelection.wire;
  if (wire) {
    // Compatible endpoints (Ollama, LM Studio, vLLM, llama.cpp, gateways) use
    // the top-level "reasoning_effort" key; a dotted "reasoning.effort" key
    // is not a nested field and would be ignored or rejected by real servers.
    const field = wire.field === "reasoning.effort" ? "reasoning_effort" : wire.field;
    body[field] = wire.value;
  }
  if (request.temperature != null) body["temperature"] = request.temperature;
  if (request.topP != null) body["top_p"] = request.topP;
  return body;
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
    if (lower.includes("effort") || lower.includes("reasoning") || lower.includes("thinking")) {
      return { code: "unsupported_setting", message: "The provider rejected the reasoning setting for this model.", retryable: false, httpStatus: status };
    }
    return { code: "malformed_response", message: "The provider rejected the request as invalid.", retryable: false, httpStatus: status };
  }
  if (status >= 500) {
    return { code: "server_error", message: "The provider returned a server error. Retry may succeed.", retryable: true, httpStatus: status };
  }
  return { code: "unknown", message: `Provider returned HTTP ${status}.`, retryable: status >= 500, httpStatus: status };
}

export class ChatCompletionsAdapter extends BaseAdapter {
  readonly id = "chat_completions";

  async stream(request: DispatchRequest, signal: AbortSignal): Promise<StreamHandle> {
    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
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
      if (signal.aborted) return { chunks: emptyIterable(), cancel: () => {} };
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
    let emittedFinish = false;
    let pendingFinish: "stop" | "length" | "tool_calls" | "content_filter" | "unknown" | null = null;
    // Per-stream state (never shared across concurrent or sequential stream() calls).
    const toolSlots = new Map<string, string>();
    // Bounded per-slot buffer for argument/name fragments that arrive BEFORE the
    // provider reveals tool_calls[].id on that slot. Never guesses an adjacent ID.
    const pendingSlotFragments = new Map<string, { chunks: Array<{ name: string | null; argumentsDelta: string }>; bytes: number }>();
    const MAX_PENDING_SLOT_BYTES = 64 * 1024;

    const parseUsage = (u: Record<string, unknown>): StreamChunk => {
      const details =
        typeof u["completion_tokens_details"] === "object" && u["completion_tokens_details"] !== null
          ? (u["completion_tokens_details"] as Record<string, unknown>)
          : undefined;
      // prompt_tokens_details.cached_tokens: prefix tokens served from the
      // provider cache (a subset of prompt_tokens, billed at the cache rate).
      const promptDetails =
        typeof u["prompt_tokens_details"] === "object" && u["prompt_tokens_details"] !== null
          ? (u["prompt_tokens_details"] as Record<string, unknown>)
          : undefined;
      const cached =
        promptDetails && typeof promptDetails["cached_tokens"] === "number" && promptDetails["cached_tokens"] >= 0
          ? promptDetails["cached_tokens"]
          : undefined;
      return {
        kind: "usage",
        usage: {
          // Absent counters stay undefined downstream-parseable as unknown,
          // never a fabricated zero (shared completeness rule).
          ...(typeof u["prompt_tokens"] === "number" ? { inputTokens: u["prompt_tokens"] } : {}),
          ...(typeof u["completion_tokens"] === "number" ? { outputTokens: u["completion_tokens"] } : {}),
          reasoningTokens: details && typeof details["reasoning_tokens"] === "number" ? details["reasoning_tokens"] : null,
          ...(cached != null && typeof u["prompt_tokens"] === "number"
            ? { cachedInputTokens: Math.min(cached, u["prompt_tokens"]) }
            : cached != null ? { cachedInputTokens: cached } : {}),
        },
      };
    };

    const translateEvent = (evt: { data: string }): StreamChunk[] => {
      if (evt.data.trim() === "") return [];
      let obj: unknown;
      try {
        obj = JSON.parse(evt.data);
      } catch {
        return [];
      }
      if (obj == null || typeof obj !== "object" || Array.isArray(obj)) return [];
      const o = obj as Record<string, unknown>;
      const choices = o["choices"];
      if (!Array.isArray(choices) || choices.length === 0) {
        // Usage-only trailing frame (OpenAI stream_options: include_usage).
        const u = o["usage"];
        if (u && typeof u === "object" && !Array.isArray(u)) {
          return [parseUsage(u as Record<string, unknown>)];
        }
        // Some endpoints surface errors inside a 200 stream.
        const err = o["error"];
        if (err && typeof err === "object" && !Array.isArray(err)) {
          const e = err as Record<string, unknown>;
          throw {
            code: "server_error",
            message: typeof e["message"] === "string" ? e["message"] : "Provider stream error.",
            retryable: true,
          } satisfies ProviderError;
        }
        return [];
      }
      if (typeof choices[0] !== "object" || choices[0] === null) return [];
      const choice = choices[0] as Record<string, unknown>;
      const delta =
        typeof choice["delta"] === "object" && choice["delta"] !== null
          ? (choice["delta"] as Record<string, unknown>)
          : {};
      const out: StreamChunk[] = [];

      const content = delta["content"];
      if (typeof content === "string" && content.length > 0) out.push({ kind: "delta", text: content });

      const reasoning = delta["reasoning"] ?? delta["reasoning_content"] ?? delta["thinking"];
      if (typeof reasoning === "string" && reasoning.length > 0) out.push({ kind: "reasoning_delta", text: reasoning });

      const toolCalls = delta["tool_calls"];
      if (Array.isArray(toolCalls)) {
        for (const tc of toolCalls) {
          if (tc == null || typeof tc !== "object" || Array.isArray(tc)) continue;
          const t = tc as Record<string, unknown>;
          // Chat Completions keys a fragment by choice index + tool index until
          // the true tool_calls[].id arrives. Index 0 is a real key, not absence.
          const choiceIndex = typeof choice["index"] === "number" ? choice["index"] : 0;
          const toolIndex = typeof t["index"] === "number" ? t["index"] : 0;
          const slotKey = `${choiceIndex}:${toolIndex}`;
          const fn =
            typeof t["function"] === "object" && t["function"] !== null
              ? (t["function"] as Record<string, unknown>)
              : undefined;
          const id = typeof t["id"] === "string" && t["id"].length > 0 ? t["id"] : "";
          const name = fn && typeof fn["name"] === "string" ? fn["name"] : null;
          const args = fn && typeof fn["arguments"] === "string" ? fn["arguments"] : "";
          if (id) {
            toolSlots.set(slotKey, id);
            const buffered = pendingSlotFragments.get(slotKey);
            if (buffered) {
              pendingSlotFragments.delete(slotKey);
              for (const frag of buffered.chunks) {
                out.push({ kind: "tool_call_delta", callId: id, name: frag.name, argumentsDelta: frag.argumentsDelta });
              }
            }
          }
          const effectiveId = id || toolSlots.get(slotKey) || "";
          if (effectiveId) {
            if (name || args || id) {
              out.push({ kind: "tool_call_delta", callId: effectiveId, name, argumentsDelta: args });
            }
          } else if (name || args) {
            const entry = pendingSlotFragments.get(slotKey) ?? { chunks: [], bytes: 0 };
            const addBytes = (name?.length ?? 0) + args.length;
            if (entry.bytes + addBytes <= MAX_PENDING_SLOT_BYTES) {
              entry.chunks.push({ name, argumentsDelta: args });
              entry.bytes += addBytes;
              pendingSlotFragments.set(slotKey, entry);
            }
          }
        }
      }

      const usage = o["usage"];
      if (usage && typeof usage === "object" && !Array.isArray(usage)) {
        out.push(parseUsage(usage as Record<string, unknown>));
      }

      const finish = choice["finish_reason"];
      if (typeof finish === "string" && finish.length > 0) {
        pendingFinish =
          finish === "stop" ? "stop"
          : finish === "length" ? "length"
          : finish === "tool_calls" || finish === "function_call" ? "tool_calls"
          : finish === "content_filter" ? "content_filter"
          : "unknown";
      }

      return out;
    };

    const chunks: AsyncIterable<StreamChunk> = {
      async *[Symbol.asyncIterator]() {
        try {
          while (!finished && !signal.aborted) {
            let result: ReadableStreamReadResult<Uint8Array>;
            try {
              result = await reader.read();
            } catch (err) {
              if (signal.aborted) break;
              throw {
                code: "connection_failed",
                message: `Stream read failed: ${truncateForLog(String(err))}`,
                retryable: true,
              } satisfies ProviderError;
            }
            if (result.done) {
              // Un-ID'd tool-call fragments streamed by non-standard servers
              // were silently discarded at EOF — the caller never learned
              // the call existed.
              for (const [slotKey] of pendingSlotFragments) {
                yield { kind: "protocol_violation", itemId: slotKey, callId: null, reason: `tool call slot ${slotKey} streamed fragments without a tool call id` };
              }
              pendingSlotFragments.clear();
              if (!emittedFinish) {
                for (const evt of parser.flush()) {
                  if (evt.data === "[DONE]") {
                    if (!emittedFinish) {
                      emittedFinish = true;
                      yield { kind: "finish", reason: pendingFinish ?? "stop" };
                    }
                    continue;
                  }
                  for (const chunk of translateEvent(evt)) {
                    yield chunk;
                  }
                }
                if (!emittedFinish) {
                  emittedFinish = true;
                  yield { kind: "finish", reason: pendingFinish ?? "unknown" };
                }
              }
              break;
            }
            const events = parser.push(result.value);
            for (const evt of events) {
              if (evt.data === "[DONE]") {
                for (const [slotKey] of pendingSlotFragments) {
                  yield { kind: "protocol_violation", itemId: slotKey, callId: null, reason: `tool call slot ${slotKey} streamed fragments without a tool call id` };
                }
                pendingSlotFragments.clear();
                if (!emittedFinish) {
                  emittedFinish = true;
                  yield { kind: "finish", reason: pendingFinish ?? "stop" };
                }
                // End iteration immediately on [DONE] without waiting for transport EOF.
                finished = true;
                return;
              }
              for (const chunk of translateEvent(evt)) {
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

export function emptyIterable(): AsyncIterable<StreamChunk> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined as never }),
    }),
  };
}
