import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { buildServer } from "../../apps/server/src/main.js";
import { encodeToolAlias } from "@noesis/sources";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

type Handles = Awaited<ReturnType<typeof buildServer>>;

let handles: Handles;
let baseUrl = "";
let cookie = "";
let dir = "";
let switchGrant = false; let chosen = ""; let peerHits = 0;
const providerBodies: Array<Record<string, unknown>> = [];

let mcpPeerPort = 0;
let fixtureChild: import("node:child_process").ChildProcess | null = null;
let provider: http.Server;
let providerPort = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "noesis-mcp-sel-"));
  writeFileSync(join(dir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  handles = await buildServer({
    dataDir: join(dir, "data"),
    masterKeyPath: join(dir, "key"),
    port: 0,
    host: "127.0.0.1",
    logLevel: "silent",
  });
  const url = await handles.app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = url.replace(/\/$/, "");
  const res = await api("/api/v1/bootstrap", {
    method: "POST",
    body: JSON.stringify({ setupSecret: readSetupSecret(), password: "synthetic-owner-password" }),
  });
  expect(res.status).toBe(201);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  await handles.worker.stopAndDrain();

  // Loopback MCP peer: the repo's SDK-backed Streamable HTTP fixture
  // (echo tool). Effect counting happens through the manager's own
  // discovery/call path — the fixture process is spawned like round3.
  const { spawn } = await import("node:child_process");
  const fixturePath = join(__dirname, "fixtures", "rc-peer.mjs");
  const child = spawn(process.execPath, [fixturePath], { stdio: ["ignore", "pipe", "ignore"] });
  const line: string = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("HTTP fixture did not start")), 10_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      const m = chunk.toString().match(/\{.*"port".*\}/);
      if (m) { clearTimeout(timer); resolve(m[0]!); }
    });
  });
  mcpPeerPort = (JSON.parse(line) as { port: number }).port;
  fixtureChild = child;
  child.stdout!.on("data", b=>{peerHits+=(String(b).match(/RC_CALL/g)??[]).length})

  // Scripted chat_completions provider capturing every request body.
  provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
        return;
      }
      providerBodies.push(JSON.parse(body) as Record<string, unknown>);
      // The chat-completions adapter always streams (SSE); answer in kind.
      res.writeHead(200, { "content-type": "text/event-stream" });
      const sse = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const hasToolResult = JSON.stringify(body).includes("echo");
      const wantsTool = providerBodies.length === 1 && !!chosen;
      if(wantsTool && switchGrant) {
        const old=handles.db.prepare("SELECT id FROM grants WHERE subject_id=? AND revoked_at IS NULL").get(chosen) as any;
        if(!old)throw Error('no initial grant')
        handles.db.transaction(()=>{
          handles.db.prepare("UPDATE grants SET revoked_at=datetime('now') WHERE id=?").run(old.id)
          handles.db.prepare("INSERT INTO grants(id,subject_kind,subject_id,scope,scope_id,granted_at) VALUES(?, 'mcp_server', ?, 'global', 'global', datetime('now'))").run('replacement_'+old.id,chosen)
        })()
      }
      if (wantsTool) {
        const wire = encodeToolAlias(chosen, "echo");
        sse({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: wire, arguments: JSON.stringify({message:"rc_observed"}) } }] } }] });
        sse({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        sse({ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: hasToolResult ? "ECHO_USED_FINAL" : "PLAIN_FINAL" } }] });
        sse({ id: "c2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", () => r()));
  providerPort = (provider.address() as { port: number }).port;
});

function readSetupSecret(): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  return readFileSync(join(dir, "data", "setup-secret"), "utf8").trim();
}

afterAll(async () => {
  await handles.app.close();
  handles.db.close();
  fixtureChild?.kill();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
});

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  // Fastify rejects an empty body when content-type is json; only set it
  // for requests that actually carry one (POST/PUT/PATCH with body).
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers["cookie"] = cookie;
  return fetch(`${baseUrl}${path}`, { ...init, headers });
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

async function registerMcp(name: string, alias?: string): Promise<string> {
  const res = await api("/api/v1/mcp/servers", {
    method: "POST",
    body: JSON.stringify({ name, transport: "streamable_http", endpoint: `http://127.0.0.1:${mcpPeerPort}/mcp`, approvedToolNames: [], ...(alias ? { mentionAlias: alias } : {}) }),
  });
  expect(res.status).toBe(201);
  const body = await json(res);
  return String((body["server"] as Record<string, unknown>)["id"]);
}

