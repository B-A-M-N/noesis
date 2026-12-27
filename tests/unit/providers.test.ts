import { describe, it, expect } from "vitest";
import { createAdapter, ChatCompletionsAdapter, ResponsesAdapter } from "@noesis/providers";
import type { DispatchRequest, EffortSelection } from "@noesis/contracts";

const effortSelection: EffortSelection = {
  requested: "high",
  effective: "high",
  wire: { field: "reasoning.effort", value: "high" },
  explanation: "test",
  capabilityKind: "enum",
  fixedModel: false,
  incompatible: null,
  responseTokens: 1024,
  reasoningTokens: null,
};

function makeRequest(overrides: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    messages: [
      { role: "system", parts: [{ kind: "text", text: "You are helpful." }] },
      { role: "user", parts: [{ kind: "text", text: "Hello" }] },
    ],
    tools: [],
    model: "test-model",
    effortSelection,
    detail: "adaptive",
    maxOutputTokens: 1024,
    ...overrides,
  };
}

/** Minimal SSE body builder for a chat completions stream. */
function chatSseBody(chunks: string[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    parts.push(enc.encode(`data: ${chunk}\n\n`));
  }
  parts.push(enc.encode("data: [DONE]\n\n"));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    result.set(p, offset);
    offset += p.length;
  }
  return result;
}

function mockFetch(body: Uint8Array, status = 200): typeof fetch {
  return (async () => {
    return new Response(
      new Blob([body.slice().buffer as ArrayBuffer], { type: "text/event-stream" }),
      { status, headers: { "content-type": "text/event-stream" } },
    );
  }) as unknown as typeof fetch;
}

function mockFetchError(status: number, body: string): typeof fetch {
  return (async () => new Response(body, { status })) as unknown as typeof fetch;
}

