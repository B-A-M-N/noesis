/**
 * §behavioral: provider-serialization wire tests — the SAME frozen policy
 * text must reach every adapter's outbound request in its native
 * system-message format (review test table: "Provider serialization").
 *
 * No adapter gets a behavioral-policy API field: the policy rides the common
 * PortableMessage system text, and these tests prove each serializer
 * preserves it on the wire. Capturing fetch stubs; no network, no model.
 */
import { describe, it, expect } from "vitest";
import { createAdapter } from "@noesis/providers";
import { compileBehavioralPolicy } from "@noesis/runtime";
import type { DispatchRequest, EffortSelection, ProviderAdapter } from "@noesis/contracts";

const POLICY = compileBehavioralPolicy({ profileId: "evidence_first", explicitlySelected: true }).text;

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

function baseRequest(): DispatchRequest {
  return {
    model: "test-model",
    messages: [
      { role: "system", parts: [{ kind: "text", text: `Base system.\n\n${POLICY}` }] },
      { role: "user", parts: [{ kind: "text", text: "Hello" }] },
    ],
    tools: [],
    effortSelection,
    detail: "adaptive",
    maxOutputTokens: 2048,
  };
}

async function drain(adapter: ProviderAdapter, req: DispatchRequest): Promise<void> {
  const handle = await adapter.stream(req, new AbortController().signal);
  for await (const _ of handle.chunks) void _;
}

function collectedBody(init: RequestInit | undefined): unknown {
  return JSON.parse(String(init?.body ?? "{}"));
}

describe("behavioral policy provider serialization", () => {
  it("chat-completions adapter transmits the policy in the system message", async () => {
    let captured: unknown;
    const adapter = createAdapter("chat_completions", {
      baseUrl: "http://capture.test/v1",
      apiKey: "k",
      fetchImpl: async (_url, init) => {
        captured = collectedBody(init);
        return new Response(
          `data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    await drain(adapter, baseRequest());
    const body = captured as { messages?: Array<{ role: string; content: string }> };
    const system = (body.messages ?? []).find((m) => m.role === "system");
    expect(system?.content).toContain("Base system.");
    expect(system?.content).toContain(POLICY);
  });

  it("responses adapter transmits the policy in the system input item", async () => {
    let captured: unknown;
    const adapter = createAdapter("responses", {
      baseUrl: "http://capture.test/v1",
      apiKey: "k",
      fetchImpl: async (_url, init) => {
        captured = collectedBody(init);
        return new Response(
          `event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","output":[]}}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    await drain(adapter, baseRequest());
    const body = captured as { input?: Array<{ type?: string; role?: string; content?: string }> };
    // Responses adapter (src/responses.ts:24-25): system text rides as an
    // input item with role "system" — NOT an `instructions` field.
    const systemItem = (body.input ?? []).find((i) => i.role === "system");
    expect(systemItem?.content).toContain("Base system.");
    expect(systemItem?.content).toContain(POLICY);
  });

  it("anthropic-messages adapter transmits the policy in the system block", async () => {
    let captured: unknown;
    const adapter = createAdapter("anthropic_messages", {
      baseUrl: "http://capture.test/v1",
      apiKey: "k",
      fetchImpl: async (_url, init) => {
        captured = collectedBody(init);
        return new Response(
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    await drain(adapter, baseRequest());
    const body = captured as { system?: Array<{ type: string; text: string }> };
    // Anthropic adapter (src/anthropic-messages.ts:115): top-level `system`
    // content blocks (prompt-caching breakpoint on the last one). The
    // PortableMessage system text lands inside the block's `text`.
    expect(Array.isArray(body.system)).toBe(true);
    const systemText = (body.system ?? []).map((b) => b.text).join("\n\n");
    expect(systemText).toContain("Base system.");
    expect(systemText).toContain(POLICY);
  });
});