async function discoverAndApprove(id: string, tools: string[]): Promise<void> {
  const res = await api(`/api/v1/mcp/servers/${id}/discover`, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
  const patch = await api(`/api/v1/mcp/servers/${id}`, { method: "PATCH", body: JSON.stringify({ approvedToolNames: tools }) });
  expect(patch.status).toBe(200);
}

async function makeProviderConnection(name: string): Promise<{ connectionId: string; modelRefId: string }> {
  const res = await api("/api/v1/connections", {
    method: "POST",
    body: JSON.stringify({
      kind: "chat_completions",
      name,
      modelIds: ["fixture"],
      defaultModelId: "fixture",
      baseUrl: `http://127.0.0.1:${providerPort}/v1`,
      apiKey: "synthetic",
    }),
  });
  expect(res.status).toBe(201);
  const body = await json(res);
  const connectionId = String((body["connection"] as Record<string, unknown>)["id"]);
  const save = await api(`/api/v1/connections/${connectionId}/models`, {
    method: "POST",
    body: JSON.stringify({ modelIds: ["fixture"], defaultModelId: "fixture" }),
  });
  expect(save.status).toBe(200);
  const models = ((await json(save))["models"] as Array<Record<string, unknown>>);
  return { connectionId, modelRefId: String(models[0]!["id"]) };
}

async function grantOnce(serverId: string): Promise<void> {
  const res = await api("/api/v1/grants", {
    method: "POST",
    body: JSON.stringify({ subjectKind: "mcp_server", subjectId: serverId, scope: "global", scopeId: "global" }),
  });
  expect(res.status).toBe(201);
}

async function activeGrantIds(): Promise<string[]> {
  const res = await api("/api/v1/grants");
  const grants = (await json(res))["grants"] as Array<Record<string, unknown>>;
  return grants.filter((g) => g["revoked_at"] == null).map((g) => String(g["id"]));
}

async function submitTurn(chatId: string, bodyExtra: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const branchId = (handles.db.prepare("SELECT active_branch_id AS b FROM chats WHERE id = ?").get(chatId) as { b: string }).b;
  const res = await api(`/api/v1/chats/${chatId}/turns`, {
    method: "POST",
    body: JSON.stringify({ text: "use the tool", branchId, idempotencyKey: `sel_${randomBytes(6).toString("hex")}`, ...bodyExtra }),
  });
  return { status: res.status, body: await json(res) };
}


async function setup(label:string){
 const chat=await json(await api('/api/v1/chats',{method:"POST",body:'{}'}))
 const chatId=String((chat.chat as any).id)
 const {modelRefId}=await makeProviderConnection(label)
 const serverId=await registerMcp(label)
 await discoverAndApprove(serverId,['echo'])
 return {chatId,modelRefId,serverId}
}
async function waitRun(runId:string){
 handles.worker.start()
 try{
  await expect.poll(()=> (handles.db.prepare("select state from runs where id=?").get(runId) as any)?.state,{timeout:10000}).toMatch(/completed|partial|failed|cancelled/)
 } finally {await handles.worker.stopAndDrain()}
}
const row=(runId:string)=>handles.db.prepare("select * from runs where id=?").get(runId) as any
const nActive=(runId:string)=>(handles.db.prepare("select count(*) n from grants where scope='turn' and scope_id=? and revoked_at is null").get(runId) as any).n
test('allow-once must expire on queued cancel',async()=>{
 const {chatId,modelRefId,serverId}=await setup('cancellation')
 // Adapted to the repaired consent contract (kit README §adapting): an
 // explicit allowOnce decision accompanies the selection; selection alone
 // mints nothing.
 const t=await submitTurn(chatId,{modelRefId,mcpSelection:{mode:'selected',servers:[{serverId}]},allowOnce:{servers:[{serverId}]}})
 expect(t.status).toBe(202)
 const id=String(t.body.runId)
 expect(nActive(id)).toBe(1)
 const res=await api('/api/v1/runs/'+id+'/actions',{method:'POST',body:JSON.stringify({action:'cancel',expectedStateVersion:row(id).state_version})})
 const auth=handles.mcp.authorizeCall!({origin:'model',runId:id,serverId,toolName:'echo',userId:null})
 console.log('cancel',res.status,row(id).state,'active',nActive(id),'authorizeCall',auth)
 expect(row(id).state).toBe('cancelled')
 expect.soft(nActive(id)).toBe(0)
 expect.soft(auth).toBe(false)
})
// Adapter (kit README §adapting): provider aliases resolve from the accepted
// server identity through the deterministic encoder; the scripted peer call
// issues the exact wire alias. A REPLACED grant (new grant ID) must NOT
// authorize the run — the peer receives zero calls (P0 §1.3).
for (const scenario of ['positive','replacement','unselected','none'])test('peer count '+scenario,async()=>{
 const {chatId,modelRefId,serverId}=await setup(scenario)
 providerBodies.length=0;peerHits=0;switchGrant=scenario==='replacement'
 chosen=serverId
 if(scenario==='unselected'){
 chosen=await registerMcp('excluded')
 await discoverAndApprove(chosen,['echo']);await grantOnce(chosen)
 }
 await grantOnce(serverId)
 const sel=scenario==='none'?{mode:'none'}:{mode:'selected',servers:[{serverId}]}
 const t=await submitTurn(chatId,{modelRefId,mcpSelection:sel})
 expect(t.status).toBe(202)
 const id=String(t.body.runId)
 await waitRun(id)
 const wireAlias=encodeToolAlias(serverId,'echo')
 const aliases=(providerBodies[0]?.tools as any[]??[]).map(x=>x.function.name)
 // Only the positive scenario has a second provider round carrying the tool
 // result; the echoed marker must appear there and nowhere else.
 const echoed=scenario==='positive'&&JSON.stringify(providerBodies.slice(1)).includes('rc_observed')
 console.log(scenario,row(id).state,aliases,'peer hits',peerHits,'result returned',echoed)
 expect(aliases).toEqual(scenario==='none'?[]:[wireAlias])
 // Replacement grant (different ID) must produce ZERO peer effects; only
 // the positively granted scenario may call the peer exactly once.
 expect.soft(peerHits).toBe(scenario==='positive'?1:0)
 expect.soft(echoed).toBe(scenario==='positive')
})
test('acceptance rolls back on final snapshot failure',async()=>{
 const {chatId,modelRefId,serverId}=await setup('atomicity')
 handles.db.exec("CREATE TEMP TRIGGER rc_abort BEFORE UPDATE OF frozen_input_json ON runs BEGIN SELECT RAISE(ABORT,'test write failure'); END")
 try {
 const t=await submitTurn(chatId,{modelRefId,mcpSelection:{mode:'selected',servers:[{serverId}]}})
 const run=handles.db.prepare("select id,state,frozen_input_json from runs where chat_id=?").get(chatId) as any
 console.log('snapshot fault',t.status,run?.state,run&&nActive(run.id),run&&JSON.parse(run.frozen_input_json).acceptedToolBindings)
 if(t.status>=400)expect(run).toBeUndefined()
 else expect(JSON.parse(run.frozen_input_json).acceptedToolBindings.length).toBe(1)
 }finally{handles.db.exec('DROP TRIGGER rc_abort')}
})
test('metadata without an allow-once decision cannot replace withdrawn standing consent',async()=>{
 const {chatId,modelRefId,serverId}=await setup('staleconsent')
 await grantOnce(serverId)
 const {id}=handles.db.prepare('select id from grants where subject_id=? and revoked_at is null').get(serverId) as any
 expect((await api('/api/v1/grants/'+id,{method:'DELETE'})).ok).toBeTruthy()
 const t=await submitTurn(chatId,{modelRefId,mcpSelection:{mode:'selected',servers:[{serverId}]}})
 const count=nActive(String(t.body.runId))
 console.log('selection after revocation',t.status,'active turn grants',count)
 expect(count).toBe(0)
})
test('same alias cannot appear twice in the catalog',async()=>{
 const first=await registerMcp('Duplicate','alias-one')
 await registerMcp('Sibling','duplicate')
 const patch=await api('/api/v1/mcp/servers/'+first,{method:'PATCH',body:JSON.stringify({mentionAlias:null})})
 const list=(await json(await api('/api/v1/mcp/mentions'))).mentions as any[]
 const matches=list.filter(x=>x.alias==='duplicate')
 console.log('alias clear',patch.status,'duplicate alias count',matches.length)
 expect(matches.length).toBeLessThanOrEqual(1)
})

test('operator profile environment and arguments stay on server',async()=>{
 const marker='RC_DUMMY_PRIVATE_VALUE'
 writeFileSync(join(dir,'data','mcp-launch-profiles.json'),JSON.stringify([{id:'fixture-private',command:process.execPath,args:['--label',marker],env:{CUSTOM:marker}}]))
 const created=await api('/api/v1/mcp/servers',{method:'POST',body:JSON.stringify({name:'Private',transport:'stdio',profileId:'fixture-private'})})
 expect(created.status).toBe(201)
 const id=(await json(created) as any).server.id
 const list=await json(await api('/api/v1/mcp/servers'))
 const patch=await json(await api('/api/v1/mcp/servers/'+id,{method:'PATCH',body:JSON.stringify({mentionAlias:'private-alias'})}))
 const mentions=await json(await api('/api/v1/mcp/mentions'))
 for (const [name,value] of Object.entries({list,patch,mentions})){
  console.log(name,'marker present',JSON.stringify(value).includes(marker))
  expect.soft(JSON.stringify(value).includes(marker)).toBe(false)
 }
})
test('alias generation works for distinct old IDs with the same tail',async()=>{
 const {MIGRATIONS}=await import('../../apps/server/src/db/schema.js')
 const Database=(await import('better-sqlite3')).default
 const db=new Database(':memory:')
 try{
 db.exec("create table mcpservers(id text primary key,name text);insert into mcpservers values ('id1_abcdef','System'),('id2_abcdef','System')")
 const migrate=MIGRATIONS.find(x=>x.version===21)!
 expect(()=>migrate.up(db)).not.toThrow()
 }finally{db.close()}
})
