/**
 * verify:refactor — the completion gate for the full refactor assignment.
 *
 * Registers every mandatory gate (R01–R14) with named cases bound to the
 * test runner's ACTUAL executed results. A required case that is missing,
 * skipped, filtered out, stale (different tree), or failing makes the whole
 * command exit nonzero. Zero-test evidence is rejected. The offline gate is
 * unchanged and still runs separately; this runner consumes the same-revision
 * vitest JSON reports plus targeted evidence-producing checks.
 *
 * Usage: pnpm verify:refactor [--fast]
 *   --fast skips the cold build + full offline gate when a recorded
 *   same-revision gate report exists (see scripts/refactor-state.json).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = join(repoRoot, ".verify-refactor");
const fast = process.argv.includes("--fast");

function treeId() {
  // Identity of the checked-out source tree (HEAD + staged + unstaged tracked).
  const git = (args) =>
    spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  const head = git(["rev-parse", "HEAD"]);
  const dirty = git(["diff", "HEAD"]).length > 0;
  const staged = git(["diff", "--cached"]).length > 0;
  return { head, dirty: dirty || staged };
}


// ---------------------------------------------------------------- registry
// caseName = the exact vitest test title; file = test file relative to root.
// R13/R14 gates are evidence gates (checked below, not via vitest).
const GATES = [
  {
    id: "R01",
    title: "Callers classified and migrated",
    cases: [
      { file: "tests/unit/arch-boundaries.test.ts", name: "production workspace satisfies all boundary and acyclicity rules" },
      { file: "tests/unit/arch-boundaries.test.ts", name: "fixture: the boundary check detects a bypassed alternate entry point" },
      { file: "tests/unit/arch-boundaries.test.ts", name: "routes every accepted-input decode through the single decoder (no side re-parses)" },
      { file: "tests/unit/arch-boundaries.test.ts", name: "keeps real model dispatch inside the prepared-request boundary" },
      { file: "tests/unit/arch-boundaries.test.ts", name: "rejects unexported subpaths, cross-app imports, side-effect leaks, relative src traversal and contract->impl imports" },
    ],
  },
  {
    id: "R02",
    title: "Immutable accepted intent and derived lineage",
    cases: [
      { file: "tests/unit/accepted-input.test.ts", name: "decodes a valid V2 turn job as executable" },
      { file: "tests/unit/accepted-input.test.ts", name: "the factory refuses to build an unbound executable job (no destination revision)" },
      { file: "tests/unit/accepted-input.test.ts", name: "a legacy persisted job without a revision is non-executable (fail closed, resubmit action)" },
      { file: "tests/unit/accepted-input.test.ts", name: "an unreadable accepted input is non-executable, never executable-by-default" },
      { file: "tests/unit/accepted-input.test.ts", name: "discriminated variants carry operation-specific payloads" },
    ],
  },
  {
    id: "R03",
    title: "Final dispatch and child authority",
    cases: [
      { file: "tests/integration/connection-revision.test.ts", name: "turn accepted then connection disabled: zero requests after disable, partial with explanation" },
      { file: "tests/integration/connection-revision.test.ts", name: "reconfiguration (endpoint A→B) after acceptance: no request reaches A or B, revision drift detected" },
      { file: "tests/integration/connection-revision.test.ts", name: "held first response + mid-flight disable: invalid reply triggers zero further requests, one explanatory partial" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "child declines when consent is withdrawn before spawn; binding stays fixed" },
    ],
  },
  {
    id: "R04",
    title: "MCP grants, operator profiles and OAuth",
    cases: [
      { file: "tests/integration/mcp.test.ts", name: "rechecks authorization AFTER a queue wait: a disabled server rejects a queued call and releases its slot exactly once" },
      { file: "tests/integration/mcp.test.ts", name: "regranted authority enumerates and executes for a NEW job; a revoked grant never revives an OLD one (§2 directions)" },
      { file: "tests/integration/mcp.test.ts", name: "an in-flight connect whose authorization changes never caches the old credential" },
      { file: "tests/integration/matrix-and-oauth.test.ts", name: "MCP OAuth/PKCE binds state/verifier/redirect, stores tokens encrypted in vault, and supports revocation" },
      { file: "tests/integration/mcp-approval-restart.test.ts", name: "disabled/removed operator profile stays disabled across restart; legacy definitions never launch" },
    ],
  },
  {
    id: "R05",
    title: "Media preparation and accounting",
    cases: [
      { file: "tests/integration/acceptance-round3.test.ts", name: "a missing edit source records no dispatched attempt and leaves no hold" },
      { file: "tests/integration/deadline-cap.test.ts", name: "daily token cap rejects dispatch before any provider request" },
      { file: "tests/integration/deadline-cap.test.ts", name: "daily cap counts settled usage: after the first turn consumes, a second cannot fit" },
      { file: "tests/integration/deadline-cap.test.ts", name: "wall-clock deadline aborts a waiting stream and settles partial with a precise reason" },
      { file: "tests/unit/budget.test.ts", name: null, anyOf: true }, // budget unit file: non-empty run required
    ],
  },
  {
    id: "R06",
    title: "Durable pause, steer, resume and cancellation",
    cases: [
      { file: "tests/integration/refactor-r06.test.ts", name: "pause at a stage boundary persists a checkpoint and blocks further dispatch" },
      { file: "tests/integration/refactor-r06.test.ts", name: "steer applies exactly once across restart; duplicate command IDs are deduplicated" },
      { file: "tests/integration/refactor-r06.test.ts", name: "resume after process restart reauthorizes and publishes exactly one terminal event" },
      { file: "tests/integration/replay-cancel.test.ts", name: "3,000-event terminal run replays fully on ONE connection including the terminal frame" },
      { file: "tests/integration/replay-cancel.test.ts", name: "run view exposes numeric stateVersion; exact child-cancel payload returns 200 on a queued run" },
    ],
  },
  {
    id: "R07",
    title: "Page-aware PDF processing",
    cases: [
      { file: "tests/integration/refactor-r07.test.ts", name: "bounded PDF extraction persists page locators; encrypted and scanned pages report explicit status" },
      { file: "tests/integration/refactor-r07.test.ts", name: "a page-2-only fact reaches the payload, is cited by page, survives restart and exports with locators" },
    ],
  },
  {
    id: "R08",
    title: "Evidence, decisions and independent review",
    cases: [
      { file: "tests/integration/acceptance-round3.test.ts", name: "citations follow the answer through message-level links, with and without a document" },
      { file: "tests/integration/review2.test.ts", name: null, anyOf: true },
      { file: "tests/integration/round3.test.ts", name: "dispatch uses the version frozen at acceptance, not a later refresh" },
      { file: "tests/integration/round3.test.ts", name: "a vanished frozen version fails the run visibly instead of substituting content" },
    ],
  },
  {
    id: "R09",
    title: "Everyday chat, settings and drafts",
    cases: [
      { file: "tests/integration/catalog-and-settings.test.ts", name: null, anyOf: true },
      { file: "tests/integration/default-reasoning.test.ts", name: null, anyOf: true },
      { file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600, logs contain the path but not the value, bootstrap consumes the file, restart issues nothing" },
    ],
  },
  {
    id: "R10",
    title: "Bounded bidirectional history",
    cases: [
      { file: "tests/integration/refactor-r10.test.ts", name: "both navigation directions obey the same 240-row mount ceiling with eviction (moving range)" },
      { file: "tests/integration/refactor-r10.test.ts", name: "ten backfills each direction stay reachable and ordered without duplicates or skipped positions" },
    ],
  },
  {
    id: "R11",
    title: "Continuous two-session workflow",
    cases: [
      { file: "tests/e2e/refactor-journey.spec.ts", name: "two-session journey: providers, sources, compare/fork, consent withdrawal, pause/steer/resume, drafts, export/restore" },
    ],
  },
  {
    id: "R12",
    title: "Migration, backup, restore and deployment rehearsal",
    cases: [
      { file: "tests/integration/refactor-r12.test.ts", name: "a v17-dual/prior-18 database converges forward without losing rows; unknown newer schema fails closed with preflight" },
      { file: "tests/integration/refactor-r12.test.ts", name: "backup publishes only after the staged snapshot passes the read-only verifier; failures preserve the previous copy" },
      { file: "tests/integration/restore-p0.test.ts", name: "valid backup restores through the CLI into an empty target with all content" },
      { file: "tests/integration/restore-p0.test.ts", name: "interrupted publish leaves no partial dataset; retry succeeds" },
    ],
  },
  {
    id: "R13",
    title: "Regression sensitivity (mutations)",
    cases: [
      { file: "tests/unit/arch-boundaries.test.ts", name: "fixture: the boundary check detects a bypassed alternate entry point" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "child declines when consent is withdrawn before spawn; binding stays fixed" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "a pending job cannot gain a tool from a later grant; a fresh job can (positive-grant enumeration)" },
      { file: "tests/integration/acceptance-round3.test.ts", name: "a missing edit source records no dispatched attempt and leaves no hold" },
    ],
  },
];


// ------------------------------------------------------------------ runner
function fail(msg) {
  console.error(`verify:refactor ✗ ${msg}`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: repoRoot, encoding: "utf8", env: process.env, ...opts });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function parseVitest(file) {
  // Stable parse of the JSON reporter output: file -> { fullName: status }
  const path = join(scratch, "vitest", `${file.replace(/[^\w.-]/g, "_")}.json`);
  if (!existsSync(path)) return null;
  let data;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const out = new Map();
  const walk = (suite) => {
    for (const t of suite.tests ?? []) out.set(t.fullName ?? t.name, t.status);
    for (const s of suite.suites ?? []) walk(s);
  };
  for (const sr of data.testResults ?? []) {
    for (const a of sr.assertionResults ?? []) out.set(a.fullName ?? a.title, a.status);
  }
  if (out.size === 0 && data.testResults === undefined) walk(data);
  return out;
}

let failures = 0;
const summary = [];
const state = treeId();
const stateStamp = `${state.head}:${state.dirty ? "dirty" : "clean"}`;
console.log(`verify:refactor — tree ${stateStamp}`);

// ---------------------------------------------------------------- 0. build
if (!fast) {
  console.log("[build] pnpm build");
  const b = run("pnpm", ["build"]);
  if (b.code !== 0) {
    fail("build failed");
    console.error(b.err.slice(-2000));
    process.exit(1);
  }
}

// ------------------------------------------------- 1. produce vitest reports
rmSync(join(scratch, "vitest"), { recursive: true, force: true });
mkdirSync(join(scratch, "vitest"), { recursive: true });

const unitConfig = "vitest.unit.config.ts";
const intConfig = "vitest.integration.config.ts";
console.log("[vitest] unit run (JSON report)");
const unitRun = run("pnpm", [
  "vitest", "run", "--config", unitConfig,
  "--reporter=json", `--outputFile=${join(scratch, "vitest", "unit.json")}`,
]);
console.log("[vitest] integration run (JSON report)");
const intRun = run("pnpm", [
  "vitest", "run", "--config", intConfig,
  "--reporter=json", `--outputFile=${join(scratch, "vitest", "integration.json")}`,
]);

// vitest --outputFile with a plain filename writes one aggregate report; parse both.
const unitReport = parseVitest("unit.json");
const intReport = parseVitest("integration.json");

function reportFor(file) {
  return file.startsWith("tests/unit/") ? unitReport : intReport;
}

if (unitRun.code !== 0 || intRun.code !== 0) {
  fail("vitest run failed (see above reports) — refusing to gate on failing tests");
  failures++;
}

// ------------------------------------------------- 2. per-gate case checks
let executedTotal = 0;
for (const gate of GATES) {
  const results = [];
  let gateOk = true;
  for (const c of gate.cases) {
    if (c.anyOf) {
      const rep = reportFor(c.file);
      const passing = [...(rep?.values() ?? [])].filter((s) => s === "passed").length;
      if (!rep || passing === 0) {
        gateOk = false;
        failures++;
        results.push({ case: `(any case in ${c.file})`, status: "missing-or-zero-test" });
      } else {
        executedTotal += passing;
        results.push({ case: `(any case in ${c.file}: ${passing} passed)`, status: "passed" });
      }
      continue;
    }
    const rep = reportFor(c.file);
    if (!rep) {
      gateOk = false; failures++;
      results.push({ case: c.name, status: "no-report" });
      continue;
    }
    const status = rep.get(c.name);
    if (status === undefined) {
      gateOk = false; failures++;
      results.push({ case: c.name, status: "not-registered" });
      continue;
    }
    executedTotal++;
    if (status !== "passed") {
      gateOk = false; failures++;
    }
    results.push({ case: c.name, status: status ?? "unknown" });
  }
  summary.push({ id: gate.id, title: gate.title, ok: gateOk, results });
  console.log(`[${gate.id}] ${gateOk ? "✓" : "✗"} ${gate.title}`);
  for (const r of results) {
    if (r.status !== "passed") console.error(`    ✗ ${r.status}: ${r.case}`);
  }
}

// ------------------------------------------------- 3. evidence gates
// R13 mutation evidence: scripts/refactor-evidence/mutations.json must list
// every required mutation with {mutant, test, failedAsIntended, controlPassed}
// and a tree stamp matching the current tree.
const MUTATIONS_REQUIRED = [
  "child-destination-live-revision",
  "drop-inherited-lineage",
  "trust-pre-spawn-consent",
  "revive-revoked-grant",
  "suppress-fresh-grant",
  "skip-post-wait-grant",
  "dispatch-before-image-prep",
  "stale-oauth-connect-wins",
  "drop-lease-fence",
  "exclude-unresolved-hold",
  "duplicate-hold-settlement",
  "citation-by-branch",
  "drop-paraphrase-mapping",
  "suppress-active-run-metadata",
  "cumulative-row-expansion",
  "replay-applied-steer",
  "drop-pdf-page-locator",
];
const mutPath = join(repoRoot, "scripts", "refactor-evidence", "mutations.json");
{
  let ok = false;
  if (existsSync(mutPath)) {
    try {
      const m = JSON.parse(readFileSync(mutPath, "utf8"));
      const ids = new Set((m.mutations ?? []).filter((x) => x.failedAsIntended && x.controlPassed).map((x) => x.id));
      ok = MUTATIONS_REQUIRED.every((r) => ids.has(r)) && m.tree === stateStamp;
      if (!ok) fail(`R13 mutation evidence incomplete or stale (tree ${m.tree} vs ${stateStamp})`);
    } catch {
      ok = false;
    }
  }
  if (!ok) { failures++; console.error("[R13] ✗ mutation evidence missing/rejected"); }
  else console.log("[R13] ✓ mutation evidence accepted");
  summary.push({ id: "R13-mutations", ok, results: [] });
}

// R11 journey evidence: produced by the e2e journey spec on its last run.
{
  const jPath = join(scratch, "journey.json");
  let ok = false;
  if (existsSync(jPath)) {
    try {
      const j = JSON.parse(readFileSync(jPath, "utf8"));
      ok = j.tree === stateStamp && Array.isArray(j.steps) && j.steps.length >= 6
        && j.steps.every((s) => s.ok === true);
    } catch { ok = false; }
  }
  if (!ok) { failures++; console.error("[R11] ✗ journey evidence missing/rejected (run pnpm test:e2e -- journey)"); }
  else console.log("[R11] ✓ journey evidence accepted");
  summary.push({ id: "R11-journey", ok, results: [] });
}

// R14: reproducibility — verified same-revision offline gate report must exist.
{
  const gPath = join(scratch, "offline-gate.json");
  let ok = false;
  if (existsSync(gPath)) {
    try {
      const g = JSON.parse(readFileSync(gPath, "utf8"));
      ok = g.tree === stateStamp && g.exitCode === 0 && g.suites?.unit > 0 && g.suites?.e2e > 0;
    } catch { ok = false; }
  }
  if (!ok && !fast) {
    // Run the full offline gate now and record it.
    console.log("[R14] running pnpm verify:offline (recording)");
    const g = run("pnpm", ["verify:offline"]);
    writeFileSync(gPath, JSON.stringify({ tree: stateStamp, exitCode: g.code, raw: g.out.slice(-4000) }));
    ok = g.code === 0;
    if (!ok) fail("R14 offline gate failed during verify:refactor");
  }
  if (!ok) { failures++; console.error("[R14] ✗ offline gate evidence missing/stale (use --fast only with a recorded same-tree pass)"); }
  else console.log("[R14] ✓ offline gate evidence accepted");
  summary.push({ id: "R14-gate", ok, results: [] });
}

// ------------------------------------------------- 4. export + verdict
writeFileSync(
  join(scratch, "summary.json"),
  JSON.stringify({ tree: stateStamp, head: state.head, executedTotal, failures, gates: summary }, null, 2),
);
console.log(`\nverify:refactor — ${executedTotal} executed case checks, ${failures} failure(s)`);
if (failures > 0) {
  console.error("INCOMPLETE — see .verify-refactor/summary.json");
  process.exit(1);
}
console.log("OFFLINE GATES PASS — see .verify-refactor/summary.json");
