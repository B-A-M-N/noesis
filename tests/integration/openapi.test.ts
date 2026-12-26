import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { openApiDocument } from "../../apps/server/src/routes/openapi.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Route-coverage contract (audit P2 §api-docs): every registered API route
 * must appear in the OpenAPI document. A new endpoint without a spec entry
 * fails here — the spec cannot silently rot. */

let handles: ServerHandles;

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-openapi-"));
  writeFileSync(join(tmpDir, "master.key"), "openapi-test-master-key-32-characters");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath: join(tmpDir, "master.key"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
});

afterAll(async () => {
  await handles?.app.close();
});

describe("OpenAPI route coverage", () => {
  it("serves the document unauthenticated", async () => {
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const address = handles.app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/openapi.json`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).length).toBeGreaterThan(40);
  });

  it("covers every registered /api/v1 route", () => {
    const doc = openApiDocument();
    const documented = new Set(Object.keys(doc.paths as Record<string, unknown>));
    // Fastify 5 exposes no enumerable router table. Real capture: the
    // server records every route through the `onRoute` hook — the previous
    // `.router?.routes` probe was always undefined here, collapsing this
    // test to 4 hardcoded paths (a placebo).
    const registered = (handles.app as unknown as { noesisRegisteredRoutes?: Array<{ method: string; url: string }> }).noesisRegisteredRoutes ?? [];
    expect(registered.length).toBeGreaterThan(50);
    const missing: string[] = [];
    for (const r of registered) {
      if (!r.url.startsWith("/api/v1/")) continue;
      if (r.method === "OPTIONS" || r.method === "HEAD") continue;
      // The description endpoint describes itself — skip it.
      if (r.url === "/api/v1/openapi.json") continue;
      const template = r.url.replace(/:(\w+)/g, "{$1}");
      const pathKey = template.replace(/\/\{(GET|POST|PUT|PATCH|DELETE)\}/g, "");
      // Method-level: a path existing with only OTHER methods must count
      // as missing — path-only checking let undocumented verbs through.
      const pathObj = (doc.paths as Record<string, Record<string, unknown>>)[pathKey];
      if (!pathObj || !(r.method.toLowerCase() in pathObj)) missing.push(`${r.method} ${r.url}`);
    }
    expect(missing).toEqual([]);
  });
});
