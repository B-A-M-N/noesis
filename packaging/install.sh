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

echo "==> Building production artifacts (pnpm install + build)"
cd "$SRC"
pnpm install --frozen-lockfile
pnpm build

echo "==> Installing to $OPT"
mkdir -p "$OPT"
rsync -a --delete \
  --exclude node_modules --exclude .git --exclude data \
  --exclude .noesis --exclude .verify-daily --exclude .verify-refactor \
  --exclude '*.log' --exclude test-results --exclude playwright-report \
  "$SRC"/ "$OPT"/
cd "$OPT"
pnpm install --frozen-lockfile --prod

echo "==> Creating system user and data dir"
id -u noesis &>/dev/null || useradd --system --home "$VAR" --shell /usr/sbin/nologin noesis
mkdir -p "$VAR/data"
chown -R noesis:noesis "$VAR" "$OPT"

echo "==> Master key (only generated on first install)"
# resolveMasterKey() hard-fails without one; it must live OUTSIDE the data
# volume by contract (never enters backups). Kept across upgrades.
test -f /etc/noesis/master.key || (
  install -d -m 0750 -o root -g noesis /etc/noesis
  openssl rand -hex 32 > /etc/noesis/master.key
  chown noesis:noesis /etc/noesis/master.key
  chmod 0600 /etc/noesis/master.key
)

echo "==> Installing systemd unit"
install -m 0644 "$SRC/packaging/systemd/noesis.service" "$UNIT"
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
