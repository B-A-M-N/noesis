/**
 * verify:daily — the daily-driver completion gate (D1–D8).
 *
 * Runs the existing offline gate ONCE, then checks every D-group through
 * runner results actually executed against this tree. A missing, skipped,
 * filtered, stale, zero-test or failed required case fails the command.
 * Evidence files are bound to the current tree stamp (HEAD + dirty state).
 *
 * Usage: pnpm verify:daily [--fast]
 *   --fast skips rebuilding when the recorded offline-gate report matches
 *   the current tree.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = join(repoRoot, ".verify-daily");
const fast = process.argv.includes("--fast");

function treeId() {
  const git = (args) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  const head = git(["rev-parse", "HEAD"]);
  const dirty = git(["diff", "HEAD"]).length > 0 || git(["diff", "--cached"]).length > 0;
  return { head, dirty };
}

const stamp = () => {
  const { head, dirty } = treeId();
  return `${head}:${dirty ? "dirty" : "clean"}`;
};

// ---------------------------------------------------------------- registry
// Every case binds to a vitest fullName (unique contains-match) or a script
// that must exit 0. Evidence gates read files the journeys/proofs wrote.
const GROUPS = [
  {
    id: "D1",
    title: "Recoverable work — historical schema chain, verified backup/restore",
    cases: [
      { file: "tests/integration/d1-recoverability.test.ts", name: "converges the original-16 layout" },
      { file: "tests/integration/d1-recoverability.test.ts", name: "converges the prior-18 layout" },
      { file: "tests/integration/d1-recoverability.test.ts", name: "a second restart applies zero further migrations" },
      { file: "tests/integration/d1-recoverability.test.ts", name: "fails closed on a future schema" },
      { file: "tests/integration/d1-recoverability.test.ts", name: "refuses to publish a snapshot its own verifier rejects" },
      { file: "tests/integration/restore-p0.test.ts", name: "valid backup restores through the CLI into an empty target" },
      { file: "tests/integration/restore-p0.test.ts", name: "interrupted publish leaves no partial dataset; retry succeeds" },
    ],
  },
  {
    id: "D2",
    title: "Owner intent on every outbound effect",
    cases: [
      { file: "tests/integration/connection-revision.test.ts", name: "turn accepted then connection disabled: zero requests after disable" },
      { file: "tests/integration/connection-revision.test.ts", name: "reconfiguration (endpoint A→B) after acceptance" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "a pending job cannot gain a tool from a later grant" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "child declines when consent is withdrawn before spawn" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "a missing edit source records no dispatched attempt and leaves no hold" },
      { file: "tests/unit/accepted-input.test.ts", name: "a legacy persisted job without a revision is non-executable" },
    ],
  },
  {
    id: "D3",
    title: "Normal chat and unsent work",
    cases: [
      { file: "tests/integration/refactor-r09.test.ts", name: "attachment-only save landing BEFORE the text save keeps stored IDs" },
      { file: "tests/integration/refactor-r09.test.ts", name: "settings round-trip preserves numeric values and a rejected save surfaces the failure" },
      { file: "tests/integration/temp-draft-expiry.test.ts", name: null, anyOf: true },
      { file: "tests/e2e/app.spec.ts", name: null, anyOf: true },
      { file: "tests/e2e/navigation-ownership.spec.ts", name: null, anyOf: true },
    ],
  },
  {
    id: "D4",
    title: "Run controls, recovery and accounting",
    cases: [
      { file: "tests/integration/refactor-r06.test.ts", name: "pause at a stage boundary persists a checkpoint" },
      { file: "tests/integration/refactor-r06.test.ts", name: "steer applies exactly once across restart" },
      { file: "tests/integration/refactor-r06.test.ts", name: "resume after process restart reauthorizes" },
      { file: "tests/integration/deadline-cap.test.ts", name: "daily token cap rejects dispatch before any provider request" },
      { file: "tests/integration/deadline-cap.test.ts", name: "wall-clock deadline aborts a waiting stream" },
      { file: "tests/integration/replay-cancel.test.ts", name: "3,000-event terminal run replays fully on ONE connection" },
      { file: "tests/integration/blank-answer-guard.test.ts", name: null, anyOf: true },
    ],
  },
  {
    id: "D5",
    title: "Files, PDFs and evidence",
    cases: [
      { file: "tests/integration/refactor-r07.test.ts", name: "bounded PDF extraction persists page locators" },
      { file: "tests/integration/refactor-r07.test.ts", name: "a page-2-only fact reaches the payload" },
      { file: "tests/integration/acceptance-round2.test.ts", name: "citations follow the answer through message-level links" },
      { file: "tests/integration/audit-kit-regressions.test.ts", name: "revokes approval on schema change" },
    ],
  },
  {
    id: "D6",
    title: "Long history usable both ways",
    cases: [
      { file: "tests/integration/r10-traversal.test.ts", name: "older backfill then newer then older returns to the same bounded range" },
    ],
  },
  {
    id: "D7",
    title: "Continuous two-session workflow",
    // P1 §5.2: journey evidence is judged by the D7 branch below (runner
    // exit + FRESH journey.json), not by a vitest report lookup — the old
    // anyOf case credited unrelated integration passes for this file.
    cases: [],
    evidence: { file: join(".verify-daily", "journey.json"), kind: "journey" },
  },
  {
    id: "D8",
    title: "Owner can run and recover this build",
    cases: [
      { file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" },
    ],
    script: { cmd: "pnpm", args: ["d8:startup-proof"], name: "d8:startup-proof (runbook execution)" },
  },
];

// ------------------------------------------------------------------ runner
function fail(msg) { console.error(`verify:daily ✗ ${msg}`); }
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: repoRoot, encoding: "utf8", env: process.env, ...opts });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const state = stamp();
console.log(`verify:daily — tree ${state}`);

// ------------------------------------------------- 0. offline gate (build, typecheck, lint, unit, integration, perf, restore, reasoning, e2e)
const gateStamp = join(scratch, "offline-gate.json");
let gateOk = false;
if (fast && existsSync(gateStamp)) {
  try {
    const g = JSON.parse(readFileSync(gateStamp, "utf8"));
    gateOk = g.tree === state && g.exitCode === 0;
  } catch { gateOk = false; }
}
if (!gateOk) {
  console.log("[gate] running pnpm verify:offline (recording)");
  const g = run("pnpm", ["verify:offline"]);
  mkdirSync(scratch, { recursive: true });
  writeFileSync(gateStamp, JSON.stringify({ tree: state, exitCode: g.code, tail: g.out.slice(-2000) }));
  if (g.code !== 0) writeFileSync(join(scratch, "gate-failure.log"), (g.out + "\n=== STDERR ===\n" + g.err).slice(-8000));
  gateOk = g.code === 0;
  if (!gateOk) fail("pnpm verify:offline failed");
  else console.log("[gate] ✓ offline gate pass recorded");
}
if (!gateOk) { console.error("verify:daily INCOMPLETE — offline gate failed"); process.exit(1); }

// ------------------------------------------------- 1. vitest JSON reports
// P1 §5.2 (real evidence): each runner's EXIT CODE is recorded and enforced,
// every case is keyed by (project, file, fullName), and the report path is
// per-run (fresh scratch each invocation). A runner that exits nonzero with
// a truncated JSON report fails here — no silent 314-passes-per-file credit.
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(scratch, "vitest"), { recursive: true });
console.log("[vitest] unit + integration (JSON reports)");
const unitRun = run("pnpm", ["vitest", "run", "--config", "vitest.unit.config.ts", "--reporter=json", `--outputFile=${join(scratch, "vitest", "unit.json")}`]);
const intRun = run("pnpm", ["vitest", "run", "--config", "vitest.integration.config.ts", "--reporter=json", `--outputFile=${join(scratch, "vitest", "integration.json")}`]);
if (unitRun.code !== 0) fail(`vitest unit runner exited ${unitRun.code}`);
if (intRun.code !== 0) fail(`vitest integration runner exited ${intRun.code}`);

/** Parse one vitest JSON report into Map<file, Map<fullName, status>>. */
function loadReport(name) {
  const path = join(scratch, "vitest", name);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const byFile = new Map();
    let count = 0;
    for (const sr of data.testResults ?? []) {
      const file = String(sr.name ?? "").replace(repoRoot + "/", "");
      let perFile = byFile.get(file);
      if (!perFile) { perFile = new Map(); byFile.set(file, perFile); }
      for (const a of sr.assertionResults ?? []) { perFile.set(a.fullName ?? a.title, a.status); count++; }
    }
    return count > 0 ? byFile : null;
  } catch { return null; }
}
const unitReport = loadReport("unit.json");
const intReport = loadReport("integration.json");
/** Case map for one file, or null when absent. Exact file match FIRST;
 * e2e files resolve through the Playwright JSON report. */
