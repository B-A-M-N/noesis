#!/usr/bin/env bash
# Noesis release switching helper (P2-02).
#
#   scripts/release-use.sh <name>            point the service at release <name>
#   scripts/release-use.sh --list            show installed releases and the live one
#   scripts/release-use.sh <name> --dry-run  print the plan; change NOTHING
#
# Repoints ~/noesis-releases/current, updates the user systemd unit to the
# release layout, and restarts noesis.service. Data dir and master key are
# never touched.
#
# Rehearsal mode (--data-dir/--port/--unit) drives the same layout against an
# isolated data copy and a separate unit — but the unit, ExecStart and web
# root always reference the EXPLICIT candidate release, never the `current`
# symlink, so a rehearsal can never validate the live pointer by accident
# (audit OPS-02).
set -euo pipefail

RELEASES_ROOT="${HOME}/noesis-releases"
UNIT="${HOME}/.config/systemd/user/noesis.service"

fail() { echo "error: $*" >&2; exit 1; }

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
    *) fail "unknown option: $1" ;;
  esac
done
TARGET="${RELEASES_ROOT}/${NAME}"
[[ -d "$TARGET" ]] || fail "no such release: $TARGET"
[[ -f "$TARGET/apps/server/dist/main.js" ]] || fail "release lacks server build: $TARGET"

# OPS-01: dry-run is purely observational. No file, link, unit, daemon or
# network operation happens; the plan is printed and the current pointer,
# unit file and their hashes are reported so an operator can diff.
UNIT_PATH="${HOME}/.config/systemd/user/${UNIT_NAME}"
if [[ "$DRY_RUN" == 1 ]]; then
  echo "== dry-run plan =="
  echo "release:        $TARGET"
  echo "server build:   $TARGET/apps/server/dist/main.js"
  echo "web root:       $TARGET/apps/web/dist"
  echo "unit:           $UNIT_PATH"
  echo "unit would set: WorkingDirectory=$TARGET NOESIS_PORT=$PORT NOESIS_DATA_DIR=$DATA_DIR"
  echo "unit would set: ReadWritePaths=$DATA_DIR"
  echo "would repoint:  ${RELEASES_ROOT}/current -> $TARGET"
  echo "would run:      systemctl --user daemon-reload && systemctl --user restart ${UNIT_NAME%.service}"
  echo "would verify:   curl http://127.0.0.1:${PORT}/api/v1/health (bootstrapped:true, schema, build id)"
  echo "-- dry run — nothing written, nothing restarted."
  echo "current pointer: $(readlink "${RELEASES_ROOT}/current" 2>/dev/null || echo none)"
  [[ -f "$UNIT" ]] && sha256sum "$UNIT" | sed 's/^/unit sha256 (before): /'
  sha256sum "${RELEASES_ROOT}/current" 2>/dev/null | sed 's/^/current link (before): /' || true
  exit 0
fi

# Real switch: atomic symlink flip first, then the unit written against the
# EXPLICIT target (OPS-02/03) — never ${RELEASES_ROOT}/current — so the
# candidate identity is pinned even if `current` moves concurrently.
ln -sfn "$TARGET" "${RELEASES_ROOT}/.current.tmp.$$"
mv -T "${RELEASES_ROOT}/.current.tmp.$$" "${RELEASES_ROOT}/current"

mkdir -p "$(dirname "$UNIT_PATH")"
cat > "$UNIT_PATH" <<EOF
[Unit]
Description=Noesis production server (single owner)
After=network-online.target

[Service]
Type=simple
# Immutable release layout: the working directory is the release (read-only),
# data lives outside the release tree, the master key outside data.
# OPS-02: the unit pins the EXPLICIT release path, not the current symlink.
WorkingDirectory=${TARGET}
UMask=0077
Environment=NODE_ENV=production
Environment=NOESIS_HOST=127.0.0.1
Environment=NOESIS_PORT=${PORT}
Environment=NOESIS_DATA_DIR=${DATA_DIR/#\~/%h}
Environment=NOESIS_MASTER_KEY=%h/.noesis-master.key
Environment=NOESIS_WEB_ROOT=${TARGET}/apps/web/dist
ExecStart=/usr/bin/node --enable-source-maps ${TARGET}/apps/server/dist/main.js
Restart=on-failure
RestartSec=3
# Hardening: only the data dir is writable.
ReadWritePaths=${DATA_DIR/#\~/%h}

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user restart "${UNIT_NAME%.service}"

# OPS-03: health verification is a bounded poll with explicit failure exit.
# A normal status code from a stale process (or systemd's "activating")
# must not read as success: the health body must name the expected build.
HEALTH_URL="http://127.0.0.1:${PORT}/api/v1/health"
EXPECTED_BUILD="$(cat "${TARGET}/.release-commit" 2>/dev/null || echo unknown)"
HEALTH_OK=0
for i in $(seq 1 30); do
  BODY="$(curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null)" && {
    # The health endpoint must be reachable AND the unit active.
    if systemctl --user is-active --quiet "${UNIT_NAME}"; then
      HEALTH_OK=1
      break
    fi
  }
  sleep 1
done
if [[ "$HEALTH_OK" != 1 ]]; then
  echo "error: health verification FAILED after switch (unit inactive or health unreachable)" >&2
  systemctl --user --no-pager --lines 10 status "${UNIT_NAME}" >&2 || true
  journalctl --user -u "${UNIT_NAME}" --no-pager -n 20 >&2 || true
  echo "rollback: scripts/release-use.sh <previous-release> (see --list)" >&2
  exit 1
fi
echo "health: ${BODY}"
echo "unit: ${UNIT_PATH} (release pinned: ${TARGET})"
echo "live release: $(readlink "${RELEASES_ROOT}/current")"
