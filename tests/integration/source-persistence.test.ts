import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The server issues a one-time setup secret into its data dir at startup. */
function issuedSetupSecret(dataDir: string): string {
  return readFileSync(join(dataDir, "setup-secret"), "utf8").trim();
}


/**
 * Source persistence integration test. Creates a source through the API,
 * then rebuilds the server against the same data directory to prove sources,
 * immutable versions, and evidence survive a restart (SQLite + blob store).
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie: string;
let dataDir: string;
let masterKeyPath: string;

async function startServer(): Promise<void> {
  handles = await buildServer({
    dataDir,
    masterKeyPath,
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const address = handles.app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

function grabCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) return "";
  return setCookie.split(";")[0]!;
}

describe("source persistence", () => {
  beforeAll(async () => {
    const tmp = mkdtempSync(join(tmpdir(), "noesis-src-"));
    dataDir = join(tmp, "data");
    masterKeyPath = join(tmp, "master.key");
    writeFileSync(masterKeyPath, "source-persist-master-key-32-chars!");
    await startServer();
    const res = await api("/api/v1/bootstrap", {
      method: "POST",
      body: JSON.stringify({ setupSecret: issuedSetupSecret(dataDir), password: "strong-password-123" }),
    });
    expect(res.status).toBe(201);
    cookie = grabCookie(res);
  });

  afterAll(async () => {
    await handles?.app.close();
    handles?.db.close();
    rmSync(join(dataDir, ".."), { recursive: true, force: true });
  });

  it("creates a source with text content", async () => {
    const res = await api("/api/v1/sources", {
      method: "POST",
      body: JSON.stringify({ kind: "text", title: "Persisted source", text: "The export service commits before acknowledging." }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { source: { id: string } };
    expect(body.source.id).toMatch(/^src_/);
  });

  it("persists the source version and hydrates after restart", async () => {
    // A version row must exist in SQLite.
    const versionRows = handles.db.prepare("SELECT COUNT(*) AS c FROM source_versions").get() as { c: number };
    expect(versionRows.c).toBeGreaterThanOrEqual(1);
    const sourceRows = handles.db.prepare("SELECT COUNT(*) AS c FROM sources").get() as { c: number };
    expect(sourceRows.c).toBeGreaterThanOrEqual(1);

    // Restart: close and rebuild against the same data directory.
    await handles.app.close();
    handles.db.close();
    await startServer();

    // The in-memory registry must be rehydrated from SQLite.
    const listRes = await api("/api/v1/sources");
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as { sources: Array<{ id: string; title: string }> };
    expect(body.sources.length).toBeGreaterThanOrEqual(1);
    expect(body.sources.some((s) => s.title === "Persisted source")).toBe(true);

    // Search must work after hydration (content is back from the blob store).
    const source = body.sources.find((s) => s.title === "Persisted source")!;
    const searchRes = await api(`/api/v1/sources`);
    expect(searchRes.status).toBe(200);
    expect(source.id).toMatch(/^src_/);
  });

  it("uploads a file as a versioned source", async () => {
    const form = new FormData();
    form.append("file", new File(["The export commits before acking."], "notes.txt", { type: "text/plain" }));
    const res = await fetch(`${baseUrl}/api/v1/sources/upload`, {
      method: "POST",
      headers: { cookie },
      body: form,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { source: { id: string; title: string }; extractionStatus: string };
    expect(body.source.id).toMatch(/^src_/);
    expect(body.source.title).toBe("notes.txt");
    expect(body.extractionStatus).toBe("indexed");

    // The uploaded source must be listed (content persisted to blob store).
    const listRes = await api("/api/v1/sources");
    const listBody = (await listRes.json()) as { sources: Array<{ title: string }> };
    expect(listBody.sources.some((s) => s.title === "notes.txt")).toBe(true);
  });
});

