# Noesis — Production Validation (2026-12-27/28)

Branch `review/noesis-analysis`; audited baseline `c616435`, remediation committed through
`2216c0e` plus the post-audit correction commit. Timestamps UTC. All commands executed from
`/home/bamn/Noesis`.

## Automated gates

| Gate | Command | Result |
|---|---|---|
| Production build | `pnpm build` | ✅ server + web built |
| Type checking | `pnpm typecheck` (`tsc --build`) | ✅ clean |
| Lint | `pnpm lint` | ✅ exit 0 — 0 errors; pre-existing warnings untouched |
| Unit tests | `pnpm test` | ✅ **265/265** (27 files) |
| Integration tests | `pnpm test:integration` (vitest.integration.config.ts, 60 s timeouts) | ✅ **477/477** (74 files) |
| Diff hygiene | `git diff --check` | ✅ clean |

(Baseline at `c616435` was 255 unit / 464 integration; the delta is this package's new suites.)

## Regression verification (fails-before / passes-after)

- **F-1 test:** with the source fix stashed, the integration F-1 case FAILED:
  `Set-Cookie …; HttpOnly; SameSite=Lax` contained no `Secure` against a `trustProxy: true`
  server. With the fix applied it passes.
- **F-8 round 2 (post-audit):** the original probe only sent unauthenticated requests (globally
  401) — a route missing `requireScope` would have passed it. The tightened probe mints a
  scope-less `nsp_` principal directly in the database and asserts **403 +
  `error.code === "insufficient_scope"`** on every registered integration route (auto-HEAD
  handlers normalized to their GET contract). This is the test that actually pins scope drift.
- **F-2 round 2:** machine-principal (`nsp_`) bearer tokens are asserted **403** on all three
  service-principal management routes.
- **New suites:** `tests/unit/security-hardening.test.ts` (10), `tests/integration/security-hardening.test.ts` (6),
  `tests/integration/events-purge.test.ts` (7, incl. end-to-end CLI execution of
  `events-purge.ts` and `vacuum.ts` via `tsx` against a real data dir).

## Runtime scenario verification (isolated `buildServer()` instances)

| Scenario | Evidence | Level |
|---|---|---|
| Clean startup + bootstrap + login + chat streaming | `tests/integration/api.test.ts` + live probes | integration (real HTTP + scripted provider) |
| Chat run persistence after completion (events growth) | empirical probe: 50-chunk stream → 1 delta row, 4 total events | integration probe |
| Lease-expiry root/child recovery | `review-proof`/`remediation` suites + `worker.ts` re-read | integration |
| Provider malformed/partial streams, usage frames | provider + streaming integration suites | integration (simulated provider) |
| External orchestration lifecycle | `aviarchy-worker-e2e.test.ts` + route guard probes | integration |
| Cookie Secure derivation under proxy config | F-1 integration case | integration |
| Principal-mgmt authz (unauth 401 / nsp_ 403 / owner 200) | F-2 integration cases | integration |
| Integration scope enforcement (scope-less principal → 403 insufficient_scope, all routes) | F-8 round-2 case | integration |
| Backup/restore incl. legacy layouts | `restore-p0.test.ts` 13/13 | integration |
| Mobile 360×740 + desktop browser journeys | `pnpm test:e2e` (Playwright) | browser |
| Redaction unit contract incl. separator-normalized keys | F-5 unit cases | unit |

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

Key-state note: the FI keys originally stored in the vault were stale (401 both pools); the
current keys from the owner's omp config were used for qualification and have since been synced
into the vault (verified by decrypt-roundtrip and a live vault-key chat completion).

### Rollout rehearsal (2026-12-28, owner-authorized) — PASSED

1. Offline `pnpm backup` of the real data dir (`/home/bamn/.noesis-data`) → verified snapshot.
2. `pnpm restore` into an empty scratch dir (verifier: versioned manifest, digests, schema range,
   integrity, FKs).
3. Booted the **restored copy** as a live server with the operator master key:
   `health` = ok, `bootstrapped: true` (no re-setup).
4. Sanitized-backup contract observed, not assumed: password verifier preserved byte-identical
   (wrong-password attempt → structured 401), connection `secret_ref` stripped, connections
   disabled, service-principal token hashes sanitized.
5. Reauthorization path on the restored copy: created a fresh connection (201) with a current
   provider key.
6. Live inference **on the restored instance**: chat turn completed with the scripted reply
   (`REHEARSAL-OK`) via FI staging.

**Still pending (the actual cutover):** migrating the live `~/.noesis-data` database
(`MAX(schema_migrations.version)` was 30 at audit time → 40 after `pnpm db:migrate`), and
switching the `noesis-live` service (currently pointing at an empty `~/.noesis`) to the real data
dir. Neither was authorized for this session.

## Migration validation

No schema changes in this remediation package (v1–v40 ladder unchanged). Migration ladder
exercised by `restore-p0.test.ts` against synthetic historical layouts, including the D1
convergence guards — 13/13 pass. The live DB migration itself is part of the pending cutover.

## Release-gate status

| Gate | Status |
|---|---|
| Build / typecheck / lint | ✅ |
| Unit / integration / e2e | ✅ (265 + 477 + browser journeys) |
| Security findings resolved | ✅ F-1/F-2/F-5/F-8 fixed with fails-before evidence; round-2 hardening applied |
| No unresolved P0/P1 | ✅ (none found) |
| No unresolved actionable P2/P3 in scope | ✅ (F-10 resolved via manual CLI: `pnpm events:purge` + `pnpm db:vacuum`) |
| Migrations preserve data | ✅ (no new migrations; legacy-layout suite passes; live-DB migration pending cutover) |
| Standalone operation | ✅ (bootstrap→chat→completion flows, incl. on a restored copy) |
| Integration contracts | ✅ (Aviarchy route suite incl. requireScope pin) |
| Responsive frontend | ✅ (Playwright desktop + 360×740) |
| Live-provider qualification | ✅ 9/9 live passes across usable providers (OpenCode 403 & NIM llama-3.3-70b 410 are upstream states, not Noesis faults) |
| Scratch rollout rehearsal | ✅ full pass incl. live turn on the restored copy |
| Live cutover (`noesis-live` switchover + real-DB migration) | ⛔ pending owner authorization |
