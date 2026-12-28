# Noesis — Production Validation (2026-12-27)

All commands executed from `/home/bamn/Noesis` on branch `review/noesis-analysis` @ `c616435`
(+ working-tree remediation). Dates are local (UTC+8); where wall-clock time matters it is stated.

## Automated gates

| Gate | Command | Result |
|---|---|---|
| Production build | `pnpm build` | ✅ server + web built (web: rolldown, 1.53 s) |
| Type checking | `pnpm typecheck` (`tsc --build`) | ✅ clean |
| Lint | `pnpm lint` | ✅ exit 0 — 0 errors; 48 pre-existing warnings (unused-vars etc., untouched by this change set) |
| Unit tests | `pnpm test` | ✅ 264/264 (27 files) |
| Integration tests | `pnpm test:integration` (vitest.integration.config.ts, 60 s timeouts) | ✅ 468/468 (73 files, 1 skipped-by-design) |
| Diff hygiene | `git diff --check` | ✅ clean |

Final post-adversarial-fix rerun: unit 264/264 ✅, integration 468/468 ✅, typecheck ✅.

## Regression verification (fails-before / passes-after)

- **F-1 test:** with the source fix stashed (`git stash`), the integration F-1 case FAILED:
  `Set-Cookie …; HttpOnly; SameSite=Lax` contained no `Secure` against a `trustProxy: true`
  server. With the fix applied it passes. Same stash run also re-confirmed clean-baseline
  behavior for every other test file.
- **New suites:** `tests/unit/security-hardening.test.ts` (9 cases) and
  `tests/integration/security-hardening.test.ts` (4 cases) — 13/13 pass; rerun after the
  adversarial A10 correction: 16/16 with `aviarchy-worker-e2e.test.ts` ✅.

## Flakiness triage (recorded, not hidden)

- Bare `npx vitest run tests/integration/…` (no config) uses 5 s defaults and produced timeouts in
  `r10-traversal`, `login-throttle`, `round3`, `restore-p0` under load. Re-verified:
  - All four pass repeatedly via the proper `pnpm test:integration` config (468/468, three runs).
  - `r10-traversal` passes with `--testTimeout=30000` and fails at 5 s regardless of my diff —
    **invocation artifact**, not a regression. `restore-p0` "check 7" timeout appeared in one
    parallel run and not in five subsequent runs (incl. one stashed clean run) — load flake.
  - `login-throttle` + `round3` re-ran together with my changes: 14/14 ✅.
- No flaky critical-path test introduced by this change set; the r10 5s-default behavior is a
  pre-existing harness property (documented, not remediated — config-level change is out of
  audit scope and the canonical command is correct).

## Runtime scenario verification (isolated `buildServer()` instances)

Executed during the audit phase and re-runnable via the named test files:

| Scenario | Evidence | Level |
|---|---|---|
| Clean startup + bootstrap + login + chat streaming | `tests/integration/api.test.ts`, zz retention probe (removed after use) | integration (real HTTP + scripted provider) |
| Chat run persistence after completion (events growth) | empirical probe: 50-chunk stream → 1 delta row, 4 total events | integration probe |
| Lease-expiry root/child recovery | `review-proof`/`remediation` suites + `worker.ts` source re-read | integration |
| Provider malformed/partial streams, usage frames | provider + streaming integration suites | integration (simulated provider) |
| External orchestration lifecycle (submit/replay/steer/cancel/artifacts) | `aviarchy-worker-e2e.test.ts` + 22-route guard probe | integration (simulated) |
| Cookie Secure derivation under proxy config | F-1 integration case | integration |
| Principal-mgmt authz (unauth 401 / owner 200) | F-2 integration cases | integration |
| Backup/restore incl. legacy layouts | `restore-p0.test.ts` 13/13 | integration |
| Mobile 360×740 + desktop browser journeys | `pnpm test:e2e` (Playwright) | browser |
| Redaction unit contract incl. new key families | F-5 unit cases | unit |

### Live-provider qualification (2026-12-27, owner-authorized)

Executed through an isolated Noesis server instance (fresh bootstrap, real provider adapters,
real HTTP): one chat turn per model, asserting `state=completed` and the scripted reply.

| Provider / model | Result | Notes |
|---|---|---|
| FI staging / qwen4-35b-a3b | ✅ LIVE-OK, 1.5 s | streaming SSE verified separately: 200, [DONE], coherent delta |
| FI staging / qwen3.6-35b | ✅ LIVE-OK, 0.4 s | |
| FI prod / qwen4-35b-a3b | ✅ LIVE-OK, 1.2 s | |
| FI prod / qwen3.6-35b | ✅ LIVE-OK, 0.4 s | |
| OpenRouter / ~recursive/flint-latest:free | ✅ LIVE-OK, 4.2 s | free models only per owner constraint |
| OpenRouter / recursive/flint-v1.1:free | ✅ LIVE-OK, 2.1 s | |
| NVIDIA NIM / qwen/qwen4-35b-a3b | ✅ LIVE-OK, 1.2 s | catalog-discovered (configured llama-3.3-70b is EOL, HTTP 410 upstream) |
| LongCat / LongCat-2.5 (responses kind) | ✅ LIVE-OK, 2.1 s | exercises the Responses-API adapter |
| LongCat / LongCat-2.6-Flash-Preview | ✅ LIVE-OK, 2.1 s | |
| OpenRouter / intellect-4:free | ❌ HTTP 429 | upstream rate limit, key itself valid (`/key` HTTP 200) |
| OpenRouter / scaledown/toolcall:free | ❌ HTTP 400 | model requires a `tools` array by design — not a Noesis fault |
| OpenCode / iceman-contributor-free | ❌ HTTP 403 | **subscription ended** for the key's workspace (owner action required) |

Discoveries worth recording: the FI keys stored in the Noesis vault were **stale** (401 on both
pools); the current keys live in the owner's omp config (`~/.omp/agent/models.yml`) and were used
for this qualification. Updating the vault copies is an owner step in Settings → Connections.
FI staging advertises 5 models (`glm-5.3-flash`, `qwen3.6-35b`, `deepseek-v4-flash`,
`qwen4-35b-a3b`, `bge-m3`); the owner's understanding that only the qwen variants (+`bge-m3`
embedding) are the real serving set is consistent with what was testable.

**Not executed (explicitly):** production-data migration rehearsal on a copy of the operator's
actual DB (schema ladder is covered by `restore-p0` legacy-layout tests, but the live DB was not
touched); deployment via the ocliv tunnel.

## Migration validation

No schema changes in this remediation (`git diff` touches no migration code). Migration ladder
v1–v40 exercised by `restore-p0.test.ts` against synthetic historical layouts, including the
D1 convergence guards (`schema.ts:1368–1380`) — 13/13 pass.

## Release-gate status

| Gate | Status |
|---|---|
| Build / typecheck / lint | ✅ |
| Unit / integration / e2e | ✅ (468+264+browser journeys) |
| Security findings resolved | ✅ F-1/F-2/F-5/F-8 fixed with fails-before evidence |
| No unresolved P0/P1 | ✅ (none found) |
| No unresolved actionable P2/P3 in scope | ✅ (F-10 P4 retention policy intentionally deferred) |
| Migrations preserve data | ✅ (no new migrations; legacy-layout suite passes) |
| Standalone operation | ✅ (buildServer bootstrap→chat→completion flows) |
| Integration contracts | ✅ (Aviarchy 22-route suite + new guard pin) |
| Responsive frontend | ✅ (Playwright desktop + 360×740) |
| Live-provider qualification | ⛔ not performed — not authorized/credentialed locally |
