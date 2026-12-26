import type {
  AdapterConfig,
  DispatchRequest,
  ProviderAdapter,
  StreamHandle,
} from "@noesis/contracts";

export interface SseEvent {
  event?: string;
  data: string;
}

/**
 * Incremental SSE parser tolerant of fragmented UTF-8, CRLF, missing trailing
 * newline and multi-line data fields. Yields events only on blank-line
 * boundaries, per the SSE spec.
 */
export class SseParser {
  private buffer = "";
  private decoder = new TextDecoder("utf-8");
  /** A CR seen at the end of the last push, awaiting the next character. */
  private pendingCr = false;

  push(chunk: Uint8Array): SseEvent[] {
    let incoming = this.decoder.decode(chunk, { stream: true });
    if (this.pendingCr) {
      this.pendingCr = false;
      // The previous push ended with a CR that was stripped into
      // pendingCr. Its meaning depends on the NEXT character: "\n" makes
      // it a CRLF terminator (one newline — prepend one "\n" and drop the
      // incoming "\n" so no blank line is fabricated); anything else makes
      // it a lone-CR line terminator (prepend "\n" so the buffered line
      // and the incoming text do not CONCATENATE — "data: a\r" +
      // "data: b" previously became "data: adata: b").
      if (incoming.startsWith("\n")) incoming = "\n" + incoming.slice(1);
      else if (incoming.length > 0) incoming = "\n" + incoming;
      else this.pendingCr = true; // still no next character; stay pending
    }
    this.buffer += incoming;
    return this.consume(false);
  }

  flush(): SseEvent[] {
    // Decoder bytes come FIRST: consuming before decode() split an
    // incomplete trailing UTF-8 sequence into a phantom event.
    const tail = this.decoder.decode();
    if (this.pendingCr) {
      this.pendingCr = false;
      // EOF settles the pending CR as a line terminator.
      this.buffer += tail.startsWith("\n") ? "\n" + tail.slice(1) : "\n" + tail;
    } else if (tail) {
      this.buffer += tail;
    }
    return this.consume(true);
  }

  /**
   * Extract complete events from `buffer`. Normalizes CRLF and lone CR to LF,
   * but a CR at the buffer tail is left pending until the next push confirms
   * whether an LF follows — otherwise a `\r\n\r\n` boundary split across
   * chunks would be split into a phantom event + a dropped newline.
   */
  private consume(atEof: boolean): SseEvent[] {
    const out: SseEvent[] = [];
    let text = this.buffer;
    // Resolve the pending CR from the previous push with the first character
    // now available.
    if (this.pendingCr) {
      if (text.length === 0 && !atEof) return out;
      if (text.length === 0) {
        // EOF: settle the lone CR once.
        text = "\n";
      }
      // Otherwise the buffer content is a complete line awaiting its
      // terminator; the incoming characters (including a leading LF) join it
      // naturally. Prepending here would fabricate a blank line.
      this.pendingCr = false;
    }
    this.buffer = "";
    let idx: number;
    let start = 0;
    let blockStart = 0;
    while ((idx = text.indexOf("\n", start)) !== -1) {
      const lineEnd = idx;
      // Normalize a following CR as part of this newline (CRLF), then require
      // a blank line to delimit the event.
      let next = lineEnd + 1;
      if (text[next] === "\r") next += 1;
      // A blank line: "\n", optional "\r", then "\n".
      if (text[next] === "\n") {
        let raw = text.slice(blockStart, lineEnd);
        // The newline terminator was CRLF; the CR belongs to it, not the data.
        if (raw.endsWith("\r")) raw = raw.slice(0, -1);
        const evt = this.parseEvent(raw);
        if (evt) out.push(evt);
        start = next + 1;
        blockStart = start;
      } else {
        start = next;
      }
    }
    const rest = text.slice(blockStart);
    // A trailing CR at the buffer tail stays pending unless we are at EOF.
    if (!atEof && rest.endsWith("\r")) {
      this.pendingCr = true;
      this.buffer = rest.slice(0, -1);
    } else {
      this.buffer = rest;
    }
    if (atEof && rest.trim().length > 0) {
      const evt = this.parseEvent(rest);
      if (evt) out.push(evt);
    }
    return out;
  }

  private parseEvent(raw: string): SseEvent | null {
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of raw.split("\n")) {
      // A CR at the end of a field line belongs to the CRLF terminator,
      // not to the field value.
      const fieldLine = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (fieldLine.startsWith(":")) continue; // comment
      const colon = fieldLine.indexOf(":");
      let field: string;
      let value: string;
      if (colon === -1) {
        field = fieldLine;
        value = "";
      } else {
        field = fieldLine.slice(0, colon);
        value = fieldLine.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
      }
      if (field === "event") event = value;
      else if (field === "data") dataLines.push(value);
    }
    if (dataLines.length === 0 && !event) return null;
    return { event, data: dataLines.join("\n") };
  }
}

export function jsonSafeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function readJsonBody(res: Response): Promise<unknown> {
  const text = await res.text();
  return jsonSafeParse(text);
}

export function truncateForLog(text: string, max = 400): string {
  return text.length <= max ? text : text.slice(0, max) + "…";
}

/** Common adapter scaffolding: dispatch and stream normalization. */
export abstract class BaseAdapter implements ProviderAdapter {
  abstract readonly id: string;
  protected readonly config: AdapterConfig;

  constructor(config: AdapterConfig) {
    this.config = config;
  }

  protected fetchImpl(): typeof fetch {
    return this.config.fetchImpl ?? fetch;
  }

  abstract stream(request: DispatchRequest, signal: AbortSignal): Promise<StreamHandle>;
  abstract listModels?(): Promise<string[]>;

  protected authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...this.config.headers,
    };
    if (this.config.apiKey) headers["authorization"] = `Bearer ${this.config.apiKey}`;
    return headers;
  }
}
