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
    for (const part of m.parts) {
      if (part.kind === "text") {
        items.push({ type: "message", role: m.role, content: part.text });
      } else if (part.kind === "tool_call") {
        items.push({ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.arguments) });
      } else if (part.kind === "tool_result") {
        items.push({ type: "function_call_output", call_id: part.callId, output: part.content });
      } else if (part.kind === "image") {
        items.push({ type: "message", role: m.role, content: [{ type: "input_image", image_url: `data:${part.mediaType};base64,${part.data}` }] });
      }
    }
  }
  return items;
}

function buildBody(request: DispatchRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    stream: true,
    input: toInputItems(request.messages),
    max_output_tokens: request.maxOutputTokens,
  };
  if (request.tools.length > 0) {
    body["tools"] = request.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));
  }
  const wire = request.effortSelection.wire;
  if (wire) {
    // Reasoning effort travels as a top-level reasoning field on Responses.
    body["reasoning"] = { effort: wire.value };
  }
  if (request.temperature != null) body["temperature"] = request.temperature;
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
        body: JSON.stringify(buildBody(request)),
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
              yield { kind: "finish", reason: "unknown" };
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
                  const chunk = self.translateEvent(evt);
                  if (chunk) yield chunk;
                }
                yield { kind: "finish", reason: "unknown" };
              }
              break;
            }
            const events = parser.push(result.value);
            for (const evt of events) {
              if (evt.event === "response.completed" || evt.event === "response.done" || evt.data.includes('"status":"completed"')) {
                sawTerminal = true;
              }
              const chunk = self.translateEvent(evt);
              if (chunk) {
                if (chunk.kind === "finish") sawTerminal = true;
                yield chunk;
              }
              while (self.pendingTail.length > 0) {
                const tail = self.pendingTail.shift();
                if (tail) yield tail;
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

  private translateEvent(evt: { event?: string; data: string }): StreamChunk | null {
    if (evt.data.trim() === "" || evt.data === "[DONE]") return null;
    let obj: unknown;
    try {
      obj = JSON.parse(evt.data);
    } catch {
      return null;
    }
    if (obj == null || typeof obj !== "object") return null;
    const o = obj as Record<string, unknown>;
    const type = typeof o["type"] === "string" ? (o["type"] as string) : "";

    switch (evt.event ?? type) {
      case "response.output_text.delta": {
        const delta = o["delta"];
        return typeof delta === "string" && delta.length > 0 ? { kind: "delta", text: delta } : null;
      }
      case "response.reasoning_text.delta":
      case "response.reasoning_summary_text.delta": {
        const delta = o["delta"] ?? o["text"];
        return typeof delta === "string" && delta.length > 0 ? { kind: "reasoning_delta", text: delta } : null;
      }
      case "response.function_call_arguments.delta": {
        const delta = o["delta"];
        const itemId = o["item_id"] ?? o["output_index"];
        return typeof delta === "string"
          ? { kind: "tool_call_delta", callId: String(itemId ?? ""), argumentsDelta: delta }
          : null;
      }
      case "response.output_item.added": {
        const item = o["item"] as Record<string, unknown> | undefined;
        if (item && item["type"] === "function_call") {
          return {
            kind: "tool_call_delta",
            callId: String(item["call_id"] ?? item["id"] ?? ""),
            name: typeof item["name"] === "string" ? item["name"] : null,
            argumentsDelta: "",
          };
        }
        return null;
      }
      case "response.output_item.done": {
        const item = o["item"] as Record<string, unknown> | undefined;
        if (item && item["type"] === "function_call") {
          return { kind: "tool_call_end", callId: String(item["call_id"] ?? item["id"] ?? "") };
        }
        return null;
      }
      case "response.completed":
      case "response.done": {
        const reason = mapFinishReason(o);
        const resp = (o["response"] as Record<string, unknown> | undefined) ?? o;
        const usage = resp["usage"] as ResponseCompletedUsage | undefined;
        if (usage) {
          this.pendingTail = [
            {
              kind: "usage",
              usage: {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? null,
              },
            },
            { kind: "finish", reason },
          ];
          return this.pendingTail[0] ?? null;
        }
        return { kind: "finish", reason };
      }
      case "response.failed":
      case "response.incomplete": {
        const status = o["response"] as Record<string, unknown> | undefined;
        const err = status?.["error"] as Record<string, unknown> | undefined;
        const msg = typeof err?.["message"] === "string" ? err["message"] : "The provider reported a failed response.";
        throw { code: status?.["status"] === "incomplete" ? "context_overflow" : "server_error", message: msg, retryable: false } satisfies ProviderError;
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
        return null;
    }
  }

  private pendingTail: StreamChunk[] = [];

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
    return "unknown";
  }
  if (status === "failed") return "content_filter";
  return "stop";
}
