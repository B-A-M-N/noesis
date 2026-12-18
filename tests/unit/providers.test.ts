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

it("scopes Noesis identity to both gateway paths for discovery and inference", async () => {
  for (const path of ["v1", "staging/v1", "other/v1"]) {
    const baseUrl = "http://127.0.0.1:18769/" + path;
    const seen: string[] = [];
    const adapter = createAdapter("chat_completions", { baseUrl, fetchImpl: async (input, init) => {
      seen.push(String(input));
      const local = path !== "other/v1";
      expect(new Headers(init?.headers).get("X-Locus-Local-Client")).toBe(local ? "noesis" : null);
      if (local) expect(init?.redirect).toBe("error");
      return init?.method === "POST"
        ? new Response("data: [DONE]\\n\\n", { headers: { "content-type": "text/event-stream" } })
        : Response.json({ data: [{ id: "local:8b" }] });
    } });
    expect(await adapter.listModels?.()).toEqual(["local:8b"]);
    const stream = await adapter.stream(makeRequest({ model: "local:8b" }), new AbortController().signal);
    for await (const chunk of stream.chunks) void chunk;
    expect(seen).toEqual([baseUrl + "/models", baseUrl + "/chat/completions"]);
  }
});
