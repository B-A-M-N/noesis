import { test, expect } from "@playwright/test";
import { bootstrapIfNeeded } from "./helpers";
import http from "node:http";
import type { AddressInfo } from "node:net";

// Copy into tests/e2e. Use the project's isolated e2e launcher.
// Hold the first call and a split synthesis open to observe the actual UI.
function gate() {
  let release!: () => void;
  const ready = new Promise<void>(r => { release = r; });
  return { ready, release };
}
for (const end of ["finish", "stop"] as const) {
test(`Investigate | steer, pause, resume and ${end} through the browser`, async ({page}) => {
  page.setDefaultTimeout(9000);
  let subscriptions = 0;
  page.on("request",r=>{ if (r.url().includes("/events") && r.resourceType()==="eventsource") subscriptions++; });
  const first = gate(), finish = gate();
  const seen: string[] = [];
  let steered = false;
  const fixtures = {
    frame: { question: "Resume?", intendedDecision: null, scope: [], explicitConstraints: [], userStatements: [], workingAssumptions: [], hypotheticals: [], requestedOutput: null, focusedQuestion: null },
    checks: { checks: [] },
    evidence: { evidence: [], inaccessibleSources: [], coverageLimits: [] },
    comparison: { alternatives: [], recommendation: "Wait", rationale: "No destination guarantee." },
    critique: { independentFindings: [], strongestObjection: "No receipt", disagreementsResolved: [], disagreementsUnresolved: [], sameModelReview: false },
    synthesis: { answer: "Keep the export paused.", supportedByEvidence: [], strongestSupport: "No receipt", consequentialUncertainties: [], conditions: [], coverageSummary: "No files", reviewStatus: "completed", observedFacts: [], hypotheses: [], userSelections: [], recommendations: [] }
  };
  const peer = http.createServer(async (req,res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method !== "POST") { res.writeHead(200,{"Content-Type":"application/json"}); res.end('{"data":[]}'); return; }
    const stage = body.includes("You frame engineering") ? "frame" : body.includes("You choose discriminating") ? "checks" : body.includes("You extract evidence") ? "evidence" : body.includes("You compare viable") ? "comparison" : body.includes("You review independently") ? "critique" : "synthesis";
    seen.push(stage);
    if (stage === "checks") steered = body.includes("Check receipts first");
    if (stage === "frame") await first.ready;
    res.writeHead(200,{"content-type":"text/event-stream"});
    const emit = (content:string, done:boolean) => res.write("data: "+JSON.stringify({choices:[{index:0,delta:{content},finish_reason:done?"stop":null}]})+"\n\n");
    const raw = JSON.stringify(fixtures[stage]);
    if (stage === "synthesis") {
      const split = raw.indexOf(',"coverageSummary"');
      emit(raw.slice(0,split),false);
      await finish.ready;
      emit(raw.slice(split),true);
    } else emit(raw,true);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(r=>peer.listen(0,"127.0.0.1",r));
  try {
    await bootstrapIfNeeded(page);
    const model = "probe-"+Date.now();
    const conn = await page.request.post("/api/v1/connections",{data:{name:model,kind:"chat_completions",baseUrl:"http://127.0.0.1:"+(peer.address() as AddressInfo).port+"/v1",modelIds:[model],defaultModelId:model}});
    expect(conn.ok()).toBeTruthy();
    await page.reload({waitUntil:"networkidle"});
    const ref = (await (await page.request.get("/api/v1/models")).json()).models.find((m:any)=>m.model_id===model).id;
    await page.getByLabel("Model",{exact:true}).selectOption(ref);
    await page.locator(".scope-trigger").click();
    await page.getByRole("button",{name:"Investigate",exact:true}).click();
    const input=page.getByLabel("Message input",{exact:true});
    await input.fill("Can the export resume?");
    const turn=page.waitForResponse(r=>r.url().endsWith("/turns")&&r.request().method()==="POST");
    await input.press("Enter");
    const {runId}=await (await turn).json();
    const state=async()=> (await (await page.request.get("/api/v1/runs/"+runId)).json()).run.state;
    await expect.poll(()=>seen.length).toBeGreaterThan(0);
    const action = async (name: string, button: string) => {
      const [result] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/runs/"+runId+"/actions")),
        page.getByRole("button",{name:button,exact:true}).click(),
      ]);
      const request = result.request();
      expect(request.headers()["content-type"]).toContain("application/json");
      expect(request.postDataJSON().action).toBe(name);
      if(name==="steer") expect(request.headers()["x-noesis-command-id"]).toBeTruthy();
      expect(result.status(),await result.text()).toBe(200);
    };
    await page.getByLabel("Steer the run",{exact:true}).fill("Check receipts first");
    await action("steer","Send steering");
    await action("pause","Pause run");
    expect(await state()).toBe("running");
    await expect(page.getByRole("button",{name:"Resume",exact:true})).toHaveCount(0);
    first.release();
    await expect.poll(state).toBe("paused");
    await expect(page.getByRole("button",{name:"Resume",exact:true})).toBeVisible();
    // Observe a quiet period long enough for a replay/reload loop to recur.
    await page.waitForTimeout(500);
    expect(subscriptions).toBe(1);
    await action("resume","Resume");
    await expect.poll(()=>seen.includes("synthesis"),{timeout:12000}).toBeTruthy();
    expect(steered).toBeTruthy();
    expect(seen.filter(s=>s==="frame")).toHaveLength(1);
    // The provider is holding a split JSON response beyond the coalescer interval.
    await page.waitForTimeout(450);
    await expect(page.locator("body")).not.toContainText('"supportedByEvidence"');
    if (end === "finish") {
      finish.release();
      await expect.poll(state).toBe("completed");
      await expect(page.getByText("Keep the export paused.",{exact:true}).first()).toBeVisible();
      return;
    }
    await action("cancel","Stop generation");
    await expect.poll(state).toBe("cancelled");
    finish.release();
    await expect(page.getByText("stopped",{exact:true}).first()).toBeVisible();
  } finally { first.release(); finish.release(); peer.closeAllConnections(); peer.close(); }
});
}
