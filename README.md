# Noesis

![CI](https://github.com/B-A-M-N/noesis/actions/workflows/ci.yml/badge.svg)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-22.12%2B-green.svg)
![PRs welcome](https://img.shields.io/badge/PRs-welcome-ff69b4.svg)

Standalone, self-hosted engineering-analysis web application. Open a chat, pick a model, and talk through a problem. Bring in source files, documentation, and live evidence. Ask the model to investigate uncertainties. Challenge its conclusions. When ready, produce an implementable document — without giving the application authority to modify your system.

Noesis owns conversation state, investigation records, and deliverable revisions. A model API can be replaced mid-conversation. No external coding runtime, repository indexing service, or proprietary agent protocol is required.

## Features

- **Conversational chat** with real incremental streaming, Markdown rendering, and syntax highlighting during generation.
- **Reasoning as a real control**: a composer selector maps Auto/Low/Medium/High/Maximum to the model's native effort, with a deterministic, inspectable resolver. Response detail (Adaptive/Brief/Standard/Comprehensive) and work scope (Chat/Investigate/Review/Write) are independent.
- **Sources**: upload text, Markdown, code, JSON, CSV, images, ZIP/directory snapshots, and PDFs. Local full-text search, path matching, literal search, and Python/TypeScript symbol extraction. ZIP import enforces traversal, symlink, nested-archive, and bomb bounds. PDFs get bounded, page-aware text extraction via Poppler (`pdfinfo`/`pdftotext`): every page carries a stable `#page=N` locator for citations, and scanned (image-only) pages are disclosed as empty — no OCR is claimed.
- **Native MCP**: connect MCP servers over stdio or Streamable HTTP. Deny-by-default tool authority, bounded output/time/concurrency, clean environment for local launches.
- **Durable runs**: leased worker with fencing, atomic budget reservations, idempotent turn submission, event replay with cursors, and crash recovery that exposes uncertain attempts instead of promising exactly-once execution.
- **Deliverables**: versioned documents with scoped regeneration, conflict views, exact-edit records with dependency ordering, and Markdown/JSON export from one versioned record.
- **Privacy**: credentials encrypted server-side and redacted from logs and responses. Loopback-only default binding. Restricted Markdown renderer. No analytics.

## Requirements

- Linux (x64 or arm64)
- Node.js 22.12 or later
- pnpm 11 (via corepack)
- Docker (optional, for container deployment)

## Screenshots

First-run setup (one-time secret → owner account), live chat with a real
provider, per-run details, and the mobile layout:

<p>
  <img src="docs/screenshots/01-setup.png" alt="One-time setup secret" width="420">
  <img src="docs/screenshots/02-onboard.png" alt="Owner account creation" width="420">
</p>
<p>
  <img src="docs/screenshots/06-chat-reply.png" alt="Live chat reply with run details" width="700">
</p>
<p>
  <img src="docs/screenshots/07-run-details.png" alt="Run details panel: model, finish reason, outcome" width="700">
</p>
<p>
  <img src="docs/screenshots/08-mobile.png" alt="Mobile layout" width="320">
</p>

## Architecture

```
apps/
  server/     Fastify + Node 22: runs, dispatch, budget accounting, MCP client,
              usage ledger, migrations (28), backup/restore
  web/        React + Vite SPA: composer, transcript, run details, settings
packages/
  contracts/  Shared zod schemas: portable messages, usage, effort, API types
  providers/  Streaming adapters: Chat Completions, Responses API, Anthropic Messages
  runtime/    Context assembly, budget windowing, tool-call stitching
  sources/    MCP client manager, file ingestion, symbol extraction
tests/
  integration/  Real SQLite, migrations, MCP transports, synthetic providers
  e2e/          Playwright (desktop + mobile widths)
  unit/         Property and unit tests
```

Data flow: `composer → idempotent turn submission → leased worker with fencing →
streaming dispatch through a provider adapter → per-round usage receipt →
settlement against reserved price snapshot → transcript + usage ledger`.
Every billable dispatch reserves a durable money hold against active caps and
settles from the receipt — a mid-flight catalog rate change cannot reprice an
admitted call. Partial receipts keep the hold open instead of faking a bill.

## Security model

- Deny-by-default MCP tool authority, re-checked per invocation.
- Provider credentials encrypted with AES-256-GCM; master key lives outside the data volume.
- Caps are fail-closed: unpriceable destinations are blocked while any cap is active.
- MCP cache identity fencing: endpoint/credential rotation invalidates stored and in-flight results; late completions can never refill stale bytes.
- No shell, terminal, git write access, or autonomous deployment anywhere in v1.

## Quick start (source run)

```bash
# 1. Install dependencies
pnpm install --frozen-lockfile

# 2. Build the web client and server
pnpm build

# 3. Generate a master key OUTSIDE the data directory — but only if one does
#    not exist yet. Overwriting an existing key makes previously stored
#    provider credentials permanently undecryptable, so this guard refuses.
test -f ../noesis-master.key || openssl rand -hex 32 > ../noesis-master.key

# 4. Start the server (loopback only by default)
NOESIS_DATA_DIR=./.noesis \
NOESIS_MASTER_KEY=../noesis-master.key \
NOESIS_WEB_ROOT=./apps/web/dist \
node --enable-source-maps apps/server/dist/main.js
```

Open http://127.0.0.1:8787 in your browser.

### First run

1. The setup screen appears. Read the one-time setup secret from `setup-secret` inside the data directory (mode 0600; the server log states its path and never prints the value) and choose a password of at least 10 characters. There is no default password. The secret is required exactly once and its file is removed after bootstrap.
2. After signing in, open **Settings → Connections** and add a model provider:
   - **Name**: any label.
   - **Type**: OpenAI-compatible (Chat Completions) or Native (Responses API).
   - **Endpoint**: the provider base URL, e.g. `https://api.openai.com/v1` or a local endpoint like `http://127.0.0.1:1234/v1`.
   - **API key**: stored server-side, encrypted, never sent to the browser.
   - **Default model ID**: optional; you can also type a model ID manually in the composer.
3. Click **Test** to verify connectivity. The test discloses whether it is billable.
4. Create a chat and start talking. The reasoning selector (beside the model name) controls how much effort the model puts into each answer.

## Docker deployment

```bash
# Generate a master key outside the data volume — never overwrite an existing one
test -f noesis-master.key || openssl rand -hex 32 > noesis-master.key

# Build and start (loopback-only binding by default)
docker compose up --build -d

# Check health
curl http://127.0.0.1:8787/api/v1/health
```

The Compose service binds to `127.0.0.1:8787` only. To expose it remotely, put a TLS-terminating reverse proxy with authentication in front; do not bind the container port directly to a public interface.

### Persistent storage

The database and blob store live in the named volume `noesis-data`. The master key is mounted read-only from `./noesis-master.key`. Keep the master key outside the data volume so a data-volume loss does not expose secrets.

### Secret mounts

- `NOESIS_MASTER_KEY` → `/run/secrets/noesis-master.key` (read-only).
- Provider API keys are entered in the UI and stored encrypted in the database.

### MCP stdio servers

To let Noesis launch a local stdio MCP server, mount its directory read-only and reference the executable path in Settings → MCP:

```yaml
# compose.yaml
services:
  noesis:
    volumes:
      - ./mcp-servers:/mcp-servers:ro
```

Do not mount the Docker socket or the user's home directory. A tool allowlist cannot sandbox an untrusted executable; use OS isolation and read-only mounts.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `NOESIS_HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` only behind a proxy. |
| `NOESIS_PORT` | `8787` | Listen port. `0` selects a random port. |
| `NOESIS_DATA_DIR` | `./.noesis` | SQLite database and blob store location. |
| `NOESIS_MASTER_KEY` | (required) | Path to the master key file, outside the data volume. |
| `NOESIS_WEB_ROOT` | auto-detected | Compiled web client directory. |
| `NOESIS_LOG_LEVEL` | `info` | Logging verbosity. |
| `NOESIS_TRUST_PROXY` | `0` | Trust `X-Forwarded-*` headers. Enable only behind a proxy you control. |
| `NOESIS_SECURE_COOKIES` | auto | Session-cookie `Secure` flag. Auto: derived from `NOESIS_TRUST_PROXY` (proxy deployments serve over TLS, so cookies are `Secure`). `1` forces it for direct-HTTPS; `0` opts out for loopback HTTP. |

See `.env.example` for a complete template.

## Commands

```bash
pnpm install --frozen-lockfile   # Fresh deterministic dependency install
pnpm lint                        # ESLint
pnpm typecheck                   # TypeScript project references build
pnpm build                       # Production web + server build
pnpm test                        # Unit and property tests
pnpm test:integration            # Real SQLite, migrations, MCP transports, controlled provider endpoints
pnpm test:e2e                    # Browser automation (desktop + mobile widths)
pnpm test:performance            # 10,000-message seed, p95 search and transcript load
pnpm test:restore                # Backup, restore, blob hashes, failed-restore handling
pnpm test:live                   # Opt-in real model calls (aborts without config)
pnpm eval:reasoning              # Dry-run inventory and cost preview
pnpm db:migrate                  # Apply database migrations
pnpm backup                      # Operator backup
pnpm restore                     # Operator restore
```

## Backup and restore

```bash
# Backup a populated instance
pnpm backup --path /path/to/backup

# Restore into empty isolated storage
pnpm restore --path /path/to/backup --data-dir /path/to/new/data
```

Backups capture a consistent, sanitized database snapshot and the retained blobs: sessions, pending setup state and stored provider/MCP credentials are excluded by default (restored connections start disabled until reconfigured; your owner sign-in survives), and the master key never enters a backup — keep it separate. Restore is an offline operator action: it verifies a versioned manifest, the database digest, schema compatibility and every retained blob, then stages the whole data tree and publishes into a NEW EMPTY target directory (never a directory a running server holds open — stop the server first). Local deletion cannot retract already transmitted data or rewrite existing backups.

## Upgrade

```bash
git pull
pnpm install --frozen-lockfile
pnpm build
# Migrations run automatically under a lock on startup.
# Restart the server or container.
```

## Rollback

1. Stop the server.
2. Restore the previous database and blob snapshot from your last backup.
3. Check out the previous revision and rebuild.
4. Restart.

## Uninstall

```bash
docker compose down          # Remove the container
docker volume rm noesis_noesis-data   # Remove persistent data (irreversible)
rm noesis-master.key         # Remove the master key
```

Or for a source run, delete the `NOESIS_DATA_DIR` directory and the master key file.

## Reasoning defaults

Settings → General → **Default reasoning** stores an owner-wide default that
survives restarts, browser sessions and backup/restore. Resolution order for
each message: an explicit choice in the composer → a chat-scoped preference →
an exact connection+model preference → the owner default → the provider's own
behavior. **Reset to Auto** clears only the owner default. Chat and model
preferences are managed through `PUT /api/v1/effort-preference`.

## Troubleshooting

Symptom → check → safe action:

| Symptom | Check | Safe action |
| --- | --- | --- |
| Setup screen reappears after restart | `setup-secret` file missing or already consumed | Read the value from `setup-secret` in the data directory **before** bootstrapping; after bootstrap the file is removed and the old value is unusable. If startup failed with "Cannot write the one-time setup secret", fix the data directory permissions and restart — a fresh secret is issued. |
| "No master key configured" | `NOESIS_MASTER_KEY` unset or file unreadable | Point it at a ≥32-character key file (see quick start). Never overwrite an existing key — stored credentials would become undecryptable. |
| "Connection test fails" | Endpoint URL, API key, network | Some endpoints require the `/v1` suffix. Test again from Settings → Connections. |
| A send failed — was it received? | Error banner shows the message and a request ID | Use **Copy details** (request/run ID, time, phase) to quote the failure; the draft is preserved. A rejected submit never reached the provider; an accepted run has a run ID visible in the run detail. |
| A run shows "outcome unknown" after a crash | Worker lease expired mid-flight | The run is finalized as failed without replay — no duplicate billing. Just resend. |
| Port already in use | `NOESIS_PORT` conflict | Change `NOESIS_PORT` or stop the conflicting process. |
| Web client not found | `NOESIS_WEB_ROOT` missing | Run `pnpm build` or set `NOESIS_WEB_ROOT` to the built client directory. |
| Backup/restore | `POST /api/v1/backup`, `POST /api/v1/restore` | Create a backup into a separate location; verify by restoring and reopening a chat. A failed restore leaves the previous copy usable. |

## Privacy and security

- Secrets are redacted from logs and API responses.
- The Markdown renderer blocks active HTML, remote tracking images, and unsafe links.
- No analytics. No background inference on idle conversations.
- Model APIs, user uploads, and local storage work independently. Native MCP is the general external tool boundary.
- The model may write example code or proposed diffs in a response; the host never applies them.

## Contributing

Issues and PRs are welcome. The CI gate is the contract: `pnpm build`,
`pnpm typecheck`, `pnpm lint`, unit + integration + e2e must pass with zero
new warnings. Behavior changes need a regression test that fails without the
change. `pnpm test:live` makes real billable provider calls — never wire it
into CI.

## Project status

v1, daily-driver quality on the owner installation. Verified gates as of
2026-12-23: 163 unit, 366 integration, 2 performance, Playwright e2e
(desktop + mobile), restore/reasoning dry-run, all green; 28-schema migration
ladder converges from every historical layout since v13. Known limits are
documented in `docs/release-verification.md`.

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

Some inference for this project was provided by [Freeinference.org](https://freeinference.org). Freeinference.org did not encourage, direct, sponsor, or approve this project or its contents; all work was undertaken by the author of their own choice and at their own discretion. If you find this project of use or value, please consider contributing to [Freeinference.org](https://freeinference.org) — they provide a useful and vital service for those who are less fortunate.
