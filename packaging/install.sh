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

echo "==> Resolving Node runtime and package manager"
# Elevation sanitizes PATH: an interactive user's nvm/corepack shims are
# usually GONE under sudo. Resolve both executables explicitly and use the
# SAME node for build and service — /usr/bin/env node fails on nvm hosts.
NODE_BIN="$(command -v node || true)"
PNPM_BIN="$(command -v pnpm || true)"
if [[ -z "$NODE_BIN" ]]; then
  # Try the invoking user's known locations before failing (SUDO_USER keeps
  # the caller's identity through sudo).
  for cand in \
    "/home/${SUDO_USER:-}/.nvm/versions/node"/*/bin/node \
    "/usr/local/bin/node" "/usr/bin/node"; do
    for n in $cand; do [[ -x "$n" ]] && NODE_BIN="$n" && break 2; done
  done
fi
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "node not found (PATH + nvm + /usr/local); install Node 22+ first" >&2
  exit 1
fi
NODE_DIR="$(dirname "$NODE_BIN")"
if [[ -z "$PNPM_BIN" || ! -x "$PNPM_BIN" ]]; then
  for cand in "/home/${SUDO_USER:-}/.nvm/versions/node"/*/bin/pnpm "/home/${SUDO_USER:-}/.local/bin/pnpm" "$NODE_DIR/pnpm" "$NODE_DIR/corepack"; do
    for p in $cand; do [[ -x "$p" ]] && PNPM_BIN="$p" && break 2; done
  done
fi
if [[ -z "$PNPM_BIN" || ! -x "$PNPM_BIN" ]]; then
  echo "pnpm not found (PATH, corepack, nvm); install pnpm first" >&2
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "Node 22+ required (found $("$NODE_BIN" -v))" >&2
  exit 1
fi
echo "    node: $NODE_BIN  ·  package manager: $PNPM_BIN"

echo "==> Building production artifacts in a STAGING copy (never as root inside the operator's checkout)"
STAGING="$(mktemp -d /tmp/noesis-build.XXXXXX)"
# A failed build must not abandon the staging tree: clean up on any exit.
cleanup_staging() { rm -rf "$STAGING"; }
trap cleanup_staging EXIT
rsync -a --exclude node_modules --exclude .git --exclude data \
  --exclude .noesis --exclude .verify-daily --exclude .verify-refactor \
  --exclude '*.log' --exclude test-results --exclude playwright-report \
  "$SRC"/ "$STAGING"/
cd "$STAGING"
"$PNPM_BIN" install --frozen-lockfile
"$PNPM_BIN" build

echo "==> Installing to $OPT"
mkdir -p "$OPT"
rsync -a --delete "$STAGING"/ "$OPT"/
cd "$OPT" # staging trap on EXIT removes the tree now that artifacts are installed
"$PNPM_BIN" install --frozen-lockfile --prod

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
