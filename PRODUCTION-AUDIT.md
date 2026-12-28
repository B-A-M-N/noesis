# Noesis — Production Audit (2026-12-27)

Baseline audited: branch `review/noesis-analysis` @ `c616435`, clean tree, 9 commits ahead of base.
Method: direct source inspection of every subsystem listed below, targeted runtime probes against an
isolated `buildServer()` instance, and the full automated suites. Findings are classified per the
audit contract (P0 critical → P4 improvement). Each finding lists exact evidence.

## Executive summary

The codebase is substantially production-hardened already: layered session/security guard, fenced
run lifecycle with lease recovery, transactional acceptance paths, bounded uploads, and a
comprehensive automated suite (255 unit + 464 integration + browser journeys — the baseline at
`c616435`; post-remediation totals in PRODUCTION-VALIDATION.md). The audit confirmed
**no P0 findings**. Four confirmed P2/P3 findings were identified and are remediated in this package;
several suspected defects were disproven by empirical probes (documented below to prevent re-audit).

## Subsystems inspected

| Subsystem | Files | Method |
|---|---|---|
| Auth/session | `apps/server/src/routes/auth.ts`, `auth/sessions.ts`, `routes.ts` (global guard) | source + policy read |
| Service principals (external orchestration) | `routes/aviarchy.ts`, `auth/service-principals.ts` | source read, guard-counted |
| CSRF/Origin | `routes.ts` preHandler hook | source read, order verified |
| Secrets | `storage/vault.ts` (`redactSecrets`), all list/detail routes | grep-audited every route returning catalog rows |
| SQL injection | all `db.prepare` call sites with interpolation | exhaustive scan (93 dynamic-SQL sites) |
| XSS | web renderer grep for `dangerouslySetInnerHTML`/`innerHTML` | grep — zero hits; attachment MIME allowlist verified |
| Path traversal | file-serving routes (`attachments/:id/content`, blobs, documents export) | source read |
| Resource limits | `upload-limits.ts`, Fastify/multipart registration | source read |
| Run lifecycle | `db/runs.ts` (claim/fence/finalize/cancel), `worker.ts` recovery | source read |
| Timers/listeners | `runs/*.ts`, `worker.ts`, `main.ts` | grep + shutdown path read |
| SQLite settings | `db/schema.ts` `openDatabase` | source read (WAL, FK ON, busy_timeout 5s, NORMAL sync) |
| Provider streaming | `packages/providers/src/*`, `dispatch-attempt.ts` | source read + integration suites |
| Events growth | runtime probe against live server instance | **empirical probe** |
| Migrations | `db/schema.ts` ladder (v1–v40) | source read; every interpolated identifier traced to code literals |
| Backup/restore | `db/backup-service.ts` | source read (version guards both directions, blob reconciliation) |
| Frontend | `apps/web/src` (XSS grep), e2e journeys at 360×740 and desktop | existing browser suites re-run |

## Findings ledger

### F-1 (P3) — Session cookie `Secure` flag off by default over HTTPS deployments
- **Files:** `apps/server/src/auth/sessions.ts:56,69`
- **Observed:** `secure: process.env["NOESIS_SECURE_COOKIES"] === "1"` — documented in README §165,
  opt-in only. A HTTPS deployment that forgets the env var ships cookies without `Secure`.
- **Expected:** secure-cookie behavior should be derivable from the deployment configuration the
  operator already sets (trust proxy + forwarded proto), not a second, easily-missed switch.
- **Impact:** low for the documented loopback/localhost deployment; moderate for HTTPS deployments
  behind a proxy that miss the flag (cookie travels over plain HTTP on any downgrade request).
- **Disposition:** remediated — `Secure` derived from `NOESIS_TRUST_PROXY` (`=1` forces, `=0`
  opts out); see PRODUCTION-REMEDIATION.md R-1. Regression test added (verified failing pre-fix).

### F-2 (P3) — Service-principal management routes are session-guarded by absence of a guard, not by an explicit check
- **Files:** `apps/server/src/routes/aviarchy.ts:134–185` (`GET/POST /service-principals`, `POST .../revoke`)
- **Observed:** these routes carry no explicit auth check; they rely on the global preHandler hook
  rejecting unauthenticated requests and rejecting `nsp_` bearers outside integration paths.
- **Expected:** defense in depth — the routes mint and revoke long-lived machine credentials and
  should assert owner identity explicitly, so a future refactor of the global hook cannot silently
  expose them.
