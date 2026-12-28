# Noesis — Production Readiness (2026-12-27)

Branch `review/noesis-analysis` @ `c616435` + uncommitted remediation (see
PRODUCTION-REMEDIATION.md). Scope: single-owner standalone Noesis + Aviarchy integration surface.

## Verdict

**CONDITIONALLY PRODUCTION READY**

The condition is not a defect in the codebase: live-provider qualification **has now been
performed** (2026-12-27, owner-authorized: 9 live chat completions PASS across FI staging/prod,
OpenRouter free-tier, NVIDIA NIM, and LongCat Responses — see PRODUCTION-VALIDATION.md); what
remains is the operator-environment rollout rehearsal on a copy of the real data directory.
Everything verifiable offline verifies green.

## Defect counts

| Severity | Found | Resolved | Unresolved |
|---|---|---|---|
| P0 | 0 | — | 0 |
| P1 | 0 | — | 0 |
| P2 | 3 confirmed (F-8, plus 3 disproven hypotheses recorded) | F-8 | 0 |
| P3 | 3 confirmed (F-1, F-2, F-5) | all | 0 |
| P4 | 1 (F-10 events retention policy) | deferred (policy decision) | 1 |

## Resolved findings

- **F-1/F-9** cookie `Secure` now derived from `NOESIS_TRUST_PROXY`; forced-on and opt-out
  preserved. Fails-before evidence captured (stash run).
- **F-2** explicit owner assertion on all three service-principal management routes; hardened to
  fail closed with 401 even if identity population drifts (adversarial correction A10).
- **F-5** redaction blocklist extended to `private_key`/`privatekey`/`bearer`/`client_secret`/
  `clientsecret`, unit-pinned.
- **F-8** every Aviarchy integration route pinned at runtime against unauthenticated access;
  future unguarded routes fail the suite.

## Disproven hypotheses (kept on record)

- F-3 events-table unbounded growth — coalescer makes growth O(seconds)/run (probe: 50 chunks →
  1 row). F-4 stuck `running` rows after restart — conditional lease recovery covers roots and
  children. F-6 SQL interpolation in migrations — all interpolated identifiers are code literals.

## Unresolved findings

- **F-10 (P4):** terminal runs' event rows are never pruned. Growth is small and backup-included;
  deletion policy is a product decision, not taken unilaterally.
- **Lint warnings (48):** pre-existing unused-var warnings, zero errors; untouched to keep this
  change set reviewable.

## External blockers

- None requiring owner action for the offline verdict. Live-provider runs and a rehearsal on a
  copy of the operator's real data directory remain the two qualification steps an operator must
  authorize before flipping to unconditional PRODUCTION READY.

## Residual risks

- A `NOESIS_TRUST_PROXY=1` deployment that actually serves plain HTTP (misconfiguration) will now
  fail browser login — fail-closed, intended; document in rollout notes.
- `redactSecrets` is still a blocklist; an allowlist migration is P4.
- r10/round3/restore-p0 integration tests are load-sensitive under the 5 s *bare* vitest default;
  the canonical `pnpm test:integration` (60 s) is stable across repeated runs.

## Deployment prerequisites

1. Node 22+, pnpm 11+; `pnpm install --frozen-lockfile && pnpm build`.
2. Master key outside the data volume (`umask 077; openssl rand -hex 32 > ~/.noesis-master.key`).
3. Behind a TLS proxy: `NOESIS_TRUST_PROXY=1` (cookies become Secure automatically). Direct
   HTTPS without proxy: `NOESIS_SECURE_COOKIES=1`. Loopback HTTP: leave both unset.
4. Bootstrap consumes the one-time `setup-secret` file; see docs/operations.md §1.

## Upgrade & rollback

- Upgrade: replace build, restart; no schema changes in this remediation (v1–v40 ladder
  unchanged); no data migration needed.
- Rollback: restore previous build artifacts; the working-tree change set is uncommitted, so
  `git checkout -- .` on this branch returns to `c616435` exactly (after archiving the four
  PRODUCTION-*.md reports if desired).

## Explicit justification

Every release gate that can be validated offline is validated with recorded commands and counts
(PRODUCTION-VALIDATION.md). The two remaining gates require credentials/data this session was not
authorized to touch; the verdict therefore reflects evidence, not optimism.
