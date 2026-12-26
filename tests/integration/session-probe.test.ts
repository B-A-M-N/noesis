import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * P0-6 regressions: /api/v1/session probe.
 * - Pre-bootstrap: state "setup" (previously blocked by the auth preHandler
 *   with 401 — the setup branch was dead code).
 * - Bootstrapped, no credentials: 401 signed_out.
 * - Valid session cookie: authenticated.
 * - Valid Bearer npat_ PAT: authenticated (previously ignored — PATs got a
 *   false signed_out even though the preHandler accepted them).
 * - Revoked PAT: 401 signed_out.
 */

let handles: ServerHandles;
let baseUrl = "";
let cookie = "";
let tmpDir = "";
let patToken = "";

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-session-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "session-probe-test-key-32-bytes-ok!!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("P0-6 session probe", () => {
  it("reports setup before bootstrap (preHandler must not intercept)", async () => {
    const res = await fetch(`${baseUrl}/api/v1/session`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { state: string }).state).toBe("setup");
  });

  it("bootstrapped without credentials returns signed_out; with cookie authenticated; with PAT authenticated; revoked PAT signed_out", async () => {
    // Bootstrap.
    const boot = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        setupSecret: readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim(),
        password: "strong-password-123",
      }),
    });
    expect(boot.status).toBe(201);
    const login = await fetch(`${baseUrl}/api/v1/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "strong-password-123" }),
    });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie).toBeTruthy();

    // Bootstrapped, no credentials.
    const anon = await fetch(`${baseUrl}/api/v1/session`);
    expect(anon.status).toBe(401);
    expect(((await anon.json()) as { state: string }).state).toBe("signed_out");

    // Session cookie.
    const withCookie = await fetch(`${baseUrl}/api/v1/session`, { headers: { cookie } });
    expect(withCookie.status).toBe(200);
    expect(((await withCookie.json()) as { state: string }).state).toBe("authenticated");

    // PAT: issue one.
    const issued = await fetch(`${baseUrl}/api/v1/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "probe" }),
    });
    expect(issued.status).toBe(201);
    const issuedBody = (await issued.json()) as { secret?: string };
    patToken = issuedBody.secret ?? "";
    expect(patToken).toContain("npat_");
    const withPat = await fetch(`${baseUrl}/api/v1/session`, { headers: { authorization: `Bearer ${patToken}` } });
    expect(withPat.status).toBe(200);
    expect(((await withPat.json()) as { state: string }).state).toBe("authenticated");

    // Malformed PAT.
    const bad = await fetch(`${baseUrl}/api/v1/session`, { headers: { authorization: "Bearer npat_not-a-real-token" } });
    expect(bad.status).toBe(401);

    // Revoke: find the token id and delete it.
    const listed = (await (await fetch(`${baseUrl}/api/v1/tokens`, { headers: { cookie } })).json()) as { tokens?: Array<{ id: string }> };
    const tokenId = listed.tokens?.[0]?.id;
    if (tokenId) {
      await fetch(`${baseUrl}/api/v1/tokens/${tokenId}`, { method: "DELETE", headers: { cookie } });
      const revoked = await fetch(`${baseUrl}/api/v1/session`, { headers: { authorization: `Bearer ${patToken}` } });
      expect(revoked.status).toBe(401);
    }
  });
});
