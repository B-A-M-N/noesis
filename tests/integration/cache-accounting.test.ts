import { describe, it, expect } from "vitest";
import { ChatCompletionsAdapter } from "../../packages/providers/src/chat-completions.js";
import { ResponsesAdapter } from "../../packages/providers/src/responses.js";
import { AnthropicMessagesAdapter } from "../../packages/providers/src/anthropic-messages.js";
import type { DispatchRequest, StreamChunk } from "@noesis/contracts";
import { computeCost, parsePricing } from "../../apps/server/src/runs/pricing.js";
import { ToolResultCache, isReadOnlyHint, canonicalArgsKey } from "../../apps/server/src/runs/tool-cache.js";

/**
 * Cache-aware accounting regression tests (cost workstream §1): synthetic
 * provider usage frames carrying cached-token fields must surface in the
 * emitted usage chunk for all three adapters, and computeCost must price
 * the cached/uncached/cache-write buckets separately.
 */

function makeRequest(): DispatchRequest {
  return {
    messages: [{ role: "user", parts: [{ kind: "text", text: "hello" }] }],
    tools: [],
    model: "test-model",
    effortSelection: {
      requested: "auto",
      effective: null,
      wire: null,
      explanation: "",
      capabilityKind: "none",
      fixedModel: false,
      incompatible: null,
      responseTokens: 100,
      reasoningTokens: null,
    },
    detail: "standard",
    maxOutputTokens: 100,
  };
}

async function collect(handle: { chunks: AsyncIterable<StreamChunk> }): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of handle.chunks) out.push(chunk);
  return out;
}

