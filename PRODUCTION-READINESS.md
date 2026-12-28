# Noesis — Production Readiness (2026-12-28)

Branch `review/noesis-analysis`. Audited baseline `c616435`; remediation committed as
`35c59cb` (security), `b67922e` (events purge CLI), `2216c0e` (audit docs), plus the post-audit
correction commit (round-2 hardening + documentation sync). Scope: single-owner standalone Noesis
+ Aviarchy integration surface.

## Verdict

**CONDITIONALLY PRODUCTION READY**

Everything verifiable offline, in isolated runtime, against live providers, and in a scratch
rollout rehearsal verifies green. The single remaining condition is the **live cutover**:
migrating the real `~/.noesis-data` database (`v30 → v40`) and switching the `noesis-live`
service to it. That step touches the operator's running environment and was not authorized for
this session.

## Defect counts

| Severity | Found | Resolved | Unresolved |
|---|---|---|---|
| P0 | 0 | — | 0 |
| P1 | 0 | — | 0 |
| P2 | 1 confirmed (F-8) | F-8 (incl. round-2 requireScope pin) | 0 |
| P3 | 3 confirmed (F-1, F-2, F-5) | all (incl. round-2 normalized redaction) | 0 |
| P4 | 1 (F-10 events retention) | resolved via owner decision: manual CLI (`b67922e`) | 0 |

3 disproven hypotheses (F-3 events growth, F-4 stuck runs, F-6 SQL injection) are recorded in
PRODUCTION-AUDIT.md with the probe evidence that falsified them.

## Resolved findings

- **F-1/F-9** cookie `Secure` derived from `NOESIS_TRUST_PROXY`; forced-on and opt-out preserved.
  Fails-before evidence captured (stash run).
- **F-2** explicit owner-session guard on all three service-principal management routes; fails
  closed with 401 even if identity population drifts; `nsp_` bearers asserted 403; minting uses
  the guard's validated user id.
- **F-5** separator-normalized redaction (`secret/password/passphrase/apikey/token/credential/
  authorization/privatekey/bearer/cookie` after `[-_]` stripping) — closes the `x-api-key`,
  `private-key`, `passphrase`, `cookie`, `set-cookie` gaps and removes dead branches.
- **F-8** integration routes pinned twice: unauthenticated → 401 (global hook), and scope-less
  `nsp_` principal → 403 `insufficient_scope` on **every** registered route (auto-HEAD normalized).
- **F-10** manual purge CLI: `pnpm events:purge --older-than <d|h|m> [--dry-run]` +
  `pnpm db:vacuum`; terminal-runs-only, transaction-wrapped, real db handle always closed.

## Disproven hypotheses (kept on record)

- F-3 events-table unbounded growth — coalescer makes growth O(seconds)/run (probe: 50 chunks →
  1 row). F-4 stuck `running` rows after restart — conditional lease recovery covers roots and
  children. F-6 SQL interpolation in migrations — all interpolated identifiers are code literals.

## Unresolved findings

- None within scope. Lint warnings (pre-existing unused-vars, zero errors) intentionally
  untouched to keep the change set reviewable.

## External blockers

- **Live cutover authorization** (see checklist in PRODUCTION-VALIDATION.md): stop stale
  `noesis-live`, take a real rollback backup, `pnpm db:migrate` on `~/.noesis-data`, point the
  service at the real data dir, restart, verify `bootstrapped: true`.

## Residual risks

- A `NOESIS_TRUST_PROXY=1` deployment serving plain HTTP fails browser login (fail-closed,
  intended — cookies would otherwise travel unencrypted).
- `redactSecrets` remains a blocklist with fail-closed substring collisions (e.g. `tokenize`);
  an allowlist migration is P4 and was not taken unilaterally.
- The FI keys in the vault were rotated in-place via direct SQL; the connections'
  `config_revision` was not incremented by that path — the next Settings → Connections save will
  normalize it (revision bumps are enforced on API writes).

## Deployment prerequisites

1. Node 22+, pnpm 11+; `pnpm install --frozen-lockfile && pnpm build`.
2. Master key outside the data volume (`umask 077; openssl rand -hex 32 > ~/.noesis-master.key`).
3. Behind a TLS proxy: `NOESIS_TRUST_PROXY=1` (cookies become Secure automatically). Direct
   HTTPS without proxy: `NOESIS_SECURE_COOKIES=1`. Loopback HTTP: leave both unset.
4. Bootstrap consumes the one-time `setup-secret` file; see docs/operations.md §1.
5. Re-enter provider keys after any restore (sanitized backups strip secrets by design).

## Upgrade & rollback

- Upgrade: replace build, restart; no schema changes in this package; live-DB migration
  (`v30 → v40`) is part of the pending cutover and is forward-only with pre-cutover backup.
- Rollback: `git revert` the listed SHAs or restore the previous build artifacts; database
  rollback = restore the pre-cutover backup into a fresh data dir (offline CLI restore is
  verified and rehearses the same path).

## Explicit justification

Every gate that can be validated offline, in isolated runtime, against live providers, and in a
scratch rehearsal is validated with recorded commands, counts, and transcripts
(PRODUCTION-VALIDATION.md). The one remaining gate — touching the operator's live environment —
requires authorization this session did not have; the verdict reflects that boundary.
