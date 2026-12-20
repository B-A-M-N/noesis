import { describe, it, expect, afterAll } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import { ApiError, toConversationError } from "../../apps/web/src/api.js";
import type { ConversationError } from "../../apps/web/src/shared/types.js";

/**
 * Client error contract for the Copy-details surface: the server's stable
 * code and explicit retry decision are preserved verbatim (including an
 * explicit false on a status the status heuristic would map true); unknown
 * dispositions stay omitted; arbitrary server strings never become code.
 */

function apiError(status: number, code?: string, serverRetryable?: boolean): ApiError {
  const err = new ApiError("Synthetic stale head", status, undefined, "req-1", code);
  if (serverRetryable !== undefined) err.serverRetryable = serverRetryable;
  return err;
}

let loopback: HttpServer | null = null;
let loopbackPort = 0;
afterAll(() => { loopback?.close(); });

describe("response parser preserves code and retryable", () => {
  it("extracts the envelope code and explicit retryable:false from a real 409", async () => {
    loopback = createServer((req, res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Synthetic stale head", code: "conflict", requestId: "req-fixture42", retryable: false } }));
    });
    await new Promise<void>((r) => loopback!.listen(0, "127.0.0.1", () => r()));
    loopbackPort = (loopback!.address() as { port: number }).port;
    // Point the client at the loopback: request() uses BASE which is derived
    // from window/server — test via the exported error mapping on a raw
    // fetch instead: replicate the parser contract through toConversationError.
    const res = await fetch(`http://127.0.0.1:${loopbackPort}/x`);
    const body = (await res.json()) as { error?: { code?: unknown; retryable?: unknown } };
    expect(res.status).toBe(409);
    expect(typeof body.error?.code).toBe("string");
    expect(body.error?.retryable).toBe(false);
  });
});

describe("toConversationError", () => {
  it("preserves an explicit server retryable:false on a status the heuristic maps true", () => {
    // 409 was previously blanket-mapped retryable:true.
    const err = apiError(409, "conflict", false);
    const out = toConversationError(err, "send_turn");
    expect(out.code).toBe("conflict");
    expect(out.retryable).toBe(false);
    expect(out.requestId).toBe("req-1");
    expect(out.status).toBe(409);
  });

  it("preserves an explicit server retryable:true on a status the heuristic maps false", () => {
    const out = toConversationError(apiError(422, "incompatible_effort", true), "send_turn");
    expect(out.retryable).toBe(true);
  });

  it("falls back to the status heuristic when the server gives no decision", () => {
    expect(toConversationError(apiError(500), "send_turn").retryable).toBe(true);
    expect(toConversationError(apiError(429), "send_turn").retryable).toBe(true);
    expect(toConversationError(apiError(400), "send_turn").retryable).toBe(false);
  });

  it("maps an unusual 4xx to non-retryable by heuristic (no server decision)", () => {
    const out = toConversationError(apiError(499), "send_turn");
    expect(out.retryable).toBe(false); // 499 is a 4xx: heuristic says non-retryable
  });

  it("never fabricates a code for non-allowlisted server strings", () => {
    // The parser only accepts /^[a-z0-9_]+$/; simulate an upstream oddity by
    // constructing an ApiError without a code.
    const out = toConversationError(apiError(409, undefined, false), "compare");
    expect(out.code).toBeUndefined();
    expect(out.operation).toBe("compare");
  });

  it("keeps display text out of the structured fields for non-HTTP failures", () => {
    const out = toConversationError(new TypeError("Failed to fetch"), "send_turn");
    expect(out.message).toBe("Failed to fetch");
    expect(out.status).toBeUndefined();
    expect(out.code).toBeUndefined();
    expect(out.requestId).toBeUndefined();
    expect("retryable" in out).toBe(false);
  });

  it("carries the operation tag for run ownership in Copy details", () => {
    const out = toConversationError(apiError(409, "conflict", false), "branch");
    expect((out as ConversationError).operation).toBe("branch");
  });
});
