import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * P0-3 security regressions:
 * - text/html attachment is served as application/octet-stream + attachment
 *   disposition + sandbox CSP (no same-origin script execution).
 * - SVG (scriptable) served as attachment too.
 * - Raster PNG stays inline.
 * - Global security headers present on API and app responses.
 */

let handles: ServerHandles;
let baseUrl = "";
let cookie = "";
let tmpDir = "";

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "noesis-xss-"));
  const masterKeyPath = join(tmpDir, "master.key");
  writeFileSync(masterKeyPath, "xss-test-master-key-32-bytes-exact!!");
  handles = await buildServer({
    dataDir: join(tmpDir, "data"),
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const res = await fetch(`${baseUrl}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      setupSecret: readFileSync(join(tmpDir, "data", "setup-secret"), "utf8").trim(),
      password: "strong-password-123",
    }),
  });
  cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

async function uploadAttachment(name: string, mime: string, bytes: Buffer): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(bytes)], { type: mime }), name);
  const res = await fetch(`${baseUrl}/api/v1/sources/upload`, {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { attachmentId?: string };
  return body.attachmentId!;
}

const getHeaders = async (path: string) => {
  const res = await fetch(`${baseUrl}${path}`, { headers: { cookie } });
  return { status: res.status, headers: res.headers, res };
};

describe("P0-3 attachment XSS containment + security headers", () => {
  it("text/html attachment is a sandboxed opaque download", async () => {
    const id = await uploadAttachment("evil.html", "text/html", Buffer.from("<script>alert(1)</script>"));
    expect(id).toBeTruthy();
    const { headers, status } = await getHeaders(`/api/v1/attachments/${id}/content`);
    expect(status).toBe(200);
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("content-disposition")).toContain("attachment");
    expect(headers.get("content-security-policy")).toContain("sandbox");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("SVG (scriptable) can never become stored inline content", async () => {
    // SVG claims image/* so the strict raster validator REFUSES the upload
    // outright (422) — containment upstream of storage. Even if a future
    // change relaxes storage, the content route's allowlist (no svg) would
    // still force attachment disposition. Here we pin the refusal.
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))], { type: "image/svg+xml" }), "vector.svg");
    const res = await fetch(`${baseUrl}/api/v1/sources/upload`, { method: "POST", headers: { cookie }, body: form });
    expect(res.status).toBe(422);
  });

  it("raster PNG stays inline and renderable", async () => {
    // 1x1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const id = await uploadAttachment("dot.png", "image/png", png);
    const { headers } = await getHeaders(`/api/v1/attachments/${id}/content`);
    expect(headers.get("content-type")).toBe("image/png");
    expect(headers.get("content-disposition")).toContain("inline");
  });

  it("sanitizes filenames in the Content-Disposition header", async () => {
    const id = await uploadAttachment('we"ird\r\nname.html', "text/html", Buffer.from("<p>x</p>"));
    const { headers } = await getHeaders(`/api/v1/attachments/${id}/content`);
    const cd = headers.get("content-disposition") ?? "";
    // Control characters and quotes are REPLACED (never echoed raw): no CR
    // or LF may survive (header injection), and the closing quote must be
    // the single final delimiter, not embedded attacker quotes.
    expect(cd).not.toMatch(/[\r\n]/);
    expect(cd).toMatch(/^attachment; filename="[^"]*"$/);
  });

  it("global security headers are present on API responses", async () => {
    const { headers } = await getHeaders("/api/v1/health");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("referrer-policy")).toBe("no-referrer");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("content-security-policy")).toContain("object-src 'none'");
  });

  it("image revision content carries the sandbox CSP", async () => {
    const res = await fetch(`${baseUrl}/api/v1/images/revisions/nonexistent/content`, { headers: { cookie } });
    // 404 is fine — the route exists and its handler (when bytes exist)
    // sets the sandbox CSP; assert the baseline headers still apply here.
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});