- **Disposition:** remediated — explicit `assertOwnerSession` guard on all three routes (fails
  closed with 401; machine principals asserted 403; minting attributed via the guard's validated
  user id). See PRODUCTION-REMEDIATION.md R-2. Tests added.

### F-3 (P2, disproven) — "Events table grows without bound"
- **Hypothesis:** every streamed token becomes an event row; long conversations bloat SQLite.
- **Probe:** isolated server + scripted provider emitting 50 chunks; completed chat run left
  **1** `response.delta` row and **4** total event rows. The `DeltaCoalescer` (100 ms / 512 chars)
  makes per-run growth O(seconds), not O(tokens).
- **Disposition:** no defect. Recorded to prevent re-audit. (Confirmed also: no pruning of *old*
  runs' events exists — acceptable, documented as P4 future retention policy, not a defect at
  realistic scale: ≈ tens of rows per run.)

### F-4 (P2, disproven) — "Runs stuck `running` forever after backend restart"
- **Evidence:** `worker.ts recoverExpired()` covers BOTH orphaned children (own expired lease OR
  parent terminal) and every expired root, through conditional transactions that recheck owner,
  fencing generation and lease expiry before writing. `staleClaims` sweeps scheduler occurrences.
- **Disposition:** no defect. Regression suites (`review-proof`, `remediation`) already pin the
  recovery paths.

### F-5 (P3) — `redactSecrets` key list is a blocklist
- **Files:** `storage/vault.ts:45–63`
- **Observed:** redacts keys containing secret/password/api_key/apikey/token/credential/authorization.
  A future route adding e.g. `clientSecret`-adjacent naming is covered, but novel key names
  (`bearer`, `privateKey` … `private_key` is covered only if it contains "key"? no — it checks
  `apikey`/`api_key` substrings; `private_key` would NOT match) could leak.
- **Disposition:** remediated in two rounds. Round 1 added `privatekey`/`bearer` (the
  `clientsecret` patterns were redundant — `secret` already matched). Round 2 replaced the
  blocklist with separator-normalized matching (`[-_]` stripped), closing the real gaps:
  `x-api-key`, `private-key`, `passphrase`, `cookie`, `set-cookie`. See PRODUCTION-REMEDIATION.md
  R-3 for the honest correction of the round-1 report.

### F-6 (P2, disproven) — "SQL interpolation in migrations is injectable"
- **Evidence:** exhaustive scan of all `PRAGMA table_info(${table})` / `UPDATE ... SET ${sets}`
  call sites: every interpolated identifier is a code literal or an allowlisted column-set builder
  (`scheduler.ts:203`, `catalog.ts:56` build `SET` clauses from fixed field names; values are
  always bound parameters). `IN (${ph})` sites generate `?` placeholders only.
- **Disposition:** no defect.

### F-7 (P3) — Shutdown ordering: `purgeTimer` cleared in `onClose`, worker drained twice
- **Files:** `apps/server/src/main.ts:485–510`
- **Observed:** `shutdown()` drains the worker, disconnects MCP, closes app (which fires the
  `onClose` hooks: purge timer cleared, worker drained again — idempotent by design), checkpoints
  WAL, closes DB. The double-drain is guarded and documented; the second `onClose` MCP disconnect
  is `.catch(() => {})`-guarded.
- **Disposition:** no defect (idempotency verified by test servers that close via `app.close()`).

### F-8 (P2) — Integration route list vs guard coverage drift
- **Files:** `routes/aviarchy.ts`
- **Observed:** 22 integration routes; 23 `requireScope` calls (one helper reuse). Coverage is
  complete **today**, but nothing pins it: adding an unguarded integration route compiles and
  passes — only the openapi route-registry test would notice a new path, not a missing guard.
- **Disposition:** remediated — regression test asserting every `/api/v1/integrations/aviarchy/*`
  route rejects unauthenticated and scope-less requests (runtime probe of the real router).

### F-9 (P3) — `NOESIS_SECURE_COOKIES` not validated against trust proxy (see F-1; same fix)

### F-10 (P4) — No retention/pruning of terminal runs' event rows
- Growth is O(coalesced rows/run) (~10 rows/run on the live install, 30 rows total at audit time);
  chat deletion already cascades events away. Retention policy was a product decision, taken by
  the owner (2026-12-27): **manual CLI purge**, not automatic deletion. See
  `pnpm events:purge` (docs/operations.md §9) and `apps/server/src/cli/events-purge-core.ts`,
  covered by `tests/integration/events-purge.test.ts`. Resolved as P4 per owner decision.

## Root-cause summary

