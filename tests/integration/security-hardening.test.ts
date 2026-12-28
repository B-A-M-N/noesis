import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashServicePrincipalToken } from "../../apps/server/src/auth/service-principals.js";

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
let tmpDir: string;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-sec-"));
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
  rmSync(tmpDir, { recursive: true, force: true });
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
      // Unauthenticated requests are rejected by the global preHandler
      // BEFORE any route-level scope check can run, so 401 (not 403) is the
      // pinned outcome; scope drift is covered by the scope-less probe below.
      expect(res.status).toBe(401);
    }
    cookie = saved;
  });

  it("F-2: service-principal bearer tokens cannot manage service principals", async () => {
    const mint = await api("/api/v1/service-principals", {
      method: "POST",
      body: JSON.stringify({ name: "f2-probe", scopes: ["aviarchy:runs:submit"] }),
    });
    expect(mint.status).toBe(201);
    const { token } = (await mint.json()) as { token: string };
    for (const [method, path] of [
      ["GET", "/api/v1/service-principals"],
      ["POST", "/api/v1/service-principals"],
      ["POST", "/api/v1/service-principals/sp_x/revoke"],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: method === "POST" ? JSON.stringify({ name: "x", scopes: ["aviarchy:runs:submit"] }) : undefined,
      });
      expect(res.status).toBe(403);
    }
  });

  it("F-8: every Aviarchy integration route enforces requireScope against a scope-less principal", async () => {
    const token = "nsp_scopeless_regression_probe_token_000000000000";
    let owner = handles.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string } | undefined;
    if (!owner) {
      // Self-sufficient under -t filtering: bootstrap if the F-1 case has not run.
      const setupSecret = readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim();
      const res = await api("/api/v1/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret, password: "strong-password-123" }) });
      expect(res.status).toBe(201);
      owner = handles.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string };
    }
    handles.db
      .prepare(
        "INSERT INTO service_principals (id,name,token_hash,token_prefix,scopes_json,created_by_user_id,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run(
        "sp_scopeless_probe",
        "scopeless-probe",
        hashServicePrincipalToken(token),
        token.slice(0, 14),
        "[]",
        owner.id,
        new Date().toISOString(),
      );

    const routes =
      (handles.app as unknown as { noesisRegisteredRoutes?: Array<{ method: string; url: string }> }).noesisRegisteredRoutes ?? [];
    const integration = routes.filter((r) => r.url.startsWith("/api/v1/integrations/aviarchy/"));
    expect(integration.length).toBeGreaterThanOrEqual(20);

    const seen = new Set<string>();
    for (const route of integration) {
      const key = `${route.method} ${route.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Fastify auto-derives HEAD handlers for GET routes (headers only, no
      // body). The GET entry of the same path already pins the 403 + JSON
      // error contract, so auto-HEAD carries no additional drift signal.
      const method = route.method === "HEAD" ? "GET" : route.method;
      const probeKey = `${method} ${route.url}`;
      if (seen.has(probeKey)) continue;
      seen.add(probeKey);
      const probeUrl = route.url.replace(/:(\w+)/g, "probe_$1");
      const res = await fetch(`${baseUrl}${probeUrl}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: ["POST", "PUT", "PATCH"].includes(method) ? JSON.stringify({}) : undefined,
      });
      expect(res.status, `${key} must reject scope-less principal with 403`).toBe(403);
      // The SSE replay route hijacks the reply only AFTER requireScope
      // passes, so every 403 here carries the structured JSON error body.
      const raw = await res.text();
      let body: { error?: { code?: string } } = {};
      try { body = JSON.parse(raw) as { error?: { code?: string } }; } catch {
        throw new Error(`${key}: 403 without structured JSON error body (got: ${raw.slice(0, 80)})`);
      }
      expect(body.error?.code, `${key} must fail at requireScope`).toBe("insufficient_scope");
    }
  });
});
