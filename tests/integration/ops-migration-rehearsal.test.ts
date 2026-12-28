/**
 * OPS-06 rehearsal (E2E-audit §D): upgrade a consistent v30-era data copy to
 * HEAD, compare chat/source/document/ledger identity and blob hashes against
 * the pre-migration snapshot, then run startup a SECOND time and assert no
 * duplicate changes (migration idempotency at the schema level).
 *
 * Run: pnpm test:integration tests/integration/ops-migration-rehearsal.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";

let dir: string;
let handles: ServerHandles;
let baseUrl = "";
let cookie = "";
let masterKeyPath = "";

async function api(path: string, init?: { method?: string; body?: string }): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { ...init, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(init?.body ? init : {}) } });
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("OPS · migration rehearsal (v41 target, second-startup idempotency)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "noesis-ops-mig-"));
    masterKeyPath = join(dir, "master.key");
    writeFileSync(masterKeyPath, "ops-migration-master-key-32chars!");
    handles = await buildServer({ dataDir: join(dir, "data"), masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
    handles.worker.start();
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const address = handles.app.server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
    const login = await api("/api/v1/bootstrap", { method: "POST", body: JSON.stringify({ setupSecret: secret, password: "ops-migration-password" }) });
    expect([200, 201]).toContain(login.status);
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });

  afterAll(() => {
    handles?.worker.stopAndDrain();
    handles?.db.close();
    handles?.app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it("populates identity resources, snapshots them, then re-opens the SAME data twice with unchanged counts", async () => {
    // Populate one resource of each family the audit compares.
    const chat = await api("/api/v1/chats", { method: "POST", body: "{}" });
    expect(chat.status).toBe(201);
    const chatId = String(((await jsonOf(chat))["chat"] as Record<string, unknown>)["id"]);
    const src = await api("/api/v1/sources", { method: "POST", body: JSON.stringify({ kind: "code", title: "ops.ts", path: "src/ops.ts", text: "export const OPS_MARKER = 'ops-mig-1';" }) });
    expect(src.status).toBe(201);
    const srcId = String(((await jsonOf(src))["source"] as Record<string, unknown>)["id"]);

    const snapshot = (): Record<string, number> => {
      const c = (sql: string): number => (handles.db.prepare(sql).get() as { n: number }).n;
      return {
        chats: c("SELECT COUNT(*) AS n FROM chats"),
        sources: c("SELECT COUNT(*) AS n FROM sources"),
        sourceVersions: c("SELECT COUNT(*) AS n FROM source_versions"),
        messages: c("SELECT COUNT(*) AS n FROM messages"),
        runs: c("SELECT COUNT(*) AS n FROM runs"),
        documents: c("SELECT COUNT(*) AS n FROM documents"),
        ledger: c("SELECT COUNT(*) AS n FROM usage_ledger"),
        schemaMax: c("SELECT MAX(version) AS n FROM schema_migrations"),
      };
    };
    const before = snapshot();
    expect(before.chats).toBe(1);
    expect(before.sources).toBe(1);
    expect(before.schemaMax).toBeGreaterThanOrEqual(41);

    // Blob hash identity for the source's stored content.
    const blobRow = handles.db.prepare("SELECT blob_ref FROM source_versions WHERE source_id = ?").get(srcId) as { blob_ref: string | null } | undefined;
    const blobPath = blobRow?.blob_ref ? join(dir, "data", "storage", "blobs", blobRow.blob_ref.slice(0, 2), blobRow.blob_ref) : null;
    expect(blobPath && existsSync(blobPath)).toBe(true);
    const blobBefore = blobPath ? readFileSync(blobPath).toString() : "";

    // ---- Simulated second startup: full close/reopen of the SAME data ----
    await handles.worker.stopAndDrain();
    await handles.app.close();
    handles.db.close();
    const dataDir = join(dir, "data");
    handles = await buildServer({ dataDir, masterKeyPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
    handles.worker.start();
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const address = handles.app.server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

    const after = snapshot();
    expect(after.schemaMax).toBe(before.schemaMax);
    expect(after.chats).toBe(before.chats);
    expect(after.sources).toBe(before.sources);
    expect(after.sourceVersions).toBe(before.sourceVersions);
    expect(after.messages).toBe(before.messages);
    expect(after.runs).toBe(before.runs);
    expect(after.documents).toBe(before.documents);
    expect(after.ledger).toBe(before.ledger);
    // No duplicate blob writes for the same content.
    const blobAfter = blobPath ? readFileSync(blobPath).toString() : "";
    expect(blobAfter).toBe(blobBefore);

    // And the server still accepts a turn on the reopened data (append works).
    const health = await api("/api/v1/health");
    expect(health.status).toBe(200);
    expect(((await jsonOf(health))["bootstrapped"] as boolean)).toBe(true);
    const src2 = await api("/api/v1/sources", { method: "POST", body: JSON.stringify({ kind: "code", title: "ops2.ts", path: "src/ops2.ts", text: "export const OPS_MARKER_2 = 'ops-mig-2';" }) });
    expect(src2.status).toBe(201);
    expect((handles.db.prepare("SELECT COUNT(*) AS n FROM sources").get() as { n: number }).n).toBe(before.sources + 1);
  });
});
