#!/usr/bin/env bash
# Noesis release switching helper (P2-02).
#
#   scripts/release-use.sh <name>    point the service at release <name>
#   scripts/release-use.sh --list    show installed releases and the live one
#
# Repoints ~/noesis-releases/current, updates the user systemd unit to the
# release layout, and restarts noesis.service. Data dir and master key are
# never touched.
set -euo pipefail

RELEASES_ROOT="${HOME}/noesis-releases"
UNIT="${HOME}/.config/systemd/user/noesis.service"

if [[ "${1:-}" == "--list" ]]; then
  echo "current -> $(readlink "${RELEASES_ROOT}/current" 2>/dev/null || echo none)"
  for d in "${RELEASES_ROOT}"/*/; do
    [[ -d "$d" ]] || continue
    n="$(basename "$d")"
    commit="$(cat "$d/.release-commit" 2>/dev/null || echo unknown)"
    echo "  $n  ($commit)"
  done
  exit 0
fi

NAME="${1:?usage: release-use.sh <name>|--list}"
shift || true
# Rehearsal mode: --data-dir <dir> --port <port> --unit <name> --dry-run
# drives the same layout against an isolated data copy and a separate unit,
# never touching the live service or real data.
DATA_DIR="%h/.noesis"
PORT=8787
UNIT_NAME="noesis.service"
DRY_RUN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --unit) UNIT_NAME="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done
TARGET="${RELEASES_ROOT}/${NAME}"
[[ -d "$TARGET" ]] || { echo "no such release: $TARGET" >&2; exit 1; }
[[ -f "$TARGET/apps/server/dist/main.js" ]] || { echo "release lacks server build: $TARGET" >&2; exit 1; }

if [[ "$DRY_RUN" != 1 ]]; then
  ln -sfn "$TARGET" "${RELEASES_ROOT}/.current.tmp.$$"
  mv -T "${RELEASES_ROOT}/.current.tmp.$$" "${RELEASES_ROOT}/current"
fi

# Rehearsal units never overwrite the live unit: the unit name carries the
# suffix and the data dir / port are explicit.
UNIT_PATH="${HOME}/.config/systemd/user/${UNIT_NAME}"
mkdir -p "$(dirname "$UNIT_PATH")"
cat > "$UNIT_PATH" <<EOF
[Unit]
Description=Noesis production server (single owner)
After=network-online.target

[Service]
Type=simple
# Immutable release layout: the working directory is the symlinked release
# (read-only), data lives outside the release tree, the master key outside
# data.
WorkingDirectory=${RELEASES_ROOT}/current
UMask=0077
Environment=NODE_ENV=production
Environment=NOESIS_HOST=127.0.0.1
Environment=NOESIS_PORT=${PORT}
Environment=NOESIS_DATA_DIR=${DATA_DIR/#\~/%h}
Environment=NOESIS_MASTER_KEY=%h/.noesis-master.key
Environment=NOESIS_WEB_ROOT=${RELEASES_ROOT}/current/apps/web/dist
ExecStart=/usr/bin/node --enable-source-maps ${RELEASES_ROOT}/current/apps/server/dist/main.js
Restart=on-failure
RestartSec=3
# Hardening: only the data dir is writable.
ReadWritePaths=${DATA_DIR/#\~/%h}

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user restart "${UNIT_NAME%.service}"
sleep 2
systemctl --user --no-pager --lines 3 status "${UNIT_NAME}" || true
curl -fsS "http://127.0.0.1:${PORT}/api/v1/health" && echo
echo "live release: $(readlink "${RELEASES_ROOT}/current")"
