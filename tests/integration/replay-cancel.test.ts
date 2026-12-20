import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildServer } from "../../apps/server/src/main.js";
import type { ServerHandles } from "../../apps/server/src/main.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";

/**
 * F · P1 — Cancellation and event replay end to end.
 *
 * A terminal run with thousands of events replays COMPLETELY on one
 * connection (bounded pages drained in sequence, terminal frame included).
 * The run view exposes a numeric camelCase stateVersion; the exact child
 * cancel payload {action, expectedStateVersion: <number>} returns 200, not
 * a schema 400.
 */

let handles: ServerHandles;
let baseUrl: string;
let cookie = "";
let dir = "";

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body != null) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-replay-f-"));
  writeFileSync(join(dir, "master.key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "master.key"),
    host: "127.0.0.1",
    port: 0,
    logLevel: "silent",
  });
  baseUrl = await handles.app.listen({ host: "127.0.0.1", port: 0 });
  const secret = readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
  const boot = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: secret, password: "correct horse battery staple" }),
  });
  cookie = boot.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterAll(async () => {
  await handles?.app.close();
  handles?.db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function fixtureRun(state: string): Promise<string> {
  const { Repository } = await import("../../apps/server/src/db/repository.js");
  const repo = new Repository(handles.db);
  const chat = repo.conversations.createChat("replay-fixture", null);
  const branch = repo.conversations.listBranches(chat.id)[0]!.id;
  const runId = `run-${randomUUID()}`;
  // A live worker claims synthetic queued runs between the GET and the
  // cancel action, bumping the version and turning the exact-version cancel
  // into a spurious 409 (flake seen twice in verify:offline). Park an
  // UNEXPIRED lease on the fixture so no worker can claim it; the route
  // under test only reads state and version.
  handles.db
    .prepare("INSERT INTO runs (id, chat_id, branch_id, state, state_version, work_scope, budget_json, consumed_json, lease_owner, lease_expires_at, created_at) VALUES (?, ?, ?, ?, 2, 'chat', '{}', '{}', 'test-holder', ?, ?)")
    .run(runId, chat.id, branch, state, new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
  return runId;
}

describe("P1 replay and cancellation payload", () => {
  it("3,000-event terminal run replays fully on ONE connection including the terminal frame", async () => {
    const runId = await fixtureRun("completed");
    for (let i = 1; i <= 3000; i++) {
      handles.db.prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, ?, 'delta', ?, '{}')")
        .run(runId, i, new Date().toISOString());
    }
    handles.db.prepare("INSERT INTO events (run_id, seq, type, at, payload_json) VALUES (?, 3001, 'terminal', ?, ?)")
      .run(runId, new Date().toISOString(), JSON.stringify({ state: "completed" }));

    // One connection, from the beginning.
    const res = await fetch(`${baseUrl}/api/v1/runs/${runId}/events`, { headers: { cookie } });
    const text = await res.text();
    const frames = text.split("\n\n").filter((f) => f.startsWith("id: "));
    const seqs = frames.map((f) => Number(f.split("\n")[0]!.slice(4).trim()));
    expect(seqs.length).toBe(3001);
    expect(seqs.length).toBe(3001);
    expect(seqs[seqs.length - 1]).toBe(3001);
    // Terminal frame present in the SAME connection.
    expect(text).toContain("event: terminal");
  });

  it("run view exposes numeric stateVersion; exact child-cancel payload returns 200 on a queued run", async () => {
    const runId = await fixtureRun("queued");
    const view = (await (await api(`/api/v1/runs/${runId}`)).json()) as { run: { stateVersion: number; state: string; id: string } };
    expect(view.run.stateVersion).toBe(2);
    expect(typeof view.run.stateVersion).toBe("number");
    expect(view.run.state).toBe("queued");
    // No frozen prompt data or lease fields leak.
    expect(view.run).not.toHaveProperty("frozen_input_json");
    expect(view.run).not.toHaveProperty("lease_owner");

    // The exact payload the child handler builds.
    const cancel = await api(`/api/v1/runs/${runId}/actions`, {
      method: "POST",
      body: JSON.stringify({ action: "cancel", expectedStateVersion: view.run.stateVersion }),
    });
    expect(cancel.status).toBe(200);
    expect((handles.db.prepare("SELECT state FROM runs WHERE id = ?").get(runId) as { state: string }).state).toBe("cancelled");
  });
});
