import { describe, it, expect } from "vitest";
import { SseParser } from "../../packages/providers/src/sse.js";

/** Round-33 regressions: CR split across pushes must not concatenate
 * adjacent SSE lines, and flush() must decode trailing UTF-8 first. */
describe("SseParser split-boundary regressions", () => {
  it("chunk ending in lone \\r followed by another chunk yields two separate events, not concatenated data", () => {
    const parser = new SseParser();
    const enc = new TextEncoder();
    const first = parser.push(enc.encode("event: message\ndata: a\r"));
    expect(first).toEqual([]); // CR pending; nothing complete yet
    const second = parser.push(enc.encode("\ndata: b\r\n\r\n"));
    // "data: a" line was terminated by the lone CR; "data: b" starts a NEW
    // line of the SAME event (they are adjacent lines, not one blob).
    const all = [...first, ...second];
    expect(all.length).toBe(1);
    expect(all[0]!.data).toBe("a\nb");
  });

  it("CR followed by LF across pushes is a single CRLF (no phantom blank line)", () => {
    const parser = new SseParser();
    const enc = new TextEncoder();
    parser.push(enc.encode("data: hello\r"));
    const events = parser.push(enc.encode("\n\n"));
    expect(events.length).toBe(1);
    expect(events[0]!.data).toBe("hello");
  });

  it("flush() decodes a split multi-byte UTF-8 character into the same event", () => {
    const parser = new SseParser();
    const enc = new TextEncoder();
    // "héllo" — the é splits across the chunk boundary.
    const bytes = enc.encode("data: héllo\r\n\r\n");
    // First push ends ON the lead byte: the streaming decoder holds the
    // incomplete 0xc3 sequence internally, so push() emits no event yet.
    // flush() must decode the held bytes into the SAME event — previously
    // consume() ran before the decoder tail was appended, splitting the
    // trailing "llo\r\n\r\n" into a phantom second event.
    const splitAt = bytes.indexOf(0xc3) + 1;
    const first = parser.push(bytes.slice(0, splitAt));
    const second = parser.push(bytes.slice(splitAt));
    const atEof = parser.flush();
    // Exactly ONE event, fully decoded: no 'h\ufffd' split, no phantom.
    const all = [...first, ...second, ...atEof];
    expect(all.length).toBe(1);
    expect(all[0]!.data).toBe("héllo");
  });

  it("EOF settles a pending CR as a line terminator", () => {
    const parser = new SseParser();
    const enc = new TextEncoder();
    parser.push(enc.encode("data: tail\r"));
    const events = parser.flush();
    expect(events.length).toBe(1);
    expect(events[0]!.data).toBe("tail");
  });
});
