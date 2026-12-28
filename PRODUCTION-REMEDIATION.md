# Noesis — Production Remediation (2026-12-28)

Branch `review/noesis-analysis`. Audited baseline: `c616435`. Remediation committed as
`35c59cb` (security), `b67922e` (events purge CLI), `2216c0e` (audit docs), plus the post-audit
correction commit (round-2 hardening + documentation sync). Every correction references a finding
in PRODUCTION-AUDIT.md.

## Commit 1 — `35c59cb` security remediations

### R-1 — Cookie `Secure` derived from deployment configuration (F-1, F-9)

- **Files:** `apps/server/src/auth/sessions.ts` (new `cookieSecureFlag()`), `routes/auth.ts`,
  `routes.ts`, `README.md`, `.env.example`.
- **Change:** `Secure` = `trustProxy || NOESIS_SECURE_COOKIES=1`, with explicit `=0` opt-out for
  loopback HTTP. Previously a trust-proxy deployment that missed the second env var shipped
  non-Secure session cookies.
- **Regression:** `tests/integration/security-hardening.test.ts` F-1 case verified failing
  against pre-fix source (stash run) and passing after.

### R-2 — Explicit owner guard on principal-management routes (F-2)

- **Files:** `apps/server/src/routes/aviarchy.ts`.
- **Change:** `assertOwnerSession` guards `GET/POST /api/v1/service-principals` and
  `POST /api/v1/service-principals/:id/revoke`; tolerates absent identity and fails closed with a
  structured 401 (adversarial correction: the naive `currentUser()` dereference would have thrown
  a 500).
- **Round 2 (post-audit):** minting (`POST`) now uses the guard's validated `userId` for
  `created_by_user_id` instead of re-reading `request.user`; machine principals (`nsp_`) are
  asserted 403 on all three routes by test.

### R-3 — Secret-redaction hardening (F-5)

- **Files:** `apps/server/src/storage/vault.ts`.
- **Change (round 2, separator-normalized):** keys are lowercased and `[-_]`-stripped before
  matching against `secret / password / passphrase / apikey / token / credential / authorization /
  privatekey / bearer / cookie`. This closes the `x-api-key`, `api-key`, `private-key`,
  `passphrase`, `cookie`, `set-cookie` gaps and removes the dead `client_secret`/`clientsecret`
  branches from round 1 (`secret` already matched them).
- **Honest correction to the round-1 report:** the earlier claim that `client_secret` "leaked
  verbatim" was wrong — it was already covered. The real gaps were the hyphenated forms and
  cookie headers; those are now pinned by unit test.
- **Fail-closed note:** substring matching over-redacts collisions (e.g. `tokenize`); documented
  by test as intended behavior. An allowlist migration remains P4.

### R-4 — Integration scope enforcement pinned (F-8)

- **Files:** `tests/integration/security-hardening.test.ts`.
- **Round 2 (the meaningful version):** the original probe only sent unauthenticated requests,
  which the global preHandler already 401s — a route missing `requireScope` would have passed.
  The tightened test inserts a valid loopback `nsp_` principal with `scopes_json = '[]'` directly
  into the database and asserts **403 + `error.code === "insufficient_scope"`** on every
  registered `/api/v1/integrations/aviarchy/*` route (auto-HEAD handlers normalized to their GET
  contract, since Fastify derives bodyless HEAD from GET). Adding an unguarded integration route
  now fails this test.

## Commit 2 — `b67922e` events purge CLI (F-10, owner decision: manual CLI)

### R-5 — `pnpm events:purge` + `pnpm db:vacuum`

- **Files:** `apps/server/src/cli/events-purge-core.ts`, `apps/server/src/cli/events-purge.ts`,
  `apps/server/src/cli/vacuum.ts`, `tests/integration/events-purge.test.ts`,
  `docs/operations.md` §9, `package.json`.
- **Contract:** deletes event rows of **terminal** runs (`completed/partial/failed/cancelled`)
  with `finished_at` before the cutoff; never touches active runs (live SSE replay), messages,
  run rows, or `usage_ledger`. `--dry-run` reports without deleting.
- **Round 2 (post-audit):** `parseDuration` moved into the testable core; `purgeOldTerminalEvents`
  is transaction-wrapped itself (JSDoc no longer claims what the code didn't do); the CLI no
  longer `process.exit(0)`s inside `try` (that skipped `finally { db.close() }` and leaked the
  handle); the printed purge count is the **actual** `changes` value, not the pre-delete estimate.
- **Tests:** 7 cases including true end-to-end CLI execution (`execFileSync` of both CLIs via
  tsx against a real migrated data dir): dry-run deletes nothing, live purge deletes exactly the
  old run's rows, invalid duration exits 1, vacuum completes.

## Commit 3 — `2216c0e` + follow-up: documentation package

- `PRODUCTION-AUDIT.md`, `PRODUCTION-REMEDIATION.md`, `PRODUCTION-VALIDATION.md`,
  `PRODUCTION-READINESS.md`.
- **Round-2 sync:** the first commit shipped docs written mid-flight that contradicted the
  commits (claimed F-10 deferred, rehearsal not executed, "no commits made"). All four files were
  rewritten to match actual git history, test counts (265 unit / 477 integration), the live
  qualification results (9/9 passes + 3 documented upstream failures), and the rollout rehearsal
  transcript. The audit's documentation findings are thereby closed.

## Before/after

| Aspect | Before | After |
|---|---|---|
| Cookie Secure on trustProxy deployments | off unless second env var set | on (derived), `=0` opt-out |
| Unauthenticated principal-mgmt request | 401 via global hook only | 401 via global hook AND explicit route guard |
| Guarded-route attribution | re-read `request.user` (unsafe if drift) | guard's validated `userId` |
| `request.user` absent at guard | would throw → 500 | structured 401 |
| `x-api-key`/`private-key`/`passphrase`/`cookie` in responses | leaked verbatim | `[redacted]` |
| Unguarded future integration route (missing requireScope) | undetected — unauth probe passed | scope-less principal probe fails with 403 assertion |
| `events-purge.ts` early exits | skipped `finally`, leaked DB handle | if/else flow, handle always closed |
| Purged-count report | pre-delete estimate | actual `changes` value |
| Old events retention | none (P4 open) | owner-controlled manual CLI + vacuum |

## Remaining risks

- FI vault keys were rotated via direct SQL without a `config_revision` bump; the next
  Settings-side save normalizes it (API writes enforce the bump).
- Live cutover (`noesis-live` service switchover + real-DB migration) remains an operator action;
  checklist in PRODUCTION-VALIDATION.md.

## Files modified (baseline `c616435` → current)

```
apps/server/src/auth/sessions.ts       | R-1
apps/server/src/routes.ts              | R-1
apps/server/src/routes/auth.ts         | R-1
apps/server/src/routes/aviarchy.ts     | R-2 (+ round-2 attribution fix)
apps/server/src/storage/vault.ts       | R-3 (+ round-2 normalized matching)
apps/server/src/cli/events-purge-core.ts | R-5 (new)
apps/server/src/cli/events-purge.ts    | R-5 (new)
apps/server/src/cli/vacuum.ts          | R-5 (new)
tests/unit/security-hardening.test.ts  | new (10 cases)
tests/integration/security-hardening.test.ts | new (6 cases)
tests/integration/events-purge.test.ts | new (7 cases)
README.md, .env.example, docs/operations.md, package.json | docs/scripts
PRODUCTION-*.md (4 files)              | audit package
```