describe("ChatCompletionsAdapter", () => {
  it("streams text deltas", async () => {
    const body = chatSseBody([
      JSON.stringify({ choices: [{ delta: { content: "Hello" } }] }),
      JSON.stringify({ choices: [{ delta: { content: " world" } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    ]);
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetch(body) });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    const chunks: string[] = [];
    for await (const chunk of handle.chunks) {
      if (chunk.kind === "delta") chunks.push(chunk.text);
    }
    expect(chunks.join("")).toBe("Hello world");
  });

  it("assembles tool calls from deltas", async () => {
    const body = chatSseBody([
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "call_1", function: { name: "get_weather", arguments: "" } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "call_1", function: { arguments: "{\"loc" } }] } }] }),
      JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "call_1", function: { arguments: "ation\":\"SF\"}" } }] } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    ]);
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetch(body) });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    let args = "";
    let name = "";
    for await (const chunk of handle.chunks) {
      if (chunk.kind === "tool_call_delta") {
        if (chunk.name) name = chunk.name;
        args += chunk.argumentsDelta;
      }
    }
    expect(name).toBe("get_weather");
    expect(JSON.parse(args)).toEqual({ location: "SF" });
  });

  it("maps 401 to auth_failed", async () => {
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetchError(401, "invalid key") });
    await expect(adapter.stream(makeRequest(), new AbortController().signal)).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("maps 429 to rate_limited", async () => {
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetchError(429, "slow down") });
    await expect(adapter.stream(makeRequest(), new AbortController().signal)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("maps context overflow to context_overflow", async () => {
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetchError(400, "context length exceeded") });
    await expect(adapter.stream(makeRequest(), new AbortController().signal)).rejects.toMatchObject({ code: "context_overflow" });
  });

  it("maps 500 to server_error", async () => {
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetchError(500, "internal error") });
    await expect(adapter.stream(makeRequest(), new AbortController().signal)).rejects.toMatchObject({ code: "server_error" });
  });

  it("premature EOF without terminal is partial", async () => {
    // Stream that ends without [DONE] or finish_reason.
    const enc = new TextEncoder();
    const body = enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`);
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetch(body) });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    let sawFinish = false;
    let finishReason = "";
    for await (const chunk of handle.chunks) {
      if (chunk.kind === "finish") {
        sawFinish = true;
        finishReason = chunk.reason;
      }
    }
    expect(sawFinish).toBe(true);
    expect(finishReason).toBe("unknown"); // EOF without terminal = unknown/partial
  });

  it("includes reasoning effort in request body", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      return new Response(chatSseBody([JSON.stringify({ choices: [{ delta: { content: "ok" } }] }), JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })]).slice().buffer as ArrayBuffer, { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    for await (const _ of handle.chunks) { /* drain */ }
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!["reasoning_effort"]).toBe("high");
  });

  it("never switches providers on error", async () => {
    // The adapter has no fallback; an error propagates.
    const adapter = new ChatCompletionsAdapter({ baseUrl: "http://test", fetchImpl: mockFetchError(500, "err") });
    await expect(adapter.stream(makeRequest(), new AbortController().signal)).rejects.toThrow();
  });
});

describe("ResponsesAdapter", () => {
  it("streams output text deltas", async () => {
    const enc = new TextEncoder();
    const events = [
      `event: response.output_text.delta\ndata: ${JSON.stringify({ delta: "Hi" })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ delta: " there" })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
    ].join("");
    const adapter = new ResponsesAdapter({ baseUrl: "http://test", fetchImpl: mockFetch(enc.encode(events)) });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    const text: string[] = [];
    for await (const chunk of handle.chunks) {
      if (chunk.kind === "delta") text.push(chunk.text);
    }
    expect(text.join("")).toBe("Hi there");
  });

  it("toInputItems preserves part order around tool calls", async () => {
    // Regression: R33 grouped consecutive text/image parts but emitted tool
    // calls immediately, so [text, tool_call, text] reordered to
    // [function_call, message(text+text)] — losing the boundary and the
    // order. Each segment must flush before the tool item.
    let capturedBody: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      const enc = new TextEncoder();
      const events = `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed" } })}\n\n`;
      return new Response(enc.encode(events).slice().buffer as ArrayBuffer, { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new ResponsesAdapter({ baseUrl: "http://test", fetchImpl });
    const handle = await adapter.stream(makeRequest({
      messages: [
        { role: "assistant", parts: [
          { kind: "text", text: "TEXT_BEFORE_TOOL" },
          { kind: "tool_call", id: "call_1", name: "lookup", arguments: { q: "x" } },
          { kind: "text", text: "TEXT_AFTER_TOOL" },
        ] },
      ],
    }), new AbortController().signal);
    for await (const _ of handle.chunks) { /* drain */ }
    const input = capturedBody!["input"] as Array<Record<string, unknown>>;
    expect(input).toEqual([
      { type: "message", role: "assistant", content: "TEXT_BEFORE_TOOL" },
      { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{\"q\":\"x\"}" },
      { type: "message", role: "assistant", content: "TEXT_AFTER_TOOL" },
    ]);
  });

  it("toInputItems keeps [text, image, text] as one ordered message", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      const enc = new TextEncoder();
      const events = `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed" } })}\n\n`;
      return new Response(enc.encode(events).slice().buffer as ArrayBuffer, { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new ResponsesAdapter({ baseUrl: "http://test", fetchImpl });
    const handle = await adapter.stream(makeRequest({
      messages: [
        { role: "user", parts: [
          { kind: "text", text: "before" },
          { kind: "image", mediaType: "image/png", data: "aGk=" },
          { kind: "text", text: "after" },
        ] },
      ],
    }), new AbortController().signal);
    for await (const _ of handle.chunks) { /* drain */ }
    const input = capturedBody!["input"] as Array<Record<string, unknown>>;
    expect(input).toEqual([
      { type: "message", role: "user", content: [
        { type: "input_text", text: "before" },
        { type: "input_image", image_url: "data:image/png;base64,aGk=" },
        { type: "input_text", text: "after" },
      ] },
    ]);
  });

  it("toInputItems flushes content before tool results", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      const enc = new TextEncoder();
      const events = `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed" } })}\n\n`;
      return new Response(enc.encode(events).slice().buffer as ArrayBuffer, { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new ResponsesAdapter({ baseUrl: "http://test", fetchImpl });
    const handle = await adapter.stream(makeRequest({
      messages: [
        { role: "assistant", parts: [
          { kind: "image", mediaType: "image/png", data: "aGk=" },
          { kind: "tool_result", callId: "call_1", content: "result-body" },
          { kind: "image", mediaType: "image/png", data: "aGk=" },
        ] },
      ],
    }), new AbortController().signal);
    for await (const _ of handle.chunks) { /* drain */ }
    const input = capturedBody!["input"] as Array<Record<string, unknown>>;
    expect(input).toEqual([
      { type: "message", role: "assistant", content: [{ type: "input_image", image_url: "data:image/png;base64,aGk=" }] },
      { type: "function_call_output", call_id: "call_1", output: "result-body" },
      { type: "message", role: "assistant", content: [{ type: "input_image", image_url: "data:image/png;base64,aGk=" }] },
    ]);
  });

  it("maps reasoning effort to reasoning field", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(init?.body as string) as Record<string, unknown>;
      const enc = new TextEncoder();
      const events = `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed" } })}\n\n`;
      return new Response(enc.encode(events).slice().buffer as ArrayBuffer, { status: 200 });
    }) as unknown as typeof fetch;
    const adapter = new ResponsesAdapter({ baseUrl: "http://test", fetchImpl });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    for await (const _ of handle.chunks) { /* drain */ }
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!["reasoning"]).toEqual({ effort: "high" });
  });
});

