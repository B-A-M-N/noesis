# Noesis operator runbook

Exact commands for running, updating, backing up, restoring and recovering a
single-owner Noesis installation. Every command below was executed against
the build it ships with; see `docs/progress.md` for the dated evidence.

## 1. Start

Prerequisites: Node 22+, pnpm 11+. One-time build (after update or clone):

```bash
pnpm install --frozen-lockfile
pnpm build          # compiles server (apps/server/dist) and web (apps/web/dist)
```

Generate a master key OUTSIDE the data volume (it encrypts stored provider
secrets; keep it separate from any backup of the data directory):

```bash
umask 077 && openssl rand -hex 32 > "$HOME/.noesis-master.key"
```

Start the server (foreground):

```bash
NOESIS_DATA_DIR="$HOME/.noesis-data" \
NOESIS_MASTER_KEY="$HOME/.noesis-master.key" \
NOESIS_HOST=127.0.0.1 NOESIS_PORT=8787 \
  node --enable-source-maps apps/server/dist/main.js
```

Readiness: the log prints `[noesis] listening on http://127.0.0.1:8787` and
`GET /api/v1/health` returns `{"status":"ok","bootstrapped":…}`. Health is
HTTP liveness; the database is migrated and the worker claimed ready before
the listen line appears.

First use (safe checklist):

1. Open `http://127.0.0.1:8787` — the setup screen appears.
2. Read the one-time secret from `<NOESIS_DATA_DIR>/setup-secret` (mode 0600,
   printed nowhere else; the file is consumed on bootstrap).
3. Create the owner account (password + confirm). Sign in.
4. "Connect a model": register a direct provider (name, endpoint, API key,
   model ID) or "Skip for now" and add one later in Settings.
5. Send one synthetic message and confirm the answer streams.

For production-style runs use a process supervisor (`systemd`, `pm2`, a
tmux session) on the same command. The server binds loopback by default; do
not expose it without an authenticating reverse proxy.

## 2. Stop and restart

`SIGTERM` drains the leased worker and closes SQLite cleanly:

```bash
kill -TERM <pid>          # wait for "listening" line to disappear / process exit
```

Restart with the same `NOESIS_DATA_DIR` and `NOESIS_MASTER_KEY`. Interrupted
work is recovered at startup: queued roots are re-claimed by the worker and
runs that were mid-flight settle to a terminal state with an honest
explanation (never a silent success).

## 3. Health and logs

```bash
curl -fsS http://127.0.0.1:8787/api/v1/health
```

Logs go to stdout. They contain the setup-secret PATH (never its value),
request IDs and redacted delivery facts — no prompts, credentials or private
tool output. If the UI is unreachable, check in order: process alive, health
endpoint, disk space, data directory permissions.

## 4. Backup (verified)

```bash
curl -fsS -X POST http://127.0.0.1:8787/api/v1/operator/backup \
  -H 'content-type: application/json' \
  -b "$(ls ~/.noesis-data/*.cookie 2>/dev/null || true)" \
  --cookie <your-session-cookie> \
  -d '{"path": "/backups/noesis-$(date +%F-%H%M)"}'
```

Backup is staged, fully verified (manifest, database digest, integrity,
foreign keys, every retained blob) and only then published; the previous
generation is preserved on failure. Snapshots strip sessions, pending setup
state and stored provider secrets — reauthorization is expected after a
restore. Alternatively use the offline CLI (no server running).

## 5. Offline restore

Restore publishes into a NEW EMPTY target directory (live replacement while
the server runs is refused by design):

```bash
# Server stopped.
node apps/server/dist/cli/restore.js <backup-dir> <empty-target-dir> \
  --master-key "$HOME/.noesis-master.key"
```

Then start against the restored directory:

```bash
NOESIS_DATA_DIR=<empty-target-dir> NOESIS_MASTER_KEY="$HOME/.noesis-master.key" \
  node --enable-source-maps apps/server/dist/main.js
```

Verify: sign in with the owner password, confirm chats, drafts, evidence and
outstanding usage holds; re-register provider credentials (stripped by
design). The verifier refuses newer-schema, corrupt or mixed backups with a
specific reason and exits nonzero.

## 6. Update

```bash
git fetch && git checkout <verified-tag-or-sha>
pnpm install --frozen-lockfile && pnpm build
# Take a verified backup BEFORE starting the new build (section 4).
kill -TERM <old-pid>   # only after the backup reports success
# start per section 1 with the same data dir + master key
```

Schema migrations are forward-only with convergence for known historical
layouts (16/17/18 → current). A database from a NEWER build refuses to open
on an older one (fail closed) — restore the matching snapshot instead. To
roll back a bad update: stop, restore the pre-update snapshot with the OLD
executable into an empty target, start the old build against it.

## 7. Credential reauthorization

After any restore, provider/MCP secrets are absent by design. Re-enter API
keys in Settings → Connections (encrypted with the master key on save). MCP
servers using operator launch profiles re-resolve their profile at startup;
a removed or changed profile disables the server pending explicit re-approval.

## 8. Recovering an interrupted run

A run interrupted by crash or restart is reconciled at startup. If the UI
shows a stuck active run: reload; if it persists, the run settles to
`partial`/`failed` with a safe reason at the next worker pass. Unsent drafts
and attachments survive restart per branch; a draft whose branch was deleted
is refused (never resurrected).

## 9. Event-log housekeeping (optional)

These commands run via `tsx` from the source checkout on the host (they are
developer/operator tools, not part of the `--prod` runtime image).

Per-run execution history (stream coalesces, status transitions, terminal
markers) lives in the `events` table for live replay and debugging. It is
small (~10 rows per run) and dies with chat deletion via cascade; purging is
only useful for long-lived installs with many never-deleted chats.

```bash
# See what would go (deletes nothing):
NOESIS_DATA_DIR=~/.noesis-data pnpm events:purge --older-than 90d --dry-run

# Purge events of terminal runs finished before the cutoff:
NOESIS_DATA_DIR=~/.noesis-data pnpm events:purge --older-than 90d

# Reclaim disk space (server must be stopped — VACUUM needs exclusive access):
NOESIS_DATA_DIR=~/.noesis-data pnpm db:vacuum
```

Events of non-terminal runs are never touched, so live replay cannot break.
Messages, runs, and usage/cost records are never touched. Durations accept
`d`/`h`/`m` (e.g. `90d`, `12h`).

## 10. First-use safety checklist

- [ ] master key file outside the data volume, mode 0600
- [ ] `setup-secret` consumed after bootstrap (file gone)
- [ ] owner login works; wrong password is rejected
- [ ] one synthetic chat round-trips on the configured provider
- [ ] one verified backup exists and its restore was rehearsed in a scratch
      directory
- [ ] previous build's snapshot + executable kept until the new build is
      proven
