# Noesis — Production Remediation (2026-12-27)

Baseline: branch `review/noesis-analysis` @ `c616435`. No commits made (working-tree changes only,
per authorization boundary). Every correction references a finding in PRODUCTION-AUDIT.md.

## R-1 — Cookie `Secure` derived from deployment configuration (F-1, F-9)

- **Files:** `apps/server/src/auth/sessions.ts` (new `cookieSecureFlag()`, updated
  `setSessionCookie`/`clearSessionCookie`), `apps/server/src/routes/auth.ts` (threads `trustProxy`),
  `apps/server/src/routes.ts` (passes `ctx.trustProxy`), `README.md`, `.env.example` (docs).
- **Change:** `Secure` is now derived: `trustProxy` ⇒ Secure; `NOESIS_SECURE_COOKIES=1` forces it
  on for direct-HTTPS; explicit `=0` opts out (preserves loopback-HTTP test behavior). Previously a
  trust-proxy deployment that missed the second env var shipped non-Secure session cookies.
- **Rationale:** fail-closed by configuration the operator already sets; a proxy deployment serves
  browsers through TLS-terminating infrastructure, so its cookies must be Secure. A trustProxy=1 +
  plain-HTTP misconfiguration now surfaces as broken login rather than silent cookie leakage —
  intended.
- **Regression tests:** `tests/unit/security-hardening.test.ts` (5 cases: off-by-default loopback,
  derived-from-proxy, forced-on, explicit opt-out, junk env values);
  `tests/integration/security-hardening.test.ts` F-1 case (bootstrap over trustProxy=true server
  asserts `Secure` in Set-Cookie). **Verified the test fails against pre-fix source** (stash run:
  F-1 case failed with `Received: …SameSite=Lax` and no Secure) and passes after the fix.
- **Compatibility:** `NOESIS_SECURE_COOKIES=1` behavior unchanged; `=0` semantics unchanged;
  unset + trustProxy=0 (all test harnesses, documented default) unchanged. Only deployments with
  trustProxy=1 gain the flag.

## R-2 — Explicit owner assertion on service-principal management routes (F-2)

- **Files:** `apps/server/src/routes/aviarchy.ts` (`assertOwnerSession` on
  `GET/POST /api/v1/service-principals` and `POST /api/v1/service-principals/:id/revoke`).
- **Change:** each principal-lifecycle route now asserts human-owner identity explicitly
  (session or PAT via `request.user`), returning a structured 401 when absent, instead of relying
  solely on the global preHandler hook. Machine principals (`nsp_`) remain globally excluded from
  these paths; the explicit guard also pins that no future hook refactor can silently expose
  principal minting/revocation.
- **Adversarial correction (A10):** the initial guard called the existing `currentUser()` helper,
  which dereferences `request.user.id` and would throw `TypeError` → 500 if the global hook ever
  failed to populate identity — converting the defense-in-depth failure into a noisy 500 instead of
  the intended 401. Fixed: the guard tolerates absent identity and fails closed with 401.
- **Regression tests:** F-2 cases in `tests/integration/security-hardening.test.ts`: all three
  management routes reject unauthenticated callers with 401 (cookie stripped), and an
  authenticated owner session retains full list access (200 + array body).

## R-3 — Secret-redaction blocklist extended (F-5)

- **Files:** `apps/server/src/storage/vault.ts` (`redactSecrets`).
- **Change:** added `private_key`, `privatekey`, `bearer`, `client_secret`, `clientsecret` to the
  credential-bearing key blocklist (case-insensitive, recursive). PEM material and OAuth client
  credentials in catalog-adjacent structures were not previously redacted (e.g. `private_key` did
  not match `apikey`/`token` substrings).
- **Regression tests:** `tests/unit/security-hardening.test.ts`: redacts the new key families
  incl. nested/uppercase variants; leaves non-credential fields untouched; null/array/scalar
  handling; original families still redacted.

## R-4 — Integration guard coverage pinned against drift (F-8)

- **Files:** `tests/integration/security-hardening.test.ts` (F-8 case).
- **Change (test-only):** enumerates every registered route under
  `/api/v1/integrations/aviarchy/*` via the Fastify `onRoute` registry and asserts each one
  rejects unauthenticated requests with 401/403 at runtime through the real router. Adding an
  unguarded integration route now fails this test. (≥20 routes asserted; dedup by method+path;
  params replaced with `probe_*` segments.)
- **Rationale:** the audit found 22/22 routes guarded today, but nothing pinned it; the openapi
  test notices new paths, not missing guards.

## Documentation corrections

- `README.md` env table and `.env.example`: `NOESIS_SECURE_COOKIES` default changed from `0` to
  **auto** with the derivation rule stated explicitly.
- `PRODUCTION-AUDIT.md` updated with probe results (F-3/F-4/F-6 disproven hypotheses) and the
  finding→remediation mapping.

## Before/after

| Aspect | Before | After |
|---|---|---|
| Cookie Secure on trustProxy deployments | off unless second env var set | on (derived) |
| Unauthenticated principal-mgmt request | 401 via global hook only | 401 via global hook AND explicit route guard |
| Guard-wrapped `request.user` absent | would throw → 500 (adversarial A10) | structured 401 |
| `private_key`/`bearer`/`client_secret` in responses | leaked verbatim | `[redacted]` |
| Unguarded future integration route | undetected | F-8 test fails |

## Remaining risks

- Deployments with `NOESIS_TRUST_PROXY=1` behind a TLS-terminating proxy are unaffected; any
  trustProxy=1 + plain-HTTP LAN deployment will now fail browser login (fail-closed, intended —
  cookies would otherwise travel unencrypted). Loopback testing unaffected.
- `redactSecrets` remains a blocklist, not an allowlist; novel key names can still slip through.
  An allowlist migration is a product decision (P4), not taken unilaterally.
- No commits made; changes live in the working tree of `review/noesis-analysis` for review.

## Files modified

```
apps/server/src/auth/sessions.ts      | +26 −4  (R-1)
apps/server/src/routes/auth.ts        | +7 −4   (R-1)
apps/server/src/routes.ts             | +1 −1   (R-1)
apps/server/src/routes/aviarchy.ts    | +20 −1  (R-2)
apps/server/src/storage/vault.ts      | +9 −1   (R-3)
README.md                             | +1 −1   (R-1 docs)
.env.example                          | +2 −1   (R-1 docs)
tests/unit/security-hardening.test.ts | new     (R-1, R-3: 9 cases)
tests/integration/security-hardening.test.ts | new (R-1, R-2, R-4: 4 cases)
```
