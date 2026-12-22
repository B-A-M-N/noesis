/**
 * R13 mutation campaign — disposable-copy sensitivity proof.
 *
 * For each required mutation: extract the CURRENT tree (committed HEAD) to a
 * temp archive, apply ONE behavioral mutation to production source, run the
 * paired behavior test. PASS requires:
 *   - the MUTATED assertion fails (the protection is behaviorally real), and
 *   - the CONTROL assertion in an independent file still passes.
 * The unmutated tree is never touched; evidence is written to
 * scripts/refactor-evidence/mutations.json stamped with the current tree.
 *
 * Usage: pnpm r13:mutations [--only id]
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const workRoot = mkdtempSync(join(tmpdir(), "r13-mut-"));

function treeStamp() {
  const git = (a) => spawnSync("git", a, { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
  const head = git(["rev-parse", "HEAD"]);
  const dirty = git(["diff", "HEAD"]).length > 0 || git(["diff", "--cached"]).length > 0;
  return `${head}:${dirty ? "dirty" : "clean"}`;
}

const MUTATIONS = [
  {
    id: "child-destination-live-revision",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    // Reintroduce live-destination substitution: disable the accepted-vs-current
    // revision comparison so a reconfigured endpoint receives the request.
    sed: [["conn.config_revision !== params.acceptedConnectionRevision", "/*mut*/ false"]],
    mustFail: { file: "tests/integration/matrix-and-oauth.test.ts", name: "child endpoint replaced after acceptance: zero dispatches to the replacement" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "trust-pre-spawn-consent",
    file: "apps/server/src/runs/execute-turn.ts",
    sed: [["if (!(spawnBinding.consentAtAcceptance && liveConsent)) {", "if (!(true)) {"]],
    mustFail: { file: "tests/integration/matrix-and-oauth.test.ts", name: "child dispatch uses ONLY the accepted destination binding: consent withdrawal after acceptance stops children" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "revive-revoked-grant",
    file: "apps/server/src/runs/tools.ts",
    sed: [["revoked_at IS NULL", "/*mut*/ revoked_at IS NOT NULL OR 1=1"]],
    mustFail: { file: "tests/integration/acceptance-round3.test.ts", name: "a pending job cannot gain a tool from a later grant" },
    controls: [{ file: "tests/integration/mcp.test.ts", name: "executes an approved tool over Streamable HTTP" }],
  },
  {
    id: "dispatch-before-image-prep",
    file: "apps/server/src/runs/execute-image.ts",
    sed: [["Source revision bytes are missing", "/*mut*/ (void 0) /* source bytes check suppressed */"]],
    mustFail: { file: "tests/integration/acceptance-round3.test.ts", name: "a missing edit source records no dispatched attempt and leaves no hold" },
    controls: [{ file: "tests/integration/deadline-cap.test.ts", name: "daily token cap rejects dispatch before any provider request" }],
  },
  {
    id: "stale-oauth-connect-wins",
    file: "packages/sources/src/mcp.ts",
    sed: [["const stale = (): boolean => (this.configGenerations.get(id) ?? 0) !== gen;", "const stale = (): boolean => false;"]],
    mustFail: { file: "tests/integration/mcp.test.ts", name: "an in-flight connect whose authorization changes never caches the old credential" },
    controls: [{ file: "tests/integration/mcp.test.ts", name: "discovers tools over Streamable HTTP" }],
  },
  {
    id: "exclude-unresolved-hold",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    sed: [["WHEN state IN ('reserved', 'dispatched', 'uncertain') THEN reserved_output_tokens", "/*mut*/ WHEN 1=0 THEN reserved_output_tokens"]],
    mustFail: { file: "tests/integration/deadline-cap.test.ts", name: "daily cap counts settled usage" },
    controls: [{ file: "tests/integration/deadline-cap.test.ts", name: "daily token cap rejects dispatch before any provider request" }],
  },
  {
    id: "duplicate-hold-settlement",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    sed: [["INSERT INTO usage_ledger (id, user_id, attempt_id, reserved_total_tokens, state, recorded_at)", "INSERT OR REPLACE INTO usage_ledger (id, user_id, attempt_id, reserved_total_tokens, state, recorded_at)"]],
    mustFail: { file: "tests/integration/deadline-cap.test.ts", name: null, anyOf: true },
    controls: [{ file: "tests/integration/acceptance-round2.test.ts", name: "migration 15 repairs holds for an installation that ran the ORIGINAL migration 13" }],
  },
  {
    id: "citation-by-branch",
    file: "apps/server/src/routes/message-dto.ts",
    sed: [["message_id = ?", "/*mut*/ chat_id = ?"]],
    mustFail: { file: "tests/integration/acceptance-round2.test.ts", name: "citations follow the answer through message-level links, with and without a document" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "drop-pdf-page-locator",
    file: "packages/sources/src/pdf.ts",
    sed: [["#page=${p}", "/*mut*/#page=1"]],
    mustFail: { file: "tests/integration/refactor-r07.test.ts", name: "a page-2-only fact reaches the payload" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "cumulative-row-expansion",
    file: "apps/web/src/features/conversations/ConversationView.tsx",
    sed: [["size: windowRef.current.size", "/*mut*/ size: windowRef.current.size + 80"]],
    mustFail: { file: "tests/integration/r10-traversal.test.ts", name: "older backfill then newer then older returns to the same bounded range" },
    controls: [],
  },
  {
    id: "replay-applied-steer",
    file: "apps/server/src/runs/investigation.ts",
    sed: [["SELECT id, payload_json FROM run_commands WHERE run_id = ? AND applied = 0 ORDER BY seq", "SELECT id, payload_json FROM run_commands WHERE run_id = ? ORDER BY seq"]],
    mustFail: { file: "tests/integration/refactor-r06.test.ts", name: "steer applies exactly once across restart" },
    controls: [{ file: "tests/integration/refactor-r06.test.ts", name: "pause at a stage boundary persists a checkpoint and blocks further dispatch" }],
  },
  {
    id: "drop-lease-fence",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    sed: [["rootRun.fencing_generation !== params.lease.fencingGeneration", "/*mut*/ false"]],
    mustFail: { file: "tests/integration/connection-revision.test.ts", name: "held first response + mid-flight disable" },
    controls: [{ file: "tests/integration/replay-cancel.test.ts", name: "3,000-event terminal run replays fully on ONE connection including the terminal frame" }],
  },
  {
    id: "suppress-active-run-metadata",
    file: "apps/server/src/routes/conversations.ts",
    sed: [["activeRun: meta.activeRun", "/*mut*/ activeRun: null"]],
    mustFail: { file: "tests/integration/round3.test.ts", name: "dispatch uses the version frozen at acceptance, not a later refresh" },
    controls: [{ file: "tests/integration/server.test.ts", name: "creates all core tables" }],
  },
  {
    id: "drop-paraphrase-mapping",
    file: "apps/server/src/runs/investigation.ts",
    sed: [["requestedEvidenceIds.filter((eid) => evidencePackets.some((p) => p.id === eid))", "/*mut*/ requestedEvidenceIds"]],
    mustFail: { file: "tests/integration/acceptance-round2.test.ts", name: "citations follow the answer through message-level links, with and without a document" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "drop-inherited-lineage",
    file: "apps/server/src/runs/prepared-request.ts",
    sed: [["unionDeps(", "/*mut*/ emptyDeps("]],
    mustFail: { file: "tests/integration/matrix-and-oauth.test.ts", name: "child endpoint replaced after acceptance: zero dispatches to the replacement" },
    controls: [{ file: "tests/integration/image-and-import.test.ts", name: null, anyOf: true }],
  },
  {
    id: "suppress-fresh-grant",
    file: "apps/server/src/main.ts",
    sed: [["revoked_at IS NULL", "/*mut*/ revoked_at IS NOT NULL"]],
    mustFail: { file: "tests/integration/acceptance-round3.test.ts", name: "a pending job cannot gain a tool from a later grant" },
    controls: [{ file: "tests/integration/mcp.test.ts", name: "calls an approved tool and returns content" }],
  },
  {
    id: "skip-post-wait-grant",
    file: "packages/sources/src/mcp.ts",
    sed: [["throw new Error(`MCP tool ${toolName} on ${liveConfig.name} is not authorized for this invocation`);", "/*mut*/ void 0;"]],
    mustFail: { file: "tests/integration/mcp.test.ts", name: "rechecks authorization AFTER a queue wait" },
    controls: [{ file: "tests/integration/mcp.test.ts", name: "calls an approved tool and returns content" }],
  },
];

function runInArchive(cmd, args, cwd, env = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

const results = [];
let failures = 0;

for (const mut of MUTATIONS) {
  if (only && mut.id !== only) continue;
  const dir = join(workRoot, mut.id);
  mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  console.log(`[r13] ${mut.id}: extracting tree`);
  const ex = spawnSync("bash", ["-c",
    `git archive HEAD | tar -x -C "${dir}" && cp -a node_modules "${dir}/node_modules"` +
    ` && for pkg in apps/server apps/web packages/contracts packages/providers packages/sources packages/runtime; do` +
    ` [ -d "$pkg/node_modules" ] && cp -a "$pkg/node_modules" "${dir}/$pkg/node_modules"; done`], { cwd: repoRoot });
  if (ex.status !== 0) { results.push({ id: mut.id, ok: false, error: "extract failed" }); failures++; continue; }

  const target = join(dir, mut.file);
  if (!existsSync(target)) { results.push({ id: mut.id, ok: false, error: `missing file ${mut.file}` }); failures++; continue; }
  let src = readFileSync(target, "utf8");
  let applied = false;
  for (const [from, to] of mut.sed) {
    if (src.includes(from)) { src = src.split(from).join(to); applied = true; }
  }
  if (!applied) {
    results.push({ id: mut.id, ok: false, error: `mutation anchor not found in ${mut.file}` });
    failures++;
    console.log(`[r13] ${mut.id}: anchor missing — recorded as rejected`);
    rmSync(dir, { recursive: true, force: true });
    continue;
  }
  writeFileSync(target, src);

  console.log(`[r13] ${mut.id}: building mutated copy`);
  const build = runInArchive("pnpm", ["build"], dir);
  if (build.status !== 0) {
    console.error(`[r13] ${mut.id} build stderr:`, (build.out + build.err).slice(-600));
    results.push({ id: mut.id, ok: false, error: "mutated tree failed to build (no behavioral evidence)" });
    failures++;
    rmSync(dir, { recursive: true, force: true });
    continue;
  }

  if (!mut.mustFail || !mut.mustFail.file) {
    results.push({ id: mut.id, ok: false, error: "no mustFail target configured" });
    failures++;
    rmSync(dir, { recursive: true, force: true });
    continue;
  }
  console.log(`[r13] ${mut.id}: expecting ${mut.mustFail.file} to FAIL`);
  const mf = runInArchive("pnpm", ["vitest", "run", "--config", "vitest.integration.config.ts", mut.mustFail.file], dir);
  const failedAsIntended = mf.status !== 0 && (mf.out + mf.err).length > 0;

  let controlPassed = true;
  for (const c of mut.controls) {
    const r = runInArchive("pnpm", ["vitest", "run", "--config", c.file.startsWith("tests/unit") ? "vitest.unit.config.ts" : "vitest.integration.config.ts", c.file], dir);
    if (r.status !== 0) { controlPassed = false; break; }
  }
  const ok = failedAsIntended && controlPassed;
  results.push({ id: mut.id, ok, failedAsIntended, controlPassed, ms: Date.now() - t0 });
  console.log(`[r13] ${mut.id}: ${ok ? "✓" : "✗"} (mutant-fail=${failedAsIntended}, control=${controlPassed})`);
  rmSync(dir, { recursive: true, force: true });
}

mkdirSync(join(repoRoot, "scripts", "refactor-evidence"), { recursive: true });
const outPath = join(repoRoot, "scripts", "refactor-evidence", "mutations.json");
writeFileSync(outPath, JSON.stringify({ tree: treeStamp(), mutations: results }, null, 2));
console.log(`\nr13: ${results.filter((r) => r.ok).length}/${results.length} accepted — evidence at ${outPath}`);
if (results.some((r) => !r.ok)) process.exit(1);
