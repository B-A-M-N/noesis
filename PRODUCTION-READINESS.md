# Noesis — Production Readiness (2026-12-28)

**Deployed variant (D3, observed 2026-12-28, immutable release layout live):** the user unit
`noesis.service` serves the immutable release `~/noesis-releases/d4c85e1` through the atomic
symlink `~/noesis-releases/current` (WorkingDirectory = the symlink; `ReadWritePaths=~/.noesis`
only; build tree verified write-rejected). Data dir `~/.noesis` and master key
`~/.noesis-master.key` live outside the release tree. Tooling: `scripts/release-pack.sh <name>`
(builds in staging, never in the service tree; writes `.release-commit`; locks the tree
read-only; atomic `current` swap) and `scripts/release-use.sh <name>` (unit regeneration +
restart + health check; supports isolated `--data-dir/--port/--unit` rehearsal mode).
Verified 2026-12-28: packaging from a clean tree, switch rehearsal on an isolated data copy
(port 8899, separate unit), a broken-release crashloop followed by one-command rollback to
healthy `bootstrapped: true`, backup/restore compatibility, then the live cutover with a
30-second durability check. Pre-cutover snapshot: `~/noesis-backups/noesis-data-pre-releaselayout-20261228-083229`.
Rollback: `scripts/release-use.sh <previous-release>` (atomic, data untouched).

Schema version: **41** (`apps/server/src/db/schema.ts:1487`; migration 41 exists in this
tree — earlier references to "migration 40" described the pre-cutover state).

History: branch `main` since the fast-forward from `review/noesis-analysis`; audited baseline
`c616435`; remediation and corrections committed as `35c59cb` (security), `b67922e` (events
purge CLI), `2216c0e` (audit docs), `3be3709` (round-2 hardening), `14ce31e` (doc sync),
`49fce08` (cutover record), `a54ad6e` (systemd unit), `1c142ed` (round-3 corrections),
`a49d881` (micro-fixes), `bdd721c` (hostile-audit H-1..H-6), then the review-round work
(`d5ab5be`..`ad5bbdf2ed`: workflow scope, tool-subset enforcement, A3/B/C/D items).
Scope: single-owner standalone Noesis + Aviarchy integration surface.

## Verdict

**PRODUCTION READY**

Every gate now has direct current-state evidence: offline suites (273 unit / 482 integration),
isolated runtime scenarios, 9/9 live-provider passes, a scratch rollout rehearsal with a live
turn on a restored copy, and — as of 2026-12-28 — the **live cutover itself**: real database
migrated `v30 → v40` (integrity ok), stale empty-data-dir service replaced, production server on
port 8787 serving `bootstrapped: true`, and a live chat turn (`CUTOVER-OK`) through the
production process. See PRODUCTION-VALIDATION.md for the full transcript.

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

- None. The cutover checklist was executed 2026-12-28 (PRODUCTION-VALIDATION.md).

## Residual risks

- A `NOESIS_TRUST_PROXY=1` deployment serving plain HTTP fails browser login (fail-closed,
  intended — cookies would otherwise travel unencrypted).
- `redactSecrets` remains a blocklist with fail-closed substring collisions (e.g. `tokenize`);
  an allowlist migration is P4 and was not taken unilaterally.

## Deployment prerequisites

1. Node 22+, pnpm 11+; `pnpm install --frozen-lockfile && pnpm build`.
2. Master key outside the data volume (`umask 077; openssl rand -hex 32 > ~/.noesis-master.key`).
3. Behind a TLS proxy: `NOESIS_TRUST_PROXY=1` (cookies become Secure automatically). Direct
   HTTPS without proxy: `NOESIS_SECURE_COOKIES=1`. Loopback HTTP: leave both unset.
4. Bootstrap consumes the one-time `setup-secret` file; see docs/operations.md §1.
5. Re-enter provider keys after any restore (sanitized backups strip secrets by design).

## Upgrade & rollback

- Upgrade: replace build, restart; the live database is at schema v40 (migration forward-only,
  applied with pre-cutover backup taken first).
- Rollback: `git revert` the listed SHAs or restore the previous build artifacts. Database
  rollback uses the **raw filesystem copy** (not `pnpm restore`): stop `noesis.service`, move
  `~/.noesis` aside, `cp -a ~/noesis-backups/noesis-data-pre-cutover-20261227-203631 ~/.noesis`,
  then start the previous build. `pnpm restore` applies only to `pnpm backup` snapshots
  (manifest-verified) — the pre-cutover directory is a raw `cp -a` copy with no `manifest.json`.
  The replaced empty pre-cutover data dir is preserved at `~/.noesis-empty-pre-cutover/`.

## Explicit justification

Every release gate is backed by recorded, current-state evidence: offline suites (273 unit /
482 integration / e2e journeys), isolated runtime scenarios, 9/9 live-provider passes, a scratch
rollout rehearsal ending in a live turn on a restored copy, and the completed live cutover
(migrated v40 database under the production server, `CUTOVER-OK` end-to-end). The verdict
reflects the evidence, not the effort.