it("never injects gateway-specific identity headers on direct connections", async () => {
  // The former local-gateway special case (227e269) added an
  // "X-Locus-Local-Client" header for two hardcoded loopback roots. Direct
  // provider connections must carry only caller-supplied headers.
  for (const baseUrl of [
    "https://api.openai.com/v1",
    "https://openrouter.ai/api/v1",
    "http://127.0.0.1:18769/v1",
    "http://127.0.0.1:18769/staging/v1",
  ]) {
    const seen: Array<{ url: string; identity: string | null; redirect: string }> = [];
    const adapter = createAdapter("chat_completions", { baseUrl, fetchImpl: async (input, init) => {
      seen.push({ url: String(input), identity: new Headers(init?.headers).get("X-Locus-Local-Client"), redirect: String(init?.redirect ?? "default") });
      return init?.method === "POST"
        ? new Response("data: [DONE]\\n\\n", { headers: { "content-type": "text/event-stream" } })
        : Response.json({ data: [{ id: "direct-8b" }] });
    } });
    expect(await adapter.listModels?.()).toEqual(["direct-8b"]);
    const stream = await adapter.stream(makeRequest({ model: "direct-8b" }), new AbortController().signal);
    for await (const chunk of stream.chunks) void chunk;
    expect(seen).toEqual([
      { url: baseUrl + "/models", identity: null, redirect: "default" },
      { url: baseUrl + "/chat/completions", identity: null, redirect: "default" },
    ]);
  }
});

