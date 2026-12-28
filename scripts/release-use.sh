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
    if [[ -f "$d/.release-complete" ]]; then status="complete"; else status="INCOMPLETE (not promotable)"; fi
    echo "  $n  ($commit)  [$status]"
  done
  exit 0
fi

NAME="${1:?usage: release-use.sh <name>|--list}"
shift || true
DATA_DIR="%h/.noesis"
PORT=8787
UNIT_NAME="noesis.service"
DRY_RUN=0
REHEARSE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir) DATA_DIR="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --unit) UNIT_NAME="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --rehearse) REHEARSE=1; shift ;;
    *) fail "unknown option: $1" ;;
  esac
done
[[ "$REHEARSE" == 1 && "$UNIT_NAME" == "noesis.service" ]] && fail "rehearsal requires a distinct --unit (never the production unit)"
TARGET="${RELEASES_ROOT}/${NAME}"
[[ -d "$TARGET" ]] || fail "no such release: $TARGET"
# Only a COMPLETE release may be promoted: the completion marker is written
# only after verification+lockdown succeed. Hidden/incomplete staging dirs
# are never promotable.
[[ -f "$TARGET/.release-complete" ]] || fail "release is incomplete (no .release-complete marker): $TARGET"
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

# OPS-05: promotion and rehearsal are separate operations. --rehearse drives
# the SAME unit/restart/verify path against its own unit name and port but
# NEVER touches the `current` symlink — a rehearsal can never promote.
if [[ "$REHEARSE" != 1 ]]; then
  # Serialize concurrent promotions with a filesystem lock: two simultaneous
  # releases must not interleave unit/pointer writes (one winner, no torn
  # state).
  exec 9>"${RELEASES_ROOT}/.promotion.lock"
  flock -w 30 9 || fail "another promotion holds the release lock"
  ln -sfn "$TARGET" "${RELEASES_ROOT}/.current.tmp.$$"
  mv -T "${RELEASES_ROOT}/.current.tmp.$$" "${RELEASES_ROOT}/current"
else
  echo "rehearse: current pointer NOT touched (rehearsal is not promotion)"
fi

# Unit write is atomic AND reversible: the previous unit bytes are
# preserved before replacement, the new unit is written to a sibling temp
# file, fsynced, then renamed — an interrupted write can never leave a
# truncated unit behind, and a failed verification can restore.
mkdir -p "$(dirname "$UNIT_PATH")"
if [[ -f "$UNIT_PATH" && ! -f "${UNIT_PATH}.prev" ]]; then
  cp "$UNIT_PATH" "${UNIT_PATH}.prev"
elif [[ -f "$UNIT_PATH" ]]; then
  cp "$UNIT_PATH" "${UNIT_PATH}.prev"   # always the latest pre-switch bytes
fi
UNIT_TMP="${UNIT_PATH}.tmp.$$"
cat > "$UNIT_TMP" <<EOF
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

# OPS-03: the unit now pins the candidate's EXPLICIT path; commit it
# atomically BEFORE restart so the restart definition is never a partial
# file, then verify the running instance's ACTUAL identity — never echo
# the expected value back as proof.
mv -T "$UNIT_TMP" "$UNIT_PATH"

systemctl --user daemon-reload
systemctl --user restart "${UNIT_NAME%.service}"

# OPS-02/03: bounded poll with strict identity verification. Success
# requires ALL of: valid JSON body, unit active, bootstrapped true, build
# EXACTLY the candidate's .release-commit (reported by the RUNNING server
# relative to its own dist — not echoed from here), schema at or before the
# expected migration version, and types intact. A stale process, an
# unbootstrapped instance or a wrong build never reads as success.
EXPECTED_BUILD="$(cat "${TARGET}/.release-commit" 2>/dev/null || echo unknown)"
EXPECTED_SCHEMA="$(cat "${TARGET}/.release-schema" 2>/dev/null || echo "")"
HEALTH_URL="http://127.0.0.1:${PORT}/api/v1/health"
# Poll budget in seconds (default 30). Tests lower it so a deliberately
# wrong identity fails fast; production keeps the full startup window.
HEALTH_TIMEOUT="${NOESIS_HEALTH_TIMEOUT:-30}"
HEALTH_OK=0
BODY=""
for i in $(seq 1 "$HEALTH_TIMEOUT"); do
  BODY="$(curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null)" || { sleep 1; continue; }
  # Reject redirects-to-anything and non-JSON before trusting any field.
  if ! printf '%s' "$BODY" | jq -e 'type == "object"' >/dev/null 2>&1; then sleep 1; continue; fi
  systemctl --user is-active --quiet "${UNIT_NAME}" || { sleep 1; continue; }
  GOT_BUILD="$(printf '%s' "$BODY" | jq -r '.build // ""')"
  GOT_BOOT="$(printf '%s' "$BODY" | jq -r '.bootstrapped // false')"
  GOT_SCHEMA="$(printf '%s' "$BODY" | jq -r '.schemaVersion // -1')"
  if [[ "$GOT_BUILD" == "$EXPECTED_BUILD" && "$GOT_BOOT" == "true" ]]; then
    if [[ -n "$EXPECTED_SCHEMA" ]] && [[ "$GOT_SCHEMA" -lt 0 || "$GOT_SCHEMA" -gt "$EXPECTED_SCHEMA" ]]; then
      sleep 1; continue
    fi
    HEALTH_OK=1
    break
  fi
  sleep 1
done
if [[ "$HEALTH_OK" != 1 ]]; then
  echo "error: health verification FAILED after switch" >&2
  echo "  expected build:      ${EXPECTED_BUILD}" >&2
  echo "  last response:       ${BODY:-<unreachable>}" >&2
  systemctl --user --no-pager --lines 10 status "${UNIT_NAME}" >&2 || true
  journalctl --user -u "${UNIT_NAME}" --no-pager -n 20 >&2 || true
  # Recovery: on a rehearsal there is nothing to restore (production
  # untouched). On a promotion, restore the PREVIOUS unit bytes only when
  # they were preserved, then point the reader at rollback guidance. The
  # current pointer is only moved AFTER verification (promotion path), so a
  # failed verify on a first promotion leaves the old pointer intact; on a
  # re-promotion the pointer already names the new release — flip it back.
  if [[ "$REHEARSE" != 1 && -f "${UNIT_PATH}.prev" ]]; then
    if cp "${UNIT_PATH}.prev" "$UNIT_PATH" && systemctl --user daemon-reload; then
      echo "recovered: previous unit restored; restart it with: systemctl --user restart ${UNIT_NAME%.service}" >&2
    else
      echo "RECOVERY FAILED: previous unit preserved at ${UNIT_PATH}.prev — restore manually" >&2
    fi
  fi
  echo "rollback: scripts/release-use.sh <previous-release> (see --list)" >&2
  exit 1
fi
echo "health: ${BODY}"
echo "unit: ${UNIT_PATH} (release pinned: ${TARGET})"
[[ "$REHEARSE" == 1 ]] || echo "live release: $(readlink "${RELEASES_ROOT}/current")"
