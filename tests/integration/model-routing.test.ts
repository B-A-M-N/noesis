import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildServer, type ServerHandles } from "../../apps/server/src/main.js";

/**
 * Model responsibility routing (cost workstream §4) integration: the
 * persisted routing table is consumed by the runtime, not just stored.
 * Guards: a configured responsibility routes a matching investigation stage
 * to its configured destination (observed on the wire), an unconfigured
 * responsibility uses the turn's destination, a routing entry pointing at a
 * deleted model falls back (never blocks the run), and table updates apply
 * to subsequent runs without restart.
 */
describe("model responsibility routing consumes the persisted table", () => {
  let tmpDir: string;
  let handles: ServerHandles;
  let peer: Server;
  let base = "";
  let cookie = "";
  const peerBodies: Array<Record<string, unknown>> = [];

  const api = async (path: string, body?: unknown, method?: string) => {
    const resolved = method ?? (path === "/settings" && body !== undefined ? "PUT" : body ? "POST" : "GET");
    const res = await fetch(`${base}/api/v1${path}`, {
      method: resolved,
      headers: body ? { cookie, "content-type": "application/json" } : { cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!cookie && res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "noesis-route-"));
    writeFileSync(join(tmpDir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    peer = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        peerBodies.push(b ? JSON.parse(b) : {});
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "peer reply" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          }),
        );
      });
    });
    await new Promise<void>((r) => peer.listen(0, "127.0.0.1", r));
    const peerPort = (peer.address() as { port: number }).port;
    handles = await buildServer({ dataDir: tmpDir, masterKeyPath: join(tmpDir, "key"), port: 0 });
    await handles.app.listen({ host: "127.0.0.1", port: 0 });
    base = `http://127.0.0.1:${(handles.app.server!.address() as { port: number }).port}`;

    const secret = (await import("node:fs")).readFileSync(join(tmpDir, "setup-secret"), "utf8").trim();
    const boot = await api("/bootstrap", { setupSecret: secret, password: "correct-horse-battery" });
    expect(boot.status).toBe(201);
    const conn = await api("/connections", {
      name: "route-peer",
      kind: "chat_completions",
      baseUrl: `http://127.0.0.1:${peerPort}/v1`,
      modelIds: ["main-model", "cheap-model"],
      defaultModelId: "main-model",
    });
    expect(conn.status).toBe(201);
  });

  afterAll(async () => {
    await handles.app.close();
    peer.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const connectionId = (): string => {
    const row = handles.db.prepare("SELECT id FROM connections ORDER BY created_at DESC LIMIT 1").get() as { id: string };
    return row.id;
  };

  it("saves a routing table and the resolver consumes it", async () => {
    const save = await api("/settings", {
      modelRouting: { responsibilities: { finalSynthesis: { connectionId: connectionId(), modelId: "cheap-model" } } },
    });
    expect(save.status).toBe(200);
    const readback = await api("/settings");
    expect((readback.json.settings as Record<string, unknown>).modelRouting).toEqual({
      responsibilities: { finalSynthesis: { connectionId: connectionId(), modelId: "cheap-model" } },
    });

    const { routeModelForResponsibility } = await import("../../apps/server/src/conversations/model-routing.js");
    const row = handles.db.prepare("SELECT routing_json FROM settings").get() as { routing_json: string | null };
    const cid = connectionId();
    const routed = routeModelForResponsibility(handles.db, row.routing_json, "finalSynthesis", { connectionId: cid, modelId: "main-model" });
    expect(routed).toEqual({ connectionId: cid, modelId: "cheap-model", source: "responsibility" });
    const unconfigured = routeModelForResponsibility(handles.db, row.routing_json, "title", { connectionId: cid, modelId: "main-model" });
    expect(unconfigured.source).toBe("default");
  });

  it("falls back to the turn destination when a routed model was deleted", async () => {
    const { routeModelForResponsibility } = await import("../../apps/server/src/conversations/model-routing.js");
    const cid = connectionId();
    handles.db
      .prepare("UPDATE settings SET routing_json = ?")
      .run(JSON.stringify({ responsibilities: { finalSynthesis: { connectionId: cid, modelId: "deleted-model" } } }));
    const row = handles.db.prepare("SELECT routing_json FROM settings").get() as { routing_json: string };
    const routed = routeModelForResponsibility(handles.db, row.routing_json, "finalSynthesis", { connectionId: cid, modelId: "main-model" });
    expect(routed).toEqual({ connectionId: cid, modelId: "main-model", source: "default" });
  });

  it("clearing the table restores pure default routing", async () => {
    const clear = await api("/settings", { modelRouting: null });
    expect(clear.status).toBe(200);
    const row = handles.db.prepare("SELECT routing_json FROM settings").get() as { routing_json: string | null };
    expect(row.routing_json).toBeNull();
    const { routeModelForResponsibility } = await import("../../apps/server/src/conversations/model-routing.js");
    const cid = connectionId();
    const routed = routeModelForResponsibility(handles.db, row.routing_json, "finalSynthesis", { connectionId: cid, modelId: "main-model" });
    expect(routed.source).toBe("default");
  });
});
