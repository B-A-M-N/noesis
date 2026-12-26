#!/usr/bin/env bash
# Noesis native Linux installer (audit P2 §installer).
#
# Installs a prebuilt checkout to /opt/noesis, creates the noesis system
# user and /var/lib/noesis data dir, installs the hardened systemd unit and
# enables it. Idempotent: safe to re-run for upgrades.
#
# Usage: sudo ./install.sh [source-dir]   (default: the script's repo)
set -euo pipefail

SRC="${1:-"$(cd "$(dirname "$0")/.." && pwd)"}"
OPT=/opt/noesis
VAR=/var/lib/noesis
UNIT=/etc/systemd/system/noesis.service

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo $0" >&2
  exit 1
fi

echo "==> Resolving Node runtime"
# The systemd unit needs an ABSOLUTE node path: /usr/bin/env node fails on
# nvm hosts where node only exists in an interactive user's PATH.
NODE_BIN="$(command -v node)"
if [[ -z "$NODE_BIN" ]]; then
  echo "node not found on PATH; install Node 22+ first" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "Node 22+ required (found $(node -v))" >&2
  exit 1
fi

echo "==> Building production artifacts in a STAGING copy (never as root inside the operator's checkout)"
STAGING="$(mktemp -d /tmp/noesis-build.XXXXXX)"
rsync -a --exclude node_modules --exclude .git --exclude data \
  --exclude .noesis --exclude .verify-daily --exclude .verify-refactor \
  --exclude '*.log' --exclude test-results --exclude playwright-report \
  "$SRC"/ "$STAGING"/
cd "$STAGING"
pnpm install --frozen-lockfile
pnpm build

echo "==> Installing to $OPT"
mkdir -p "$OPT"
rsync -a --delete "$STAGING"/ "$OPT"/
rm -rf "$STAGING"
cd "$OPT"
pnpm install --frozen-lockfile --prod

echo "==> Creating system user and data dir"
id -u noesis &>/dev/null || useradd --system --home "$VAR" --shell /usr/sbin/nologin noesis
mkdir -p "$VAR/data"
# App files root-owned and read-only for the runtime user; only the data
# volume is writable by noesis.
chown -R root:noesis "$OPT"
chmod -R go-w "$OPT"
chown -R noesis:noesis "$VAR"

echo "==> Master key (only generated on first install)"
# resolveMasterKey() hard-fails without one; it must live OUTSIDE the data
# volume by contract (never enters backups). Kept across upgrades. The key
# is created under umask 077 so there is no world-readable window between
# creation and chmod.
test -f /etc/noesis/master.key || (
  install -d -m 0750 -o root -g noesis /etc/noesis
  (umask 077 && openssl rand -hex 32 > /etc/noesis/master.key)
  chown noesis:noesis /etc/noesis/master.key
  chmod 0600 /etc/noesis/master.key
)

echo "==> Installing systemd unit"
# Substitute the resolved absolute node path: /usr/bin/env node cannot see
# an nvm-managed node from systemd's minimal environment.
sed "s|__NODE_BIN__|${NODE_BIN}|g" "$SRC/packaging/systemd/noesis.service" > "$UNIT"
chmod 0644 "$UNIT"
systemctl daemon-reload
systemctl enable noesis.service

echo "==> (Re)starting service"
systemctl restart noesis.service
sleep 2
systemctl --no-pager --lines 5 status noesis.service || true

cat <<'EOF'

Noesis installed.
  Data:    /var/lib/noesis/data   (DB, vault, uploads)
  Service: systemctl status noesis  ·  journalctl -u noesis -f
  Health:  curl http://127.0.0.1:8787/api/v1/health
First run: open http://127.0.0.1:8787 and complete setup with the
  one-time secret in /var/lib/noesis/data/setup-secret.
EOF