const reportFor = (file) => unitReport?.get(file) ?? intReport?.get(file) ?? pwReports.get(file) ?? null;

// ------------------------------------------------- 2b. anyOf e2e files (real Playwright JSON)
// P1 §5.2: e2e files referenced by anyOf cases are RUN through Playwright
// here and read from its JSON report — they can never be credited from an
// unrelated vitest integration file again.
const E2E_FILES = [...new Set(GROUPS.flatMap((g) => g.cases).filter((c) => c.file.startsWith("tests/e2e/") && c.anyOf).map((c) => c.file))];
const pwReports = new Map();
if (E2E_FILES.length > 0) {
  console.log("[e2e] running required browser files:", E2E_FILES.join(", "));
  const e2ePort = process.env.NOESIS_E2E_PORT_E2E ?? "29891";
  // The launcher owns the private fixture dir; the JSON reporter writes the
  // report to STDOUT, so capture it (the launcher inherits stdio).
  const pw = run("node", ["scripts/e2e-launch.mjs", ...E2E_FILES, "--project=desktop", "--reporter=json"], {
    env: { ...process.env, NOESIS_E2E_PORT: e2ePort },
  });
  const pwOk = pw.code === 0;
  if (!pwOk) fail(`Playwright e2e runner exited ${pw.code}`);
  let data = null;
  try {
    // The JSON reporter pretty-prints; locate the report by its first
    // top-level key ("config") at line start, skipping launcher output.
    const start = pw.out.indexOf('{\n  "config"');
    data = start >= 0 ? JSON.parse(pw.out.slice(start)) : null;
  } catch { data = null; }
  if (!data) fail("Playwright JSON report missing or unreadable");
  if (data) {
    try {
      for (const suite of flattenSuites(data.suites ?? [])) {
        for (const spec of suite.specs ?? []) {
          // Playwright JSON files carry paths relative to testDir (e.g.
          // "app.spec.ts") — normalize against the registered repo paths.
          const base = String(suite.file ?? "").split("/").pop() ?? "";
          const file = GROUPS.flatMap((g) => g.cases).map((c) => c.file).find((f) => f.split("/").pop() === base) ?? base;
          const statuses = (spec.tests ?? []).flatMap((t) => (t.results ?? []).map((r) => r.status));
          const status = statuses.includes("passed") ? "passed" : statuses.includes("failed") ? "failed" : statuses[0] ?? "skipped";
          let perFile = pwReports.get(file);
          if (!perFile) { perFile = new Map(); pwReports.set(file, perFile); }
          perFile.set(spec.title ?? spec.ok?.title ?? "", status);
        }
      }
    } catch { fail("Playwright JSON report unreadable"); }
  }
}
function flattenSuites(suites, out = []) {
  for (const s of suites) { out.push(s); if (s.suites?.length) flattenSuites(s.suites, out); }
  return out;
}

