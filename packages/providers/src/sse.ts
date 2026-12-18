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

  push(chunk: Uint8Array): SseEvent[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const out: SseEvent[] = [];
    let idx: number;
    // Normalize CRLF and lone CR to LF for field parsing.
    const text = this.buffer.replace(/\r\n?/g, "\n");
    this.buffer = "";
    let start = 0;
    while ((idx = text.indexOf("\n\n", start)) !== -1) {
      const raw = text.slice(start, idx);
      start = idx + 2;
      const evt = this.parseEvent(raw);
      if (evt) out.push(evt);
    }
    this.buffer = text.slice(start);
    return out;
  }

  flush(): SseEvent[] {
    const out: SseEvent[] = [];
    const rest = this.buffer.replace(/\r\n?/g, "\n");
    this.buffer = "";
    if (rest.trim().length > 0) {
      const evt = this.parseEvent(rest);
      if (evt) out.push(evt);
    }
    // Flush any decoder-held bytes.
    const tail = this.decoder.decode();
    if (tail) {
      const evt = this.parseEvent(tail);
      if (evt) out.push(evt);
    }
    return out;
  }

  private parseEvent(raw: string): SseEvent | null {
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith(":")) continue; // comment
      const colon = line.indexOf(":");
      let field: string;
      let value: string;
      if (colon === -1) {
        field = line;
        value = "";
      } else {
        field = line.slice(0, colon);
        value = line.slice(colon + 1);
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
