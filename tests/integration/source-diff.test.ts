import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@noesis/sources/util";
import { changedSourceFiles } from "../../apps/server/src/sources/diff.js";
import { assembleTurnContext } from "../../apps/server/src/context/assemble-turn.js";
import { Repository } from "../../apps/server/src/db/repository.js";

/**
 * Source dedup + incremental repo analysis:
 * - changedSourceFiles reports only hash-differing paths against the latest
 *   stored snapshot version (unchanged paths dropped);
 * - when a source file's identical content is already in the assembled
 *   history for the turn, assembly emits the "# unchanged since last
 *   analysis (hash <prefix>)" marker instead of re-including the content.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie: string;
let tmp: string;
let repo: Repository;

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function createTextSource(title: string, text: string): Promise<string> {
  const res = await api("/api/v1/sources", {
    method: "POST",
    body: JSON.stringify({ kind: "text", title, text }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { source: { id: string } }).source.id;
}

describe("source file dedup and incremental analysis", () => {
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "noesis-srcdiff-"));
    const dataDir = join(tmp, "data");
    const masterKeyPath = join(tmp, "master.key");
    writeFileSync(masterKeyPath, "source-diff-test-master-key-32-char");
    handles = await buildServer({
      dataDir,
      masterKeyPath,
      host: "127.0.0.1",
      port: 0,
      logLevel: "silent",
    });
    repo = new Repository(handles.db);
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    const address = handles.app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    const res = await api("/api/v1/bootstrap", {
      method: "POST",
      body: JSON.stringify({
        setupSecret: readFileSync(join(dataDir, "setup-secret"), "utf8").trim(),
        password: "strong-password-123",
      }),
    });
    expect(res.status).toBe(201);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  });

  afterAll(async () => {
    await handles?.app.close();
    handles?.db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("changedSourceFiles returns only paths whose hash differs from the latest stored version", async () => {
    const stable = "export function stable() { return 42; }";
    const sourceId = await createTextSource("diff-check", stable);

    // No stored version for an unknown source: everything is changed.
    expect(changedSourceFiles(handles.db, "src_missing", [{ path: "a.ts", hash: "h1" }], handles.blobs)).toEqual(["a.ts"]);

    // Ingest a snapshot via the service; detection only reads storage. The
    // single text ingest stores the file under the "upload" path.
    const snap = await handles.sources.ingest({ sourceId, text: stable });
    expect(snap.extractionStatus).toBe("indexed");
    const storedPath = snap.files[0]!.path;

    const changed = changedSourceFiles(
      handles.db,
      sourceId,
      [
        { path: storedPath, hash: sha256(stable) },
        { path: "new.ts", hash: sha256("brand new") },
      ],
      handles.blobs,
    );
    // The stored path's hash matches the snapshot -> dropped; the other changed.
    expect(changed).toEqual(["new.ts"]);
  });

  it("marks identical in-history source content as unchanged instead of re-including it", async () => {
    const chat = repo.conversations.createChat("dedup", null);
    const branchId = repo.conversations.listBranches(chat.id)[0]!.id;
    const fileContent = "function analyzed() { return 'FILECONTENT_MARKER'; }";

    const user = repo.conversations.appendMessage({
      chatId: chat.id,
      branchId,
      parentMessageId: null,
      role: "user",
      content: fileContent,
      status: "complete",
    });
    repo.conversations.setBranchHead(branchId, user.id);

    const snap = await handles.sources.ingest({
      sourceId: await createTextSource("dedup-source", fileContent),
      text: fileContent,
    });

    const assembled = assembleTurnContext(
      { db: handles.db, sources: handles.sources, blobs: handles.blobs },
      { chatId: chat.id, branchId, includeHeadMessageId: user.id, text: "what changed?", sourceScopeIds: [snap.sourceId], userId: null },
    );
    // The "Attached source material:" user turn must carry the marker, not
    // the file bytes (the history user turn legitimately holds the text).
    const sourceTurn = assembled.messages
      .filter((m) => m.role === "user")
      .map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" "))
      .find((t) => t.startsWith("Attached source material:"));
    expect(sourceTurn).toContain("# unchanged since last analysis (hash ");
    expect(sourceTurn).not.toContain("FILECONTENT_MARKER");
  });
});
