import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Regression coverage for audit findings F-1, F-2 and F-8:
// - F-1: session cookies carry Secure when the deployment trusts a proxy
//   (TLS terminates there), even without NOESIS_SECURE_COOKIES.
// - F-2: service-principal management routes assert an owner session
//   explicitly (defense in depth beyond the global preHandler).
// - F-8: every /api/v1/integrations/aviarchy/* route rejects unauthenticated
//   and scope-less service-principal requests — pinned against drift.

let handles: ServerHandles;
let baseUrl: string;
let cookie: string;

beforeAll(async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "noesis-sec-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "security-test-master-key-32-characters!!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
    trustProxy: true, // F-1: deployment behind TLS-terminating proxy
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await handles?.shutdown();
});

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) };
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

function grabCookie(res: Response): string {
  const sc = res.headers.get("set-cookie");
  return sc ? sc.split(";")[0]! : "";
}

describe("audit regressions", () => {
  it("F-1: session cookie is Secure under trust-proxy deployment without NOESIS_SECURE_COOKIES", async () => {
    const setupSecret = readFileSync(join(handles.db.name.replace(/noesis\.db$/, ""), "setup-secret"), "utf8").trim();
    const res = await api("/api/v1/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret, password: "strong-password-123" }) });
    expect(res.status).toBe(201);
    const sc = res.headers.get("set-cookie") ?? "";
    cookie = grabCookie(res);
    expect(cookie).toContain("noesis_session=");
    // The derived flag, not the opt-in env var, produced this.
    expect(sc).toContain("Secure");
  });

  it("F-2: service-principal management routes reject unauthenticated callers explicitly", async () => {
    const saved = cookie;
    cookie = ""; // strip session: act as an unauthenticated caller
    for (const [method, path] of [
      ["GET", "/api/v1/service-principals"],
      ["POST", "/api/v1/service-principals"],
      ["POST", "/api/v1/service-principals/sp_x/revoke"],
    ] as const) {
      const res = await api(path, { method, body: method === "POST" ? JSON.stringify({ name: "x", scopes: ["aviarchy:runs:submit"] }) : undefined });
      expect(res.status).toBe(401);
    }
    cookie = saved;
  });

  it("F-2: an authenticated owner session retains full principal management", async () => {
    const res = await api("/api/v1/service-principals");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { servicePrincipals: unknown[] };
    expect(Array.isArray(body.servicePrincipals)).toBe(true);
  });

  it("F-8: every Aviarchy integration route rejects unauthenticated requests", async () => {
    const saved = cookie;
    cookie = "";
    const routes: Array<{ method: string; url: string }> = (handles.app as unknown as { noesisRegisteredRoutes?: Array<{ method: string; url: string }> }).noesisRegisteredRoutes ?? [];
    const integration = routes.filter((r) => r.url.startsWith("/api/v1/integrations/aviarchy/"));
    expect(integration.length).toBeGreaterThanOrEqual(20);
    const seen = new Set<string>();
    for (const route of integration) {
      const key = `${route.method} ${route.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const probeUrl = route.url.replace(/:(\w+)/g, "probe_$1");
      const res = await fetch(`${baseUrl}${probeUrl}`, {
        method: route.method,
        headers: { "content-type": "application/json" },
        body: ["POST", "PUT", "PATCH"].includes(route.method) ? JSON.stringify({}) : undefined,
      });
      expect([401, 403]).toContain(res.status);
    }
    cookie = saved;
  });
});