describe("Responses tool-call identity correlation", () => {
  // Synthetic wire trace: argument deltas carry item_id; added/done carry
  // call_id. Downstream must see only call_A.
  const trace = [
    JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } }),
    JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":' }),
    JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '"blue"}' }),
    JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } }),
  ];


  it("correlates item_id fragments to call_A with no duplicate arguments", async () => {
    const seen: StreamChunk[] = [];
    const body = trace.map((e) => "data: " + e + "\n\n").join("") + "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n\n" + "data: [DONE]\n\n";
    const adapter = new ResponsesAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const handle = await adapter.stream(makeRequest({ tools: [{ name: "lookup", description: "d", inputSchema: {} }] }), new AbortController().signal);
    for await (const chunk of handle.chunks) seen.push(chunk);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ callId: "call_A", name: "lookup" });
    // Arguments emitted exactly once with the complete value.
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toEqual([{ kind: "tool_call_end", callId: "call_A" }]);
  });

  it("buffers early argument fragments until call identity resolves", async () => {
    // Fragments arrive BEFORE the added event (early-fragment ordering).
    const reordered = [
      JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":' }),
      JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } }),
      JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '"blue"}' }),
      JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } }),
    ];
    const body = reordered.map((e) => "data: " + e + "\n\n").join("") + "data: [DONE]\n\n";
    const adapter = new ResponsesAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const seen: StreamChunk[] = [];
    const handle = await adapter.stream(makeRequest({ tools: [{ name: "lookup", description: "d", inputSchema: {} }] }), new AbortController().signal);
    for await (const chunk of handle.chunks) seen.push(chunk);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ callId: "call_A" });
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
  });

  const streamChunks = async (events: string[]): Promise<StreamChunk[]> => {
    const body = events.map((e) => "data: " + e + "\n\n").join("") + "data: [DONE]\n\n";
    const adapter = new ResponsesAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const seen: StreamChunk[] = [];
    const handle = await adapter.stream(makeRequest({ tools: [{ name: "lookup", description: "d", inputSchema: {} }] }), new AbortController().signal);
    for await (const chunk of handle.chunks) seen.push(chunk);
    return seen;
  };

  it("preserves final-only arguments when no fragments arrived", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ callId: "call_A", name: "lookup" });
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toEqual([{ kind: "tool_call_end", callId: "call_A" }]);
  });

  it("duplicate completion events emit exactly one call", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, frag, done, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(ends).toHaveLength(1);
  });

  it("fragment stream followed by an equivalent final value (whitespace/key order) is accepted", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":"blue","r":{"a":1,"b":2}}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{ "r": { "b": 2, "a": 1 }, "q": "blue" }' } });
    const seen = await streamChunks([added, frag, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    expect(deltas).toHaveLength(1);
    // The final complete value wins (semantically identical to the fragments).
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{ "r": { "b": 2, "a": 1 }, "q": "blue" }');
  });

  // Duplicate-execution-identity contract (docs/upstream-improvements.md):
  // item id is the primary accumulator identity; a call_id is an execution
  // correlation key and can drive exactly one execution. A distinct item
  // claiming a bound call_id or a bound output index is REJECTED with an
  // observable protocol_violation — never merged, never suppressed
  // silently. The original item's state is untouched and still executes.
  it("rejects a distinct item claiming a call_id bound to another item; original still completes", async () => {
    const addedA = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: "" } });
    const addedB = JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: "" } });
    const fragB = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_B", output_index: 1, delta: '{"q":"docs"}' });
    const doneA = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: '{"city":"Paris"}' } });
    const doneB = JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: '{"q":"docs"}' } });
    const seen = await streamChunks([addedA, addedB, fragB, doneA, doneB]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    // B is rejected at its `added` event: one diagnostic, no B delta/end.
    const violations = seen.filter((c) => c.kind === "protocol_violation");
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ itemId: "item_B", callId: "call_shared" });
    expect(violations[0]!.kind === "protocol_violation" && violations[0]!.reason).toContain("already bound to item item_A");
    // A completes exactly once with its own name and arguments.
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ callId: "call_shared", name: "get_weather" });
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"city":"Paris"}');
    expect(ends).toHaveLength(1);
  });

  it("a distinct item joining a shared call_id cannot inherit another item's fragments", async () => {
    // Valid ordering: A registers, A streams fragments, B (same call_id)
    // registers — B is rejected; B's terminal event must NOT drain A's
    // buffered fragments under B's identity, and A still completes with
    // its own arguments.
    const addedA = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: "" } });
    const fragA = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"city":"Paris"}' });
    const addedB = JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: "" } });
    const doneB = JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search" } });
    const doneA = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: '{"city":"Paris"}' } });
    const seen = await streamChunks([addedA, fragA, addedB, doneB, doneA]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(seen.filter((c) => c.kind === "protocol_violation")).toHaveLength(1);
    // Only A emits — A's fragments, A's name, A's arguments. No payload
    // ever leaves A's item boundary under B's identity.
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ callId: "call_shared", name: "get_weather" });
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"city":"Paris"}');
    expect(ends).toHaveLength(1);
  });

  it("rejects a distinct item whose call_id AND output index are both bound; diagnostic is observable", async () => {
    const addedA = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: "" } });
    const doneA = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: '{"city":"Paris"}' } });
    const addedB = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: "" } });
    const doneB = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: '{"q":"docs"}' } });
    const seen = await streamChunks([addedA, doneA, addedB, doneB]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    // B is rejected with a named diagnostic (duplicate execution identity),
    // not silently dropped. A is untouched.
    const violations = seen.filter((c) => c.kind === "protocol_violation");
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ itemId: "item_B", callId: "call_shared" });
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.name).toBe("get_weather");
    expect(ends).toHaveLength(1);
  });

  it("a colliding output index with a distinct call_id still rejects the newcomer with a diagnostic", async () => {
    const addedA = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "get_weather", arguments: "" } });
    const addedB = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_B", call_id: "call_B", name: "search", arguments: "" } });
    const doneA = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "get_weather", arguments: '{"city":"Paris"}' } });
    const doneB = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_B", call_id: "call_B", name: "search", arguments: '{"q":"docs"}' } });
    const seen = await streamChunks([addedA, addedB, doneA, doneB]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    const violations = seen.filter((c) => c.kind === "protocol_violation");
    expect(violations).toHaveLength(1);
    expect(violations[0]!.kind === "protocol_violation" && violations[0]!.reason).toContain("output index 0 already bound to item item_A");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.name).toBe("get_weather");
    expect(ends).toHaveLength(1);
  });
  it("an id-less delta event still joins its entry and cannot be distinguished from a same-id sibling", async () => {
    // Case E — the documented fallback limit: `arguments.delta` events
    // without an item id correlate by call_id only. When the gateway omits
    // item ids, two calls sharing a call_id CANNOT be distinguished — no
    // test can claim safe identity resolution here, and the accumulator
    // deliberately keeps the id-less join for compatibility.
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const idlessFrag = JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"q":"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, idlessFrag, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
  });

  it("a terminal repeat for a rejected duplicate-identity item changes nothing", async () => {
    // Case D combined with the new rejection: B is rejected at `added`; its
    // terminal event must not emit, must not resurrect B, and must not
    // corrupt A, which still completes exactly once.
    const addedA = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: "" } });
    const addedB = JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: "" } });
    const doneB = JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: '{"q":"docs"}' } });
    const doneB2 = JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "item_B", call_id: "call_shared", name: "search", arguments: '{"q":"docs"}' } });
    const doneA = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_shared", name: "get_weather", arguments: '{"city":"Paris"}' } });
    const seen = await streamChunks([addedA, addedB, doneB, doneB2, doneA]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    const violations = seen.filter((c) => c.kind === "protocol_violation");
    expect(violations.length).toBeGreaterThanOrEqual(1);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.name).toBe("get_weather");
    expect(ends).toHaveLength(1);
  });

  it("rejects a call whose call_id changes between added and done; no tool chunks", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const badDone = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_B", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, badDone]);
    expect(seen.filter((c) => c.kind.startsWith("tool"))).toHaveLength(0);
  });

  it("rejects a call whose final arguments semantically conflict with the streamed fragments", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":"blue"}' });
    const badDone = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"red"}' } });
    const seen = await streamChunks([added, frag, badDone]);
    expect(seen.filter((c) => c.kind.startsWith("tool"))).toHaveLength(0);
  });

  it("emits accumulated fragments when output_item.done omits arguments", async () => {
    // A gateway that streams fragments and omits the arguments field on the
    // terminal item previously had its call silently dropped.
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag1 = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":' });
    const frag2 = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup" } });
    const seen = await streamChunks([added, frag1, frag2, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toEqual([{ kind: "tool_call_end", callId: "call_A" }]);
  });

  it("function_call_arguments.done is an authoritative snapshot; duplicate terminal stays exactly-once", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const doneArgs = JSON.stringify({ type: "response.function_call_arguments.done", item_id: "item_A", output_index: 0, arguments: '{"q":"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup" } });
    const seen = await streamChunks([added, doneArgs, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toHaveLength(1);
  });

  it("rejects a corrupted snapshot that extends valid streamed JSON", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":"blue"}' });
    const badDone = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}extra' } });
    const seen = await streamChunks([added, frag, badDone]);
    expect(seen.filter((c) => c.kind.startsWith("tool"))).toHaveLength(0);
  });

  it("conflicting function_call_arguments.done emits protocol_violation and zero tool chunks", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":"blue"}' });
    const badDone = JSON.stringify({ type: "response.function_call_arguments.done", item_id: "item_A", output_index: 0, arguments: '{"q":"red"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup" } });
    const seen = await streamChunks([added, frag, badDone, done]);
    expect(seen.filter((c) => c.kind === "protocol_violation")).toHaveLength(1);
    expect(seen.filter((c) => c.kind.startsWith("tool"))).toHaveLength(0);
  });

  it("valid function_call_arguments.done then conflicting output_item.done is caught (no premature seal)", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const okDone = JSON.stringify({ type: "response.function_call_arguments.done", item_id: "item_A", output_index: 0, arguments: '{"q":"blue"}' });
    const badDone = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"red"}' } });
    const seen = await streamChunks([added, okDone, badDone]);
    expect(seen.filter((c) => c.kind === "protocol_violation")).toHaveLength(1);
    expect(seen.filter((c) => c.kind.startsWith("tool"))).toHaveLength(0);
  });

  it("valid function_call_arguments.done then identity-conflicting output_item.done is caught", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const okDone = JSON.stringify({ type: "response.function_call_arguments.done", item_id: "item_A", output_index: 0, arguments: '{"q":"blue"}' });
    const badDone = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_B", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, okDone, badDone]);
    expect(seen.filter((c) => c.kind === "protocol_violation")).toHaveLength(1);
    expect(seen.filter((c) => c.kind.startsWith("tool"))).toHaveLength(0);
  });

  it("mixed item_id correlation: added with id, delta without, done with id emits once", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag1 = JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, delta: '{"q":' });
    const frag2 = JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, delta: '"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, frag1, frag2, done]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toHaveLength(1);
  });

  it("late delta after output_item.done allocates nothing and emits nothing", async () => {
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"q":"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "item_A", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const late = JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "item_A", output_index: 0, delta: '{"zzz":1}' });
    const seen = await streamChunks([added, frag, done, late]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toHaveLength(1);
  });

  it("empty item_id correlates by output_index and stays exactly-once", async () => {
    // A gateway that keys by output_index only (no item ids).
    const added = JSON.stringify({ type: "response.output_item.added", output_index: 2, item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: "" } });
    const frag1 = JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 2, delta: '{"q":' });
    const frag2 = JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 2, delta: '"blue"}' });
    const done = JSON.stringify({ type: "response.output_item.done", output_index: 2, item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const doneRepeat = JSON.stringify({ type: "response.output_item.done", output_index: 2, item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: '{"q":"blue"}' } });
    const seen = await streamChunks([added, frag1, frag2, done, doneRepeat]);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const ends = seen.filter((c) => c.kind === "tool_call_end");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.kind === "tool_call_delta" && deltas[0]!.argumentsDelta).toBe('{"q":"blue"}');
    expect(ends).toHaveLength(1);
  });
});

