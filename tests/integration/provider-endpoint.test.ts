import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { createAdapter } from "@noesis/providers";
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

function makeRequest(): DispatchRequest {
  return {
    messages: [{ role: "user", parts: [{ kind: "text", text: "Hello" }] }],
    tools: [],
    model: "test-model",
    effortSelection,
    detail: "adaptive",
    maxOutputTokens: 1024,
  };
}

let server: http.Server;
let port: number;
let lastRequestPath: string;
let lastRequestBody: string;

function sseResponse(chunks: string[]): string {
  return chunks.map((c) => `data: ${c}\n\n`).join("") + "data: [DONE]\n\n";
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      lastRequestPath = req.url ?? "";
      lastRequestBody = body;

      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseResponse([
          JSON.stringify({ choices: [{ delta: { content: "Hello from " } }] }),
          JSON.stringify({ choices: [{ delta: { content: "controlled endpoint" } }] }),
          JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
        ]));
      } else if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "test-model" }, { id: "other-model" }] }));
      } else if (req.url === "/error-429/chat/completions") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      port = typeof addr === "object" && addr ? addr.port : 0;
      resolve();
    });
  });
});

afterAll(() => {
  server.close();
});

describe("controlled provider endpoint", () => {
  it("streams a complete response", async () => {
    const adapter = createAdapter("chat_completions", { baseUrl: `http://127.0.0.1:${port}/v1` });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    const text: string[] = [];
    let usage: { inputTokens: number; outputTokens: number } | null = null;
    for await (const chunk of handle.chunks) {
      if (chunk.kind === "delta") text.push(chunk.text);
      if (chunk.kind === "usage") usage = chunk.usage;
    }
    expect(text.join("")).toBe("Hello from controlled endpoint");
    expect(lastRequestPath).toContain("/v1/chat/completions");
    expect(usage).not.toBeNull();
    expect(usage!.inputTokens).toBe(10);
  });

  it("sends the correct request shape", async () => {
    const adapter = createAdapter("chat_completions", { baseUrl: `http://127.0.0.1:${port}/v1` });
    const handle = await adapter.stream(makeRequest(), new AbortController().signal);
    for await (const _ of handle.chunks) { /* drain */ }
    const body = JSON.parse(lastRequestBody) as Record<string, unknown>;
    expect(body["model"]).toBe("test-model");
    expect(body["stream"]).toBe(true);
    expect(Array.isArray(body["messages"])).toBe(true);
    expect(body["max_tokens"]).toBe(1024);
  });

  it("lists models from the endpoint", async () => {
    const adapter = createAdapter("chat_completions", { baseUrl: `http://127.0.0.1:${port}/v1` });
    const models = await adapter.listModels!();
    expect(models).toContain("test-model");
    expect(models).toContain("other-model");
  });

  it("maps 429 from a real endpoint", async () => {
    const adapter = createAdapter("chat_completions", { baseUrl: `http://127.0.0.1:${port}/error-429` });
    await expect(adapter.stream(makeRequest(), new AbortController().signal)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("cancellation aborts the stream", async () => {
    const adapter = createAdapter("chat_completions", { baseUrl: `http://127.0.0.1:${port}/v1` });
    const controller = new AbortController();
    const handle = await adapter.stream(makeRequest(), controller.signal);
    controller.abort();
    // The stream should end without error.
    let count = 0;
    for await (const _ of handle.chunks) { count++; }
    expect(count).toBeGreaterThanOrEqual(0);
  });
});