function sseResponse(events: string[]): Response {
  const body = events.map((e) => `data: ${e}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("cache token accounting across adapters", () => {
  it("Chat Completions parses prompt_tokens_details.cached_tokens", async () => {
    const adapter = new ChatCompletionsAdapter({
      baseUrl: "http://localhost:0",
      apiKey: "k",
      fetchImpl: async () =>
        sseResponse([
          JSON.stringify({
            choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 4096,
              completion_tokens: 32,
              prompt_tokens_details: { cached_tokens: 3072 },
              completion_tokens_details: { reasoning_tokens: 8 },
            },
          }),
        ]),
    } as never);
    const chunks = await collect(await adapter.stream(makeRequest(), new AbortController().signal));
    const usage = chunks.find((c) => c.kind === "usage");
    expect(usage && usage.kind === "usage").toBe(true);
    if (usage?.kind === "usage") {
      expect(usage.usage.inputTokens).toBe(4096);
      expect(usage.usage.cachedInputTokens).toBe(3072);
      expect(usage.usage.reasoningTokens).toBe(8);
    }
  });

  it("Responses parses input_tokens_details.cached_tokens", async () => {
    const adapter = new ResponsesAdapter({
      baseUrl: "http://localhost:0",
      apiKey: "k",
      fetchImpl: async () =>
        sseResponse([
          JSON.stringify({
            type: "response.completed",
            response: {
              usage: {
                input_tokens: 4096,
                output_tokens: 16,
                input_tokens_details: { cached_tokens: 3072 },
                output_tokens_details: { reasoning_tokens: 4 },
              },
            },
          }),
        ]),
    } as never);
    const chunks = await collect(await adapter.stream(makeRequest(), new AbortController().signal));
    const usage = chunks.find((c) => c.kind === "usage");
    if (usage?.kind === "usage") {
      expect(usage.usage.inputTokens).toBe(4096);
      expect(usage.usage.cachedInputTokens).toBe(3072);
    } else {
      expect.unreachable("usage chunk missing");
    }
  });

  it("Anthropic parses cache_read_input_tokens and cache_creation_input_tokens", async () => {
    const adapter = new AnthropicMessagesAdapter({
      baseUrl: "http://localhost:0",
      apiKey: "k",
      fetchImpl: async () =>
        sseResponse([
          JSON.stringify({
            type: "message_start",
            message: {
              usage: { input_tokens: 4096, output_tokens: 1, cache_read_input_tokens: 3072, cache_creation_input_tokens: 512 },
            },
          }),
          JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 512 } }),
          JSON.stringify({ type: "message_stop" }),
        ]),
    } as never);
    const chunks = await collect(await adapter.stream(makeRequest(), new AbortController().signal));
    const usage = chunks.find((c) => c.kind === "usage");
    if (usage?.kind === "usage") {
      expect(usage.usage.inputTokens).toBe(4096);
      expect(usage.usage.cachedInputTokens).toBe(3072);
      expect(usage.usage.cacheWriteInputTokens).toBe(512);
    } else {
      expect.unreachable("usage chunk missing");
    }
  });

  it("computeCost prices cached input at the read rate and counts savings", () => {
    const pricing = parsePricing(
      JSON.stringify({ inputPerMillion: 3_000_000, outputPerMillion: 15_000_000, currency: "USD", priceVersion: "v1" }),
    );
    expect(pricing).not.toBeNull();
    // 4096 input, 3072 cached → plain 1024 at full price + 3072 at 10%.
    const cost = computeCost(pricing, { inputTokens: 4096, outputTokens: 100, cachedInputTokens: 3072 });
    expect(cost).not.toBeNull();
    if (!cost) return;
    // Integer subunits: plain 1024×3 = 3072; cached 3072×0.3 = 921.6; output 100×15 = 1500.
    expect(cost.amount).toBe(3072 + 922 + 1500);
    // savings = 3072 * 0.9 = 2764.8 → 2765
    expect(cost.cachedSavingsInputTokens).toBe(2765);
  });

  it("computeCost prices Anthropic cache writes at the write rate", () => {
    const pricing = parsePricing(
      JSON.stringify({ inputPerMillion: 3_000_000, outputPerMillion: 15_000_000, currency: "USD", priceVersion: "v1" }),
    );
    // 4096 input = 3072 read + 512 write + 512 plain.
    const cost = computeCost(pricing, { inputTokens: 4096, outputTokens: 0, cachedInputTokens: 3072, cacheWriteInputTokens: 512 });
    if (!cost) return expect(cost).not.toBeNull();
    const expected =
      Math.round(
        (512 / 1e6) * 3_000_000 + // plain 512
          (3072 / 1e6) * 300_000 + // read at 10%
          (512 / 1e6) * 3_750_000, // write at 125%
      );
    expect(cost.amount).toBe(expected);
  });

  it("computeCost returns null without pricing — never invents a price", () => {
    expect(computeCost(null, { inputTokens: 100, outputTokens: 10 })).toBeNull();
    expect(parsePricing("not json")).toBeNull();
    expect(parsePricing(JSON.stringify({ inputPerMillion: 1 }))).toBeNull(); // missing currency
  });

  it("ToolResultCache dedupes identical concurrent reads and never caches errors", async () => {
    const cache = new ToolResultCache();
    expect(isReadOnlyHint({ readOnlyHint: true })).toBe(true);
    expect(isReadOnlyHint({})).toBe(false);
    const key = canonicalArgsKey({ path: "/x" });
    let calls = 0;
    const run = async () => {
      calls++;
      return { content: "result", structuredContent: null, isError: false };
    };
    const [a, b] = await Promise.all([cache.dedupe("u1", "srv", "tool", key, run), cache.dedupe("u1", "srv", "tool", key, run)]);
    expect(calls).toBe(1);
    expect(a.content).toBe("result");
    expect(b.content).toBe("result");
    // Different user: no cross-scope reuse.
    await cache.dedupe("u2", "srv", "tool", key, run);
    expect(calls).toBe(2);
    // Errors are never cached — a direct set() with isError is rejected too.
    const errKey = canonicalArgsKey({ path: "/err" });
    cache.set("u1", "srv", "tool", errKey, { content: "boom", structuredContent: null, isError: true });
    expect(cache.get("u1", "srv", "tool", errKey)).toBeNull();
    // And a run() returning an error result is not stored.
    let errCalls = 0;
    await cache.dedupe("u1", "srv", "tool", errKey, async () => {
      errCalls++;
      return { content: "boom", structuredContent: null, isError: true };
    });
    expect(errCalls).toBe(1);
    expect(cache.get("u1", "srv", "tool", errKey)).toBeNull();
    // A retry after the error executes again (the error was not cached).
    await cache.dedupe("u1", "srv", "tool", errKey, async () => ({ content: "ok", structuredContent: null, isError: false }));
    expect(cache.get("u1", "srv", "tool", errKey)?.content).toBe("ok");
  });
});