describe("Chat Completions interleaved tool-call assembly", () => {
  function ccAdapter(body: string): ChatCompletionsAdapter {
    return new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
  }

  it("isolates two interleaved calls keyed by tool index", async () => {
    const frames = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name: "lookup", arguments: "" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_y", type: "function", function: { name: "describe", arguments: "" } }] } }] },
      // Interleaved fragments omit id; slot keys keep them apart.
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":"blue"}' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: '{"z":1}' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "" } }] }, finish_reason: "tool_calls" }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const body = frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n";
    const adapter = ccAdapter(body);
    const handle = await adapter.stream(makeRequest({ tools: [{ name: "lookup", description: "d", inputSchema: {} }] }), new AbortController().signal);
    const seen: StreamChunk[] = [];
    for await (const chunk of handle.chunks) seen.push(chunk);
    const deltas = seen.filter((c) => c.kind === "tool_call_delta");
    const argsByCall = new Map<string, { name: string | null; args: string }>();
    for (const d of deltas) {
      if (d.kind !== "tool_call_delta") continue;
      const prev = argsByCall.get(d.callId) ?? { name: null as string | null, args: "" };
      if (d.name) prev.name = d.name;
      prev.args += d.argumentsDelta;
      argsByCall.set(d.callId, prev);
    }
    expect(argsByCall.get("call_x")).toEqual({ name: "lookup", args: '{"q":"blue"}' });
    expect(argsByCall.get("call_y")).toEqual({ name: "describe", args: '{"z":1}' });
  });

  it("does not treat tool index zero as absent", async () => {
    const frames = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_first", function: { name: "a", arguments: '{"x":' } }] } }] },
      // Fragment without index defaults to slot 0, joining call_first.
      { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '1}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const body = frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n";
    const adapter = ccAdapter(body);
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    const seen: StreamChunk[] = [];
    for await (const chunk of handle.chunks) seen.push(chunk);
    const args = seen
      .filter((c) => c.kind === "tool_call_delta")
      .map((c) => (c.kind === "tool_call_delta" ? c.argumentsDelta : ""))
      .join("");
    expect(args).toBe('{"x":1}');
    expect(seen.some((c) => c.kind === "tool_call_delta" && c.callId === "call_first")).toBe(true);
  });
});

describe("advanced sampling controls reach the wire", () => {
  it("chat completions transmits temperature, top_p and max_tokens", async () => {
    let captured: Record<string, unknown> | null = null;
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async (_input, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    } as never);
    const handle = await adapter.stream(
      makeRequest({ temperature: 0.3, topP: 0.9, maxOutputTokens: 777, effortSelection: { ...effortSelection, wire: null } }),
      new AbortController().signal,
    );
    for await (const chunk of handle.chunks) void chunk;
    expect(captured).toMatchObject({ temperature: 0.3, top_p: 0.9, max_tokens: 777 });
  });

  it("OpenAI host with reasoning selection sends max_completion_tokens, not max_tokens (audit Edit 0.1)", async () => {
    let captured: Record<string, unknown> | null = null;
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "https://api.openai.com/v1",
      fetchImpl: async (_input, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    } as never);
    const handle = await adapter.stream(
      makeRequest({ model: "gpt-5", maxOutputTokens: 14336 }),
      new AbortController().signal,
    );
    for await (const chunk of handle.chunks) void chunk;
    expect(captured?.["max_completion_tokens"]).toBe(14336);
    expect(captured && "max_tokens" in captured).toBe(false);
  });

  it("non-OpenAI gateway keeps max_tokens even with reasoning active", async () => {
    let captured: Record<string, unknown> | null = null;
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://vllm-fixture/v1",
      fetchImpl: async (_input, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    } as never);
    const handle = await adapter.stream(makeRequest({ maxOutputTokens: 2048 }), new AbortController().signal);
    for await (const chunk of handle.chunks) void chunk;
    expect(captured?.["max_tokens"]).toBe(2048);
    expect(captured && "max_completion_tokens" in captured).toBe(false);
  });

  it("omitted sampling controls stay off the wire (provider default)", async () => {
    let captured: Record<string, unknown> | null = null;
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async (_input, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    } as never);
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    for await (const chunk of handle.chunks) void chunk;
    expect(captured && "temperature" in captured).toBe(false);
    expect(captured && "top_p" in captured).toBe(false);
  });
});

