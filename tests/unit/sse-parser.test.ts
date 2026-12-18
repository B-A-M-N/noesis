import { describe, it, expect } from "vitest";
import { SseParser } from "@noesis/providers";

function encode(chunks: string[]): Uint8Array[] {
  const enc = new TextEncoder();
  return chunks.map((c) => enc.encode(c));
}

describe("SseParser", () => {
  it("parses a complete event", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["data: hello\n\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toBe("hello");
  });

  it("handles fragmented UTF-8 across chunks", () => {
    const parser = new SseParser();
    const full = "data: café\n\n";
    const bytes = new TextEncoder().encode(full);
    // Split mid-character (café = 6 bytes, é is 2 bytes)
    const part1 = bytes.slice(0, 10);
    const part2 = bytes.slice(10);
    const e1 = parser.push(part1);
    const e2 = parser.push(part2);
    const all = [...e1, ...e2];
    expect(all).toHaveLength(1);
    expect(all[0]!.data).toBe("café");
  });

  it("handles CRLF line endings", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["data: hello\r\n\r\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toBe("hello");
  });

  it("handles multiple events in one chunk", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["data: one\n\ndata: two\n\n"])[0]!);
    expect(events).toHaveLength(2);
    expect(events[0]!.data).toBe("one");
    expect(events[1]!.data).toBe("two");
  });

  it("handles event field", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["event: message\ndata: payload\n\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toBe("message");
    expect(events[0]!.data).toBe("payload");
  });

  it("handles multi-line data", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["data: line1\ndata: line2\n\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toBe("line1\nline2");
  });

  it("ignores comment lines", () => {
    const parser = new SseParser();
    const events = parser.push(encode([": comment\ndata: real\n\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toBe("real");
  });

  it("flushes remaining buffer", () => {
    const parser = new SseParser();
    parser.push(encode(["data: trailing\n\n"])[0]!);
    const flushed = parser.flush();
    // The trailing event was already emitted; flush should be empty.
    expect(flushed).toHaveLength(0);
  });

  it("handles empty data field", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["data: \n\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toBe("");
  });

  it("handles [DONE] sentinel as data", () => {
    const parser = new SseParser();
    const events = parser.push(encode(["data: [DONE]\n\n"])[0]!);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toBe("[DONE]");
  });
});