// ------------------------------------------------- 2. e2e journey (D7 evidence)
// P1 §5.2: stale journey evidence is rejected — the spec stamps the tree
// into the file, so an old success from a previous attempt cannot survive.
console.log("[journey] running the two-session journey via the e2e harness");
const e2ePort = process.env.NOESIS_E2E_PORT ?? "29890";
const journeySrc = join(repoRoot, ".verify-refactor", "journey.json");
// Remove any previous journey file BEFORE the run: an old success must not
// survive into this attempt.
rmSync(journeySrc, { force: true });
const e2e = run("node", ["scripts/e2e-launch.mjs", "tests/e2e/refactor-journey.spec.ts"], {
  env: { ...process.env, NOESIS_E2E_PORT: e2ePort },
});
let journeyOk = e2e.code === 0;
if (journeyOk && existsSync(journeySrc)) {
  try {
    const j = JSON.parse(readFileSync(journeySrc, "utf8"));
    journeyOk = Array.isArray(j.steps) && j.steps.length >= 6 && j.steps.every((s) => s.ok === true);
    if (!journeyOk) fail(`journey evidence incomplete: ${JSON.stringify(j.steps.filter((s) => !s.ok))}`);
  } catch { journeyOk = false; }
} else journeyOk = false;
if (!journeyOk) fail(`D7 journey failed (e2e exit ${e2e.code})`);
else console.log("[journey] ✓ two-session journey complete");
// Copy for the evidence record.
if (existsSync(journeySrc)) writeFileSync(join(scratch, "journey.json"), readFileSync(journeySrc));