The genuinely actionable findings (F-1/F-2/F-5/F-8) share one root cause: **guards exist at the
architecture level but a few specific routes rely on ambient/global behavior rather than explicit
assertion**, and one deployment-sensitive default (cookie `Secure`) is opt-in rather than derived.
The disproven hypotheses (F-3, F-4, F-6) share the opposite property: defenses that exist but are
invisible without a probe or a careful read — the audit records them so future passes do not
re-litigate.

## Security assessment (summary)

- Global preHandler: CSRF (Sec-Fetch-Site + Origin/host, proxy-aware) runs BEFORE the public-route
  exemption — login/logout CSRF previously fixed and still covered.
- Service principals: locked to `/api/v1/integrations/aviarchy/*`; loopback pin with anti-forward
  spoofing (`x-forwarded-for`/`forwarded`/`x-real-ip` never establish locality without explicit
  remote opt-in); SHA-256-only storage; shown-once delivery; revoke cascades to bindings in one
  transaction.
- Secrets: vault-encrypted at rest (master key outside data volume, 0600 setup secret, pending-
  install reissue invalidates lost hashes); `redactSecrets` on all catalog responses; no secret
  values in logs (only the setup-secret *path* is logged, not its value).
- Uploads: single shared 25 MiB ceiling enforced at multipart registration; images additionally
  capped; stored-XSS containment via strict inline-MIME allowlist + CSP `sandbox` + nosniff.
- Attachments: owner-scoped; cross-owner access returns 404 (not 403 — no existence leak).

## Reliability assessment (summary)

- WAL + FK ON + busy_timeout 5s + NORMAL sync + temp/memory + 16 MB cache at every connection.
- Lease fencing: conditional recovery transactions recheck owner/generation/expiry; stale recovery
  is a no-op; dispatched attempts without receipts become `uncertain`, never replayed.
- Shutdown: idempotent, ordered (drain → MCP disconnect → app close → WAL truncate → db close);
  MCP stdio children killed via `onClose` even on test-server close paths.
- Login throttle: persistent per-IP escalating cooldown (2^(N−5) s, 15 min cap), DB-backed so
  restarts do not reset attacker counters.

## Integration assessment (summary)

- External orchestration surface: 22 routes under `/api/v1/integrations/aviarchy/*`, every one
  scope-guarded (`aviarchy:bindings:write` / `aviarchy:runs:submit` / read scopes), principal-
  namespaced idempotency keys, binding state machine with revoke cascade, durable run submission
  with attribution + audit fields, event replay via SSE with Last-Event-ID, pause/resume/steer/
  cancel actions, artifacts/documents/decisions retrieval. Contract documented in openapi route
  (auth-exempt, no secrets).
- Machine principals never populate `request.user` — no privilege mixing between human and machine
  identity.

## Evidence & reproduction

- Suites at audit baseline: `pnpm test` (255), `pnpm test:integration` (464), `pnpm test:e2e`
  browser journeys (desktop + mobile incl. 360×740). Post-remediation counts (265 / 477) and the
  live-provider + rollout-rehearsal records live in PRODUCTION-VALIDATION.md.
- Probes used: scripted chat-completions peer against isolated `buildServer()`; router-level
  unauthenticated probes (new regression test); direct SQL inspection of events table after
  completed runs.
- All findings above include file:line; disproven hypotheses include the probe result that
  falsified them.

## Appendix — EPROTO TLS diagnosis (2026-12-28)

**Observation:** the operator's screenshot showed `EPROTO …Does the server speak TLS on this port?`.

**Diagnosis (evidence-based):**
- Noesis's own logs (`journalctl --user -u noesis.service`) and its `attempts.error` column contain **zero** EPROTO/TLS-handshake failures.
- The only EPROTO-class diagnostics on the host come from `hermes` (a separate agent runtime), logging on Dec 26 against `https://api.longcat.chat/openai/v1` — `RemoteProtocolError: peer closed connection without sending complete message body`, retried automatically (`attempt 1/3`).
- Live probes on 2026-12-28 of **all six** configured Noesis provider endpoints (freeinference.org, staging.freeinference.org, api.longcat.chat, openrouter.ai, opencode.ai, integrate.api.nvidia.com) negotiate TLS cleanly: `curl ssl_verify_result=0`, OpenSSL `Verify return code: 0 (ok)`.

**Disposition:** transient upstream TLS/protocol failure observed by external tooling against LongCat on Dec 26; auto-retried and not reproducible today. **Not a Noesis defect.** TLS verification was not disabled anywhere; no configuration change required. If it recurs, capture the exact emitting process (`journalctl -t` field) before attributing.
