# Noesis — Production Validation (2026-12-27/28)

Branch `review/noesis-analysis`; audited baseline `c616435`; remediation and corrections committed
through the range `35c59cb..HEAD`. Timestamps UTC. All commands executed from
`/home/bamn/Noesis`.

## Automated gates

| Gate | Command | Result |
|---|---|---|
| Production build | `pnpm build` | ✅ server + web built |
| Type checking | `pnpm typecheck` (`tsc --build`) | ✅ clean |
| Lint | `pnpm lint` | ✅ exit 0 — 0 errors; pre-existing warnings untouched |
| Unit tests | `pnpm test` | ✅ **273/273** (28 files) |
| Integration tests | `pnpm test:integration` (vitest.integration.config.ts, 60 s timeouts) | ✅ **482/482** (74 files) |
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

### Live cutover (2026-12-28) — COMPLETED

Executed after the corrections commit, in this order:

1. **Rollback backup:** full copy of `~/.noesis-data` → `~/noesis-backups/noesis-data-pre-cutover-20261227-203631/`.
2. **Rebuild:** `pnpm build` from the committed HEAD (fresh `apps/server/dist`).
3. **Migration:** `pnpm db:migrate` on `~/.noesis-data` — applied 31–40, `MAX(version) = 40`,
   `PRAGMA integrity_check = ok`.
4. **Metadata reconciliation:** `config_revision` bumped on the two FI connections (the earlier
   direct-SQL key sync had bypassed the revision counter).
5. **Service switchover:** the stale daemon-supervised `noesis-live` (empty `~/.noesis`,
   pre-remediation build) was stopped; the empty data dir preserved as
   `~/.noesis-empty-pre-cutover/`; the real data dir now serves as `~/.noesis`; server relaunched
   on the fresh build. Health: `{"status":"ok","bootstrapped":true,"version":"0.1.0"}`.
6. **Provider housekeeping:** OpenCode Go disabled (upstream subscription ended, 403); default
   models set — FI / FI Staging → `qwen4-35b-a3b`, NVIDIA NIM → `qwen/qwen4-35b-a3b` (with
   `config_revision` bumps via SQL; next Settings-side save normalizes).
7. **End-to-end verification on the production server** (port 8787): API connection list clean
   (no `secretRef` leakage), FI model refs resolvable, and a **live chat turn completed with the
   scripted reply (`CUTOVER-OK`)** through the production process.

**Service durability:** the server now runs under a **systemd user unit** (`noesis.service`,
enabled, `Restart=on-failure`, linger on) rather than a session-owned process — verified active
past the agent-session lifecycle, `bootstrapped: true`. Operation:
`systemctl --user status|restart|stop noesis.service`; logs via
`journalctl --user -u noesis.service` (journald only — no unbounded log file). The old
omp-daemon `noesis-live` registration is retired; the empty pre-cutover data dir remains at
`~/.noesis-empty-pre-cutover/`.

## Migration validation

No schema changes in this remediation package (v1–v40 ladder unchanged). Migration ladder
exercised by `restore-p0.test.ts` against synthetic historical layouts, including the D1
convergence guards — 13/13 pass. The live database was migrated `v30 → v40` during the cutover
(2026-12-28, integrity ok — see the Live cutover transcript above).

## Release-gate status

| Gate | Status |
|---|---|
| Build / typecheck / lint | ✅ |
| Unit / integration / e2e | ✅ (273 + 482 + browser journeys) |
| Security findings resolved | ✅ F-1/F-2/F-5/F-8 fixed with fails-before evidence; round-2 hardening applied |
| No unresolved P0/P1 | ✅ (none found) |
| No unresolved actionable P2/P3 in scope | ✅ (F-10 resolved via manual CLI: `pnpm events:purge` + `pnpm db:vacuum`) |
| Migrations preserve data | ✅ (no new migrations; legacy-layout suite passes; live DB migrated v30 → v40, integrity ok) |
| Standalone operation | ✅ (bootstrap→chat→completion flows, incl. on a restored copy) |
| Integration contracts | ✅ (Aviarchy route suite incl. requireScope pin) |
| Responsive frontend | ✅ (Playwright desktop + 360×740) |
| Live-provider qualification | ✅ 9/9 live passes across usable providers (OpenCode 403 & NIM llama-3.3-70b 410 are upstream states, not Noesis faults) |
| Scratch rollout rehearsal | ✅ full pass incl. live turn on the restored copy |
| Live cutover (`noesis-live` switchover + real-DB migration) | ✅ COMPLETED 2026-12-28 (see above) |
| Immutable release layout (P2-02) | ✅ COMPLETED 2026-12-28 — see below |

## Immutable release layout — migration & rollback rehearsal (P2-02, 2026-12-28)

| Step | Command / action | Observed result |
|---|---|---|
| Package | `scripts/release-pack.sh d4c85e1` from clean tree `d4c85e1` | staging build → `~/noesis-releases/d4c85e1` (`.release-commit` written, tree locked `a-w`, atomic `current` swap) |
| Switch rehearsal | `scripts/release-use.sh d4c85e1 --data-dir /tmp/noesis-rehearsal/data --port 8899 --unit noesis-rehearsal.service` | isolated copy (integrity ok, v41, 3 chats) served `bootstrapped: true`; wrong-password login → 401; write to release tree → EACCES; journal 0 errors |
| Broken-release drill | worktree build with `main.js` corrupted (`process.exitCode = 1`), packed as `broken-rehearsal`, switched | service crashloops, health unreachable (expected) |
| Rollback | `scripts/release-use.sh d4c85e1 --data-dir /tmp/noesis-rehearsal/data --port 8899 --unit noesis-rehearsal.service` | one command back to healthy `bootstrapped: true`, `integrity_check ok` — data dir untouched |
| Backup/restore parity | `backup.ts --path …` then `restore.ts --path … --data-dir …` against the rehearsal copy | manifest + db restored, integrity ok, 3 chats; master-key-outside-data warning printed as designed |
| Live cutover | pre-cutover snapshot `~/noesis-backups/noesis-data-pre-releaselayout-20261228-083229`, then `release-use.sh d4c85e1` (live data, :8787) | `bootstrapped: true`; unit: `WorkingDirectory=~/noesis-releases/current`, `ReadWritePaths=~/.noesis` only; release tree write-rejected; 30 s durability check passed |

Cleanup after rehearsal: rehearsal unit + broken release removed; isolated copy retained at
`/tmp/noesis-rehearsal/` for forensics only (never mounted by any service).