// ------------------------------------------------- 3. per-group case checks
// P1 §5.2: DEDUPLICATED counting — one executed case = one (file, fullName)
// credit, credited once globally even when several groups reference it.
// `anyOf` requires ≥1 passing case in the EXACT file (never a different
// file's integration count).
const credited = new Set();
let failures = 0;
let executed = 0;
for (const group of GROUPS) {
  let ok = true;
  const details = [];
  for (const c of group.cases) {
    const rep = reportFor(c.file);
    if (c.anyOf) {
      const passing = rep ? [...rep.values()].filter((s) => s === "passed").length : 0;
      if (!rep || passing === 0) { ok = false; failures++; details.push(`✗ zero-test: ${c.file}`); }
      else {
        // Credit each passing case of THIS file once globally.
        for (const [fullName, status] of rep ?? []) {
          if (status !== "passed") continue;
          const key = `${c.file}::${fullName}`;
          if (!credited.has(key)) { credited.add(key); executed++; }
        }
        details.push(`✓ ${passing} passed in ${c.file}`);
      }
      continue;
    }
    let status = rep?.get(c.name);
    if (status === undefined && rep) {
      const hits = [...rep.entries()].filter(([k]) => k.includes(c.name));
      if (hits.length === 1) status = hits[0][1];
      else if (hits.length > 1) status = "ambiguous-match";
    }
    if (status === undefined || status === "ambiguous-match") {
      ok = false; failures++;
      details.push(`✗ ${status ?? "not-registered"}: ${c.name}`);
      continue;
    }
    const key = `${c.file}::${c.name}`;
    if (!credited.has(key)) { credited.add(key); executed++; }
    if (status !== "passed") { ok = false; failures++; }
    details.push(`${status === "passed" ? "✓" : "✗"} ${c.name}`);
  }
  // D7 journey evidence: the runner exit + fresh journey.json both folded in.
  if (group.id === "D7") {
    if (!journeyOk) { ok = false; failures++; details.push("✗ journey evidence missing or incomplete"); }
    else { executed++; details.push("✓ journey: two-session workflow"); }
  }
  // Script-backed case (D8 startup proof).
  if (group.script) {
    console.log(`[${group.id}] running ${group.script.name}`);
    const r = run(group.script.cmd, group.script.args);
    if (r.code !== 0) { ok = false; failures++; details.push(`✗ script exit ${r.code}: ${group.script.name}`); }
    else { executed++; details.push(`✓ script: ${group.script.name}`); }
  }
  console.log(`[${group.id}] ${ok ? "✓" : "✗"} ${group.title}`);
  for (const d of details) console.log(`    ${d}`);
}

// ------------------------------------------------- 4. verdict
// Runner exit codes are part of the verdict: a nonzero vitest exit with a
// passing-looking JSON is a failure (truncated reports must not pass).
if (unitRun.code !== 0) failures++;
if (intRun.code !== 0) failures++;
writeFileSync(join(scratch, "summary.json"), JSON.stringify({
  tree: state,
  executed,
  failures,
  runners: { unit: unitRun.code, integration: intRun.code, journey: journeyOk },
  groups: GROUPS.map((g) => g.id),
}, null, 2));
console.log(`\nverify:daily — ${executed} executed case checks (deduplicated), ${failures} failure(s)`);
if (failures > 0) {
  console.error("DAILY GATES INCOMPLETE — see .verify-daily/summary.json");
  process.exit(1);
}
console.log("DAILY GATES PASS — candidate is ready for the direct-provider check (L1)");
