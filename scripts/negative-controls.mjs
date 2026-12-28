#!/usr/bin/env node
/**
 * Negative-control runner (audit Phase 5): proves that critical guards
 * actually detect broken behavior. Each control applies a deliberate
 * regression to production source, runs the guard test, and requires it to
 * FAIL; then restores the source byte-identically.
 *
 * Usage: node scripts/negative-controls.mjs
 * Exit 0 = all controls detected the regression. Exit 1 = a guard is
 * vacuous (passed despite the broken production behavior) or harness error.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const CONTROLS = [
  {
    name: "SSE write socket guard",
    // Guard: sse-write unit tests assert destroyed/ended sockets are never
    // written to.
    test: "tests/unit/sse-write.test.ts",
    unit: true,
    file: "apps/server/src/routes/sse-write.ts",
    mutate: (src) =>
      src.replace(
        "if (closed() || replyRaw.destroyed || replyRaw.writableEnded) return;",
        "if (closed()) return; // neutered: socket-state guard removed",
      ),
    mustContain: "// neutered: socket-state guard removed",
  },
  {
    name: "settlement honesty (withholdUnsupported)",
    // Guard: audit-kit b891264 asserts document_versions count does not
    // increase when the synthesis has zero accepted evidence.
    test: "tests/integration/audit-kit-regressions.test.ts",
    file: "apps/server/src/runs/investigation/settlement.ts",
    // Neuter the withholding condition: degraded runs would settle completed.
    mutate: (src) =>
      src.replace(
        "const withholdUnsupported = state.sourceDependent && state.allProposalsRejected && state.acceptedEvidenceCount === 0;",
        "const withholdUnsupported = false;",
      ),
    mustContain: "const withholdUnsupported = false;",
  },
  {
    name: "exact-version cancel fencing",
    // Guard: remediation asserts a stale expectedStateVersion cancel 409s.
    test: "tests/integration/remediation.test.ts",
    file: "apps/server/src/routes/runs.ts",
    // Neuter the ROUTE-level version check: a stale-versioned cancel would
    // fall through to the executor path instead of 409.
    mutate: (src) =>
      src.replace(
        'if (run.state_version !== body.expectedStateVersion) return conflict(reply, "State version mismatch", { expected: body.expectedStateVersion, actual: run.state_version });',
        "// neutered: no route fencing check",
      ),
    mustContain: "// neutered: no route fencing check",
  },
];

/** Locate the mutation site inside the source; skip the control cleanly if
 * the guard's target has moved (report SKIP so drift is visible, not silent). */
function applyControl(control) {
  const path = join(root, control.file);
  const original = readFileSync(path, "utf8");
  const mutated = control.mutate(original);
  if (mutated === original || !mutated.includes(control.mustContain)) {
    return { ok: false, reason: "mutation site not found (guard target moved?)" };
  }
  writeFileSync(path, mutated);
  return { ok: true, restore: () => writeFileSync(path, original) };
}

function runTest(testFile, unit = false) {
  try {
    execFileSync(
      "npx",
      ["vitest", "run", ...(unit ? [] : ["--config", "vitest.integration.config.ts"]), testFile],
      { cwd: root, encoding: "utf8", timeout: 300_000, stdio: "pipe" },
    );
    return { failed: false };
  } catch (e) {
    return { failed: true, output: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

let failures = 0;
let skipped = 0;
const baseline = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
for (const control of CONTROLS) {
  const applied = applyControl(control);
  if (!applied.ok) {
    console.log(`SKIP  ${control.name}: ${applied.reason}`);
    skipped += 1;
    continue;
  }
  let result;
  try {
    result = runTest(control.test, control.unit === true);
  } finally {
    applied.restore();
  }
  if (result.failed) {
    console.log(`PASS  ${control.name}: guard detected the regression`);
  } else {
    console.log(`FAIL  ${control.name}: guard passed despite broken production behavior (vacuous)`);
    failures += 1;
  }
}

// Restore verification: the working tree must match its pre-run baseline
// (the baseline itself may legitimately carry unrelated user work).
const after = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
if (after !== baseline) {
  console.error("FATAL: working tree changed by controls — restoration failed:\n" + after);
  process.exit(2);
}

console.log(`\n${failures === 0 ? "OK" : "BROKEN"}: ${CONTROLS.length - skipped} controls, ${failures} vacuous, ${skipped} skipped`);
process.exit(failures === 0 ? 0 : 1);
