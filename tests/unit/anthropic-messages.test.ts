import { describe, it, expect } from "vitest";
import { createAdapter, AnthropicMessagesAdapter } from "@noesis/providers";
import type { DispatchRequest, StreamChunk } from "@noesis/contracts";

function sseResponse(frames: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

function baseRequest(overrides: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    model: "claude-sonnet-4-5",
    messages: [
      { role: "system", parts: [{ kind: "text", text: "Be concise." }] },
      { role: "user", parts: [{ kind: "text", text: "Hello" }] },
    ],
    tools: [],
    effortSelection: {
      requested: "auto",
      effective: "off",
      source: "auto",
      wire: null,
      fallback: false,
      note: null,
    },
    detail: "adaptive",
    maxOutputTokens: 2048,
    ...overrides,
  };
}

describe("AnthropicMessagesAdapter (§7)", () => {
  it("factory returns AnthropicMessagesAdapter for anthropic_messages", () => {
    const adapter = createAdapter("anthropic_messages", { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "sk-ant-test" });
    expect(adapter).toBeInstanceOf(AnthropicMessagesAdapter);
    expect(adapter.id).toBe("anthropic_messages");
  });

  it("places system top-level, sends x-api-key and anthropic-version headers, and streams text + usage + finish", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const adapter = createAdapter("anthropic_messages", {
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "sk-ant-secret",
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return sseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 18 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      },
    });

    const handle = await adapter.stream(baseRequest(), new AbortController().signal);
    const chunks: StreamChunk[] = [];
    for await (const c of handle.chunks) chunks.push(c);

    expect(capturedUrl).toBe("http://127.0.0.1:9999/v1/messages");
    expect(capturedHeaders["x-api-key"]).toBe("sk-ant-secret");
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    // Prompt caching: the system prompt travels as content blocks with a
    // cache_control breakpoint on the (single) block.
    expect(capturedBody["system"]).toEqual([{ type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } }]);
    expect((capturedBody["messages"] as Array<{ role: string }>).every((m) => m.role !== "system")).toBe(true);

    const text = chunks.filter((c) => c.kind === "delta").map((c) => (c as { text: string }).text).join("");
    expect(text).toBe("Hello world");
    expect(chunks.find((c) => c.kind === "usage")).toEqual({
      kind: "usage",
      usage: { inputTokens: 18, outputTokens: 7 },
    });
    expect(chunks.find((c) => c.kind === "finish")).toEqual({ kind: "finish", reason: "stop" });
  });

  it("handles interleaved thinking + tool_use blocks and correlates tool_result inside user message", async () => {
    let capturedBody: Record<string, unknown> = {};
    const adapter = createAdapter("anthropic_messages", {
      baseUrl: "http://127.0.0.1:9999/v1",
      apiKey: "sk-ant-secret",
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return sseResponse([
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1" } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_01", name: "lookup" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"q\":" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"abc\"}" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      },
    });

    const req = baseRequest({
      effortSelection: {
        requested: "high",
        effective: "high",
        source: "turn",
        wire: { field: "reasoning_effort", value: "high" },
        fallback: false,
        note: null,
      },
      messages: [
        { role: "user", parts: [{ kind: "text", text: "Find abc" }] },
        { role: "assistant", parts: [{ kind: "tool_call", id: "toolu_00", name: "prev", arguments: { k: 1 } }] },
        { role: "tool", parts: [{ kind: "tool_result", callId: "toolu_00", content: "prev_res", isError: false }] },
      ],
      tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
    });

    const handle = await adapter.stream(req, new AbortController().signal);
    const chunks: StreamChunk[] = [];
    for await (const c of handle.chunks) chunks.push(c);

    // Thinking enabled and max_tokens strictly exceeds budget_tokens (reserving answer capacity).
    const thinking = capturedBody["thinking"] as { type: string; budget_tokens: number };
    expect(thinking.type).toBe("enabled");
    expect(Number(capturedBody["max_tokens"])).toBeGreaterThan(thinking.budget_tokens);
    // Tool result mapped into user role message with tool_use_id.
    const msgs = capturedBody["messages"] as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs[2]?.role).toBe("user");
    expect(msgs[2]?.content[0]?.["type"]).toBe("tool_result");
    expect(msgs[2]?.content[0]?.["tool_use_id"]).toBe("toolu_00");

    // Stream parsed thinking + tool_call_delta + tool_call_end + tool_calls finish.
    expect(chunks.some((c) => c.kind === "reasoning_delta" && c.text === "Step 1")).toBe(true);
    const args = chunks
      .filter((c) => c.kind === "tool_call_delta")
      .map((c) => (c as { argumentsDelta: string }).argumentsDelta)
      .join("");
    expect(args).toBe('{"q":"abc"}');
    expect(chunks.some((c) => c.kind === "tool_call_end" && c.callId === "toolu_01")).toBe(true);
    expect(chunks.find((c) => c.kind === "finish")).toEqual({ kind: "finish", reason: "tool_calls" });
  });

  it("high and max produce DISTINCT thinking budgets (audit Edit 0.1)", async () => {
    const capture = async (effort: string, reasoningTokens: number) => {
      let capturedBody: Record<string, unknown> = {};
      const adapter = createAdapter("anthropic_messages", {
        baseUrl: "http://127.0.0.1:9999/v1",
        fetchImpl: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
        },
      });
      await adapter.stream(
        baseRequest({
          effortSelection: {
            ...baseRequest().effortSelection,
            requested: effort as "high",
            effective: effort as "high",
            wire: { field: "reasoning.effort", value: effort },
            reasoningTokens,
            wireMaxOutputTokens: 4096 + reasoningTokens,
          },
          maxOutputTokens: 4096 + reasoningTokens,
        }),
        new AbortController().signal,
      );
      return {
        thinking: capturedBody["thinking"] as { type: string; budget_tokens: number } | undefined,
        maxTokens: Number(capturedBody["max_tokens"]),
      };
    };
    const high = await capture("high", 10240);
    const max = await capture("max", 24576);
    expect(high.thinking?.type).toBe("enabled");
    expect(max.thinking?.type).toBe("enabled");
    expect(high.thinking!.budget_tokens).toBe(10240);
    expect(max.thinking!.budget_tokens).toBeLessThanOrEqual(max.maxTokens - 1024);
    // high ≠ max on the wire: the old clamp collapsed both to the same value.
    expect(high.thinking!.budget_tokens).not.toBe(max.thinking!.budget_tokens);
    // The total ceiling EXPANDED with effort: max_tokens grows, visible
    // reserve stays ≥1024 in both.
    expect(max.maxTokens).toBeGreaterThan(high.maxTokens);
    expect(high.maxTokens - high.thinking!.budget_tokens).toBeGreaterThanOrEqual(1024);
    expect(max.maxTokens - max.thinking!.budget_tokens).toBeGreaterThanOrEqual(1024);
  });

  it("maps HTTP 401 and unsupported thinking 400 to normalized ProviderError codes", async () => {
    const unauth = createAdapter("anthropic_messages", {
      baseUrl: "http://127.0.0.1:9999/v1",
      fetchImpl: async () => new Response("invalid x-api-key", { status: 401 }),
    });
    await expect(unauth.stream(baseRequest(), new AbortController().signal)).rejects.toMatchObject({
      code: "auth_failed",
      retryable: false,
    });

    const unsupported = createAdapter("anthropic_messages", {
      baseUrl: "http://127.0.0.1:9999/v1",
      fetchImpl: async () => new Response("thinking budget_tokens not supported", { status: 400 }),
    });
    await expect(unsupported.stream(baseRequest(), new AbortController().signal)).rejects.toMatchObject({
      code: "unsupported_setting",
      retryable: false,
    });
  });
});
