import { describe, it, expect } from "vitest";
import { estimateMessagesTokens } from "@noesis/runtime";
import type { PortableMessage } from "@noesis/contracts";

describe("estimateMessagesTokens (audit Edit 0.3)", () => {
  it("counts a large base64 image at the fixed vision estimate, not its byte length", () => {
    // 2 MB of base64: the old JSON.stringify path estimated ~675,000 tokens.
    const twoMbBase64 = "A".repeat(2 * 1024 * 1024);
    const messages: PortableMessage[] = [
      { role: "user", parts: [{ kind: "image", data: twoMbBase64, mediaType: "image/png" }] },
    ];
    const estimate = estimateMessagesTokens(messages);
    expect(estimate).toBeGreaterThanOrEqual(1200);
    expect(estimate).toBeLessThan(2000);
    expect(estimate).toBeLessThan(675_000);
  });

  it("sums text, tool calls, and tool results with role overhead", () => {
    const messages: PortableMessage[] = [
      { role: "user", parts: [{ kind: "text", text: "x".repeat(400) }] }, // 100 tokens + 4
      {
        role: "assistant",
        parts: [{ kind: "tool_call", id: "call_1", name: "lookup", arguments: { q: "y".repeat(40) } }],
      },
      { role: "tool", parts: [{ kind: "tool_result", callId: "call_1", content: "z".repeat(200), isError: false }] },
    ];
    const estimate = estimateMessagesTokens(messages);
    // text 100 + call ~10+1+16 + result 50+12 + role overhead 12
    expect(estimate).toBeGreaterThanOrEqual(180);
    expect(estimate).toBeLessThan(220);
  });

  it("includes tool definitions when provided", () => {
    const messages: PortableMessage[] = [{ role: "user", parts: [{ kind: "text", text: "hi" }] }];
    const without = estimateMessagesTokens(messages);
    const withTools = estimateMessagesTokens(messages, [
      { name: "search", description: "d".repeat(200), inputSchema: { type: "object", properties: {} } },
    ]);
    expect(withTools).toBeGreaterThan(without);
  });
});
