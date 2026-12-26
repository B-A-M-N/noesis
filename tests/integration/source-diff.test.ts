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

  it("marks source content unchanged when a prior completed run dispatched it and its user turn is retained", async () => {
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

    const dedupSourceId = await createTextSource("dedup-source", fileContent);
    const snap = await handles.sources.ingest({ sourceId: dedupSourceId, text: fileContent });
    // createTextSource already ingested once; re-ingesting snapshots the
    // same content again. Version IDs differ per snapshot, so pin the run
    // fixture to the LATEST version — the same resolution the legacy
    // scope-lookup path performs at assemble time.
    const latestVersion = handles.db
      .prepare("SELECT id FROM source_versions WHERE source_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1")
      .get(dedupSourceId) as { id: string };
    snap.versionId = latestVersion.id;

    // P1-3 honest semantics: the marker requires a PRIOR COMPLETED run on
    // this branch that actually dispatched this source version, and whose
    // user turn is still retained in the assembled history window. A
    // coincidental content match in history text no longer counts.
    const runId = `run_dedup_${Date.now()}`;
    // Dispatch stores the RESOLVED (sourceId, versionId) pairs in
    // frozen_input_json (submit-turn.ts); the lookup matches on versionId.
    handles.db
      .prepare(
        `INSERT INTO runs (id, chat_id, branch_id, parent_message_id, state, state_version, work_scope, budget_json, frozen_input_json, consumed_json, created_at)
         VALUES (?, ?, ?, ?, 'completed', 1, 'chat', '{}', ?, '{}', ?)`,
      )
      .run(
        runId,
        chat.id,
        branchId,
        user.id,
        JSON.stringify({ sourceRefs: [{ sourceId: snap.sourceId, versionId: snap.versionId }] }),
        new Date().toISOString(),
      );
    // "Dispatched" means a received attempt exists: suppression also fires
    // when a run settled without any provider round trip (connection
    // disabled, budget refused) — the model never saw the file then.
    handles.db
      .prepare(
        `INSERT INTO attempts (id, run_id, state, kind, created_at, dispatched_at, received_at)
         VALUES ('att_dedup_1', ?, 'received', 'model', ?, ?, ?)`,
      )
      .run(runId, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());

    const assembled = assembleTurnContext(
      { db: handles.db, sources: handles.sources, blobs: handles.blobs },
      { chatId: chat.id, branchId, includeHeadMessageId: user.id, text: "what changed?", sourceScopeIds: [snap.sourceId], userId: null },
    );
    const sourceTurn = assembled.messages
      .filter((m) => m.role === "user")
      .map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" "))
      .find((t) => t.startsWith("Attached source material:"));
    expect(sourceTurn).toContain("# unchanged since last analysis (hash ");
    expect(sourceTurn).not.toContain("FILECONTENT_MARKER");

    // Same fixture WITHOUT the prior dispatch: full content re-ships (the
    // old content-equality shortcut no longer suppresses bytes).
    const chat2 = repo.conversations.createChat("dedup2", null);
    const branch2 = repo.conversations.listBranches(chat2.id)[0]!.id;
    const user2 = repo.conversations.appendMessage({
      chatId: chat2.id,
      branchId: branch2,
      parentMessageId: null,
      role: "user",
      content: fileContent,
      status: "complete",
    });
    repo.conversations.setBranchHead(branch2, user2.id);
    const assembled2 = assembleTurnContext(
      { db: handles.db, sources: handles.sources, blobs: handles.blobs },
      { chatId: chat2.id, branchId: branch2, includeHeadMessageId: user2.id, text: "what changed?", sourceScopeIds: [snap.sourceId], userId: null },
    );
    const sourceTurn2 = assembled2.messages
      .filter((m) => m.role === "user")
      .map((m) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" "))
      .find((t) => t.startsWith("Attached source material:"));
    expect(sourceTurn2).toContain("FILECONTENT_MARKER");
    expect(sourceTurn2).not.toContain("# unchanged since last analysis");
  });
});