describe("Stream framing, terminal preservation, and per-stream isolation", () => {
  async function drain(adapter: ChatCompletionsAdapter | ResponsesAdapter): Promise<StreamChunk[]> {
    const out: StreamChunk[] = [];
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    for await (const c of handle.chunks) out.push(c);
    return out;
  }

  it("preserves length finish across [DONE] and parses reasoning tokens in trailing and combined usage", async () => {
    const trailingBody =
      'data: {"choices":[{"index":0,"delta":{"content":"A"},"finish_reason":"length"}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":8,"completion_tokens_details":{"reasoning_tokens":3}}}\n\n' +
      "data: [DONE]\n\n";
    const trailingAdapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(trailingBody, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const trailing = await drain(trailingAdapter);
    expect(trailing.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "length" }]);
    expect(trailing.find((c) => c.kind === "usage")).toEqual({
      kind: "usage",
      usage: { inputTokens: 11, outputTokens: 8, reasoningTokens: 3 },
    });

    const combinedBody =
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":11,"completion_tokens":8,"completion_tokens_details":{"reasoning_tokens":3}}}\n\n' +
      "data: [DONE]\n\n";
    const combinedAdapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(combinedBody, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const combined = await drain(combinedAdapter);
    expect(combined.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "length" }]);
    expect(combined.find((c) => c.kind === "usage")).toEqual({
      kind: "usage",
      usage: { inputTokens: 11, outputTokens: 8, reasoningTokens: 3 },
    });
  });

  it("isolates state across sequential streams on the same adapter instance", async () => {
    const bodies = [
      'data: {"choices":[{"index":0,"delta":{"content":"B"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"C"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ];
    let i = 0;
    const shared = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(bodies[i++]!, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const first = await drain(shared);
    const second = await drain(shared);
    expect(first.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "length" }]);
    expect(second).toEqual([
      { kind: "delta", text: "C" },
      { kind: "finish", reason: "stop" },
    ]);
  });

  it("emits two tool calls delivered in one SSE frame without dropping either or losing tool_calls finish", async () => {
    const body =
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call0","type":"function","function":{"name":"read0","arguments":"{}"}},{"index":1,"id":"call1","type":"function","function":{"name":"read1","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
      "data: [DONE]\n\n";
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const chunks = await drain(adapter);
    expect(chunks.filter((c) => c.kind === "tool_call_delta").map((c) => (c.kind === "tool_call_delta" ? c.callId : ""))).toEqual([
      "call0",
      "call1",
    ]);
    expect(chunks.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "tool_calls" }]);
  });

  it("Responses adapter emits usage once and preserves max_output_tokens incomplete as partial length", async () => {
    const completedBody =
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":11,"output_tokens":8,"output_tokens_details":{"reasoning_tokens":3}}}}\n\n';
    const completedAdapter = new ResponsesAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(completedBody, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const completed = await drain(completedAdapter);
    expect(completed.filter((c) => c.kind === "usage")).toHaveLength(1);
    expect(completed.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "stop" }]);

    const incompleteBody =
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"HALF"}\n\n' +
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n';
    const incompleteAdapter = new ResponsesAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(incompleteBody, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const incomplete = await drain(incompleteAdapter);
    expect(incomplete.find((c) => c.kind === "delta")).toEqual({ kind: "delta", text: "HALF" });
    expect(incomplete.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "length" }]);
  });

  it("buffers pre-ID tool argument fragments by slot until IDs arrive in reverse order", async () => {
    const body =
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"{\\"n\\":"}},{"index":1,"function":{"name":"read","arguments":"{\\"m\\":"}}]}}]}\n\n' +
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"b","function":{"arguments":"2}"}},{"index":0,"id":"a","function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
      "data: [DONE]\n\n";
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const chunks = await drain(adapter);
    const toolDeltas = chunks.filter((c) => c.kind === "tool_call_delta");
    expect(toolDeltas.every((c) => c.kind === "tool_call_delta" && c.callId.length > 0)).toBe(true);
    const collect = (id: string) =>
      toolDeltas
        .filter((c) => c.kind === "tool_call_delta" && c.callId === id)
        .map((c) => (c.kind === "tool_call_delta" ? c.argumentsDelta : ""))
        .join("");
    expect(collect("a")).toBe('{"n":1}');
    expect(collect("b")).toBe('{"m":2}');
  });

  it("ends iteration immediately on [DONE] even when transport stream stays open", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"index":0,"delta":{"content":"X"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
          ),
        );
      },
    });
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://fixture/v1",
      fetchImpl: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    } as never);
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    const seen: StreamChunk[] = [];
    const pump = (async () => {
      for await (const c of handle.chunks) seen.push(c);
      return true;
    })();
    const ended = await Promise.race([pump, new Promise<boolean>((r) => setTimeout(() => r(false), 400))]);
    if (!ended) {
      controller.close();
      await pump;
    }
    expect(ended).toBe(true);
    expect(seen.filter((c) => c.kind === "finish")).toEqual([{ kind: "finish", reason: "length" }]);
  });
});

