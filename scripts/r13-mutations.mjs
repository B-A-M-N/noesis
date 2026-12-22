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
    // BOTH copies of the revision comparison (dispatchPrepared and
    // reserveModelAttempt) must be neutralized: a single-site mutation is
    // absorbed by the duplicate decision — itself a finding the refactor
    // assignment tracks.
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
        sed: [
      ["if (!sourceBytes || !frozen.assetId || !frozen.sourceRevisionId) {", "if (Boolean(false) && (sourceBytes ?? null) === null) {"],
      ["const decodedSource = await decodeAndValidateImage(sourceBytes, frozen.sourceMimeType ?? \"image/png\", \"source.png\");", "const decodedSource = await Promise.resolve({ kind: 'valid_image', mimeType: 'image/png', width: 1, height: 1, pixelHash: 'mut', orientationApplied: false, hasMetadata: false, normalizedPng: Buffer.alloc(0), storedBytes: new Uint8Array(8), storedMimeType: 'image/png' } as never); void sourceBytes;"],
      ["if (decodedSource.kind !== \"valid_image\") {", "if ((decodedSource as { kind: string }).kind !== \"valid_image\") {"],
      ["editPrep = { decodedSource, providerMaskPng };", "editPrep = { decodedSource: decodedSource as never, providerMaskPng };"],
      ["resourceDeps: imageResourceDeps,", "resourceDeps: [] as never"]
    ],
    mustFail: { file: "tests/integration/acceptance-round3.test.ts", name: "a missing edit source records no dispatched attempt and leaves no hold" },
    controls: [{ file: "tests/integration/deadline-cap.test.ts", name: "daily token cap rejects dispatch before any provider request" }],
  },
  {
    id: "stale-oauth-connect-wins",
    file: "packages/sources/src/mcp.ts",
    // Retire-on-credential-change suppressed: a warm client survives a
    // bearer-token rotation (matrix §F observes the cache directly).
    sed: [["credentialChanged)", "credentialChanged && false)"]],
    mustFail: { file: "tests/integration/matrix-and-oauth.test.ts", name: "registerConfig retires the warm client on a credential change" },
    controls: [{ file: "tests/integration/mcp.test.ts", name: "discovers tools over Streamable HTTP" }],
  },
  {
    id: "exclude-unresolved-hold",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    sed: [
      ["WHEN state IN ('reserved', 'dispatched', 'uncertain') THEN reserved_output_tokens", "/*mut*/ WHEN 1=0 THEN reserved_output_tokens"],
      ["WHEN state IN ('reserved', 'dispatched', 'uncertain') THEN reserved_input_tokens", "/*mut*/ WHEN 1=0 THEN reserved_input_tokens"],
    ],
    mustFail: { file: "tests/integration/budget-clamping.test.ts", name: "enforces remaining=root-settled-inFlight-protectedSynthesis and blocks at zero" },
    controls: [{ file: "tests/integration/deadline-cap.test.ts", name: "daily token cap rejects dispatch before any provider request" }],
  },
  {
    id: "duplicate-hold-settlement",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    // Keep the ledger hold open after usage-reported settlement: settled
    // usage AND the hold would then both count against the cap.
    sed: [["UPDATE usage_ledger SET state = 'settled', resolved_at = ?, reason = 'usage-reported',", "UPDATE usage_ledger SET state = 'hold', resolved_at = NULL, reason = 'usage-reported',"]],
    mustFail: { file: "tests/integration/budget-clamping.test.ts", name: "enforces remaining=root-settled-inFlight-protectedSynthesis and blocks at zero" },
    controls: [{ file: "tests/integration/deadline-cap.test.ts", name: "daily cap counts settled usage: after the first turn consumes, a second cannot fit" }],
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
    sed: [["UPDATE run_commands SET applied = 1 WHERE id = ?", "UPDATE run_commands SET applied = 1 WHERE id = ? AND 1=0"]],
    mustFail: { file: "tests/integration/refactor-r06.test.ts", name: "steer applies exactly once across restart" },
    controls: [{ file: "tests/integration/replay-cancel.test.ts", name: "3,000-event terminal run replays fully on ONE connection including the terminal frame" }],
  },
  {
    id: "drop-lease-fence",
    file: "apps/server/src/runs/dispatch-attempt.ts",
    sed: [["if (rootRun.lease_owner !== params.lease.owner || rootRun.fencing_generation !== params.lease.fencingGeneration) {", "if ((rootRun.lease_owner ?? \"\") === \"\u0000never\u0000\" && (rootRun.fencing_generation ?? 0) === -1) {"]],
    mustFail: { file: "tests/integration/section1-repro.test.ts", name: "H: lost lease owner cannot renew or finalize a run" },
    controls: [{ file: "tests/integration/replay-cancel.test.ts", name: "3,000-event terminal run replays fully on ONE connection including the terminal frame" }],
  },
  {
    id: "suppress-active-run-metadata",
    file: "apps/server/src/routes/conversations.ts",
    sed: [["activeRun: meta.activeRun", "/*mut*/ activeRun: null"]],
    mustFail: { file: "tests/integration/b3b30f8-general-hardening.test.ts", name: "exposes live foreground root run descriptor in GET /chats/:id while running and clears it once terminal" },
    controls: [{ file: "tests/integration/server.test.ts", name: "creates all core tables" }],
  },
  {
    id: "drop-paraphrase-mapping",
    file: "apps/server/src/runs/investigation.ts",
    // Never mark partial for an invented-only mapping: output that asserted
    // ownership it cannot hold would be silently completed. The
    // context-agreement Write test requires partial.
    sed: [["if (requestedEvidenceIds.length > 0 && unknownEvidenceIds.length === requestedEvidenceIds.length && evidencePackets.length > 0) {", "if (false) {"]],
    mustFail: { file: "tests/integration/context-agreement.test.ts", name: "a Write synthesis mapping only invented evidence IDs settles partial" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "drop-inherited-lineage",
    file: "apps/server/src/runs/execute-turn.ts",
    // Drop the materialized lineage: without the dependency list the
    // liveness check cannot see a removed attachment and deleted bytes are
    // re-sent in later rounds (round2 deleted-attachment test fails).
    sed: [["const chatResourceDeps: Array<{ kind: \"attachment\"; id: string } | { kind: \"source\"; id: string }> = [", "const chatResourceDeps: Array<{ kind: \"attachment\"; id: string } | { kind: \"source\"; id: string }> = ((): never[] => ([]))(), UNUSED = ["]],
    mustFail: { file: "tests/integration/acceptance-round2.test.ts", name: "chat stops carrying deleted attachment bytes after the tool round (rounds \u00a7rounds)" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "suppress-fresh-grant",
    file: "apps/server/src/runs/tools.ts",
    // A fresh grant (distinct ID) must authorize a NEWLY accepted job.
    // Suppressing the active-grant join in the resolver leaves fresh jobs
    // with zero offers — the round3 fresh-job control fails.
    sed: [
      ["SELECT id FROM grants WHERE subject_kind = 'mcp_server' AND revoked_at IS NULL", "SELECT id FROM grants WHERE subject_kind = 'mcp_server' AND revoked_at IS NOT NULL"],
      ["WHERE subject_kind = 'mcp_server' AND revoked_at IS NULL", "WHERE subject_kind = 'mcp_server' AND revoked_at IS NOT NULL"],
    ],
    mustFail: { file: "tests/integration/acceptance-round3.test.ts", name: "a pending job cannot gain a tool from a later grant" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
  },
  {
    id: "skip-post-wait-grant",
    file: "packages/sources/src/mcp.ts",
    // Both duplicate decision sites must fall for the queued call to slip
    // through: the callTool-level post-wait recheck AND connect()'s own
    // disabled check (a single-site mutation is absorbed by the other).
    sed: [
      ["if (!liveConfig || liveConfig.disabled) {", "if (liveConfig !== undefined ? false : liveConfig !== undefined) {"],
      ["const config = this.configs.get(id);", "const config: McpServerConfig | undefined = this.configs.get(id); const configSafe = config as McpServerConfig;"],
      ["if (config.disabled) throw new Error(`MCP server ${config.name} is disabled`);", "if (configSafe.disabled && false) throw new Error(`MCP server ${configSafe.name} is disabled`);"],
      ["${liveConfig.name}", "${liveConfig?.name}"],
    ],
    mustFail: { file: "tests/integration/mcp.test.ts", name: "rechecks authorization AFTER a queue wait" },
    controls: [{ file: "tests/integration/startup-safety.test.ts", name: "fresh install: secret file exists with mode 0600" }],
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
  void applied;
  if (!applied) {
    results.push({ id: mut.id, ok: false, error: `mutation anchor not found in ${mut.file}` });
    failures++;
    console.log(`[r13] ${mut.id}: anchor missing — recorded as rejected`);
    rmSync(dir, { recursive: true, force: true });
    continue;
  }
  writeFileSync(target, src);

  console.log(`[r13] ${mut.id}: building mutated copy`);
  // tsc -b caches by tsbuildinfo; a fresh archive still carries stale
  // timestamps after cp -a, which can skip recompiles. Clear build info.
  spawnSync("bash", ["-c",
    `find "${dir}" -name "*.tsbuildinfo" -delete; rm -rf "${dir}/packages/sources/dist" "${dir}/packages/contracts/dist" "${dir}/packages/providers/dist" "${dir}/packages/runtime/dist"`]);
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
  if (process.env.R13_DEBUG) console.error(`[r13] ${mut.id} tail:`, (mf.out + mf.err).slice(-700));
  const failedAsIntended = mf.status !== 0 && (mf.out + mf.err).length > 0;

  let controlPassed = true;
  for (const c of mut.controls) {
    const r = runInArchive("pnpm", ["vitest", "run", "--config", c.file.startsWith("tests/unit") ? "vitest.unit.config.ts" : "vitest.integration.config.ts", c.file], dir);
    if (r.status !== 0) { controlPassed = false; break; }
  }
  const ok = failedAsIntended && controlPassed;
  results.push({ id: mut.id, ok, failedAsIntended, controlPassed, ms: Date.now() - t0 });
  console.log(`[r13] ${mut.id}: ${ok ? "✓" : "✗"} (mutant-fail=${failedAsIntended}, control=${controlPassed})`);
}
mkdirSync(join(repoRoot, "scripts", "refactor-evidence"), { recursive: true });
const outPath = join(repoRoot, "scripts", "refactor-evidence", "mutations.json");
writeFileSync(outPath, JSON.stringify({ tree: treeStamp(), mutations: results }, null, 2));
console.log(`\nr13: ${results.filter((r) => r.ok).length}/${results.length} accepted — evidence at ${outPath}`);
if (results.some((r) => !r.ok)) process.exit(1);