describe("Hosted provider routing", () => {
  it("uses the Go listing endpoint and keeps session IDs stable per chat and private to Go", async () => {
    const seen: Array<[string, string | null]> = [];
    const baseUrl = "https://opencode.ai/inference/go/openai/v1";
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push([String(input), new Headers(init?.headers).get("x-opencode-session")]);
      if (String(input).endsWith("/models")) return Response.json({ data: [{ id: "test-model" }] });
      return mockFetch(chatSseBody([JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })]))(input, init);
    };
    const catalog = createAdapter("chat_completions", { baseUrl, fetchImpl });
    expect(await catalog.listModels?.()).toEqual(["test-model"]);
    for (const [root, chat] of [[baseUrl, "a"], [baseUrl + "/", "a"], [baseUrl, "b"], [baseUrl + "/other", "a"]] as const) {
      const a = createAdapter("chat_completions", { baseUrl: root, fetchImpl }, chat);
      const h = await a.stream(makeRequest(), new AbortController().signal);
      for await (const chunk of h.chunks) if (chunk.kind === "delta") expect(chunk.text).toBe("ok");
    }
    expect(seen).toEqual([
      ["https://opencode.ai/inference/go/v1/models", null],
      [baseUrl + "/chat/completions", "ses_a"],
      [baseUrl + "/chat/completions", "ses_a"],
      [baseUrl + "/chat/completions", "ses_b"],
      [baseUrl + "/other/chat/completions", null],
    ]);
  });
});
