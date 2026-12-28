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

# Overridable for tests: RELEASES_ROOT / SYSTEMCTL / CURL let a fixture
# exercise the promotion transaction without touching the real release
# tree or the user's systemd. Production behaviour is the defaults.
RELEASES_ROOT="${NOESIS_RELEASES_ROOT:-${HOME}/noesis-releases}"
SYSTEMCTL="${NOESIS_SYSTEMCTL:-systemctl}"
CURL="${NOESIS_CURL:-curl}"
# Poll interval (seconds). Overridable so failure paths can be tested
# without waiting out the full 30x1s verification window.
POLL_SLEEP="${NOESIS_POLL_SLEEP:-1}"

fail() { echo "error: $*" >&2; exit 1; }

if [[ "${1:-}" == "--list" ]]; then
  echo "current -> $(readlink "${RELEASES_ROOT}/current" 2>/dev/null || echo none)"
  for d in "${RELEASES_ROOT}"/*/; do
    [[ -d "$d" ]] || continue
    # `current` is a symlink to a release, not a release entry itself.
    [[ -L "${d%/}" ]] && continue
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
# Release names become path components: refuse traversal, empty, dot-prefixed
# and the reserved `current` pointer before constructing any path from them.
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "invalid release name: $NAME"
[[ "$NAME" == "current" ]] && fail "reserved release name: current (that is the live pointer)"
TARGET="${RELEASES_ROOT}/${NAME}"
[[ -d "$TARGET" ]] || fail "no such release: $TARGET"
# Only a COMPLETE release may be promoted: the completion marker is written
# only after verification+lockdown succeed. Hidden/incomplete staging dirs
# are never promotable.
[[ -f "$TARGET/.release-complete" ]] || fail "release is incomplete (no .release-complete marker): $TARGET"
[[ -f "$TARGET/apps/server/dist/main.js" ]] || fail "release lacks server build: $TARGET"
# A work-tree package has no immutable commit identity: its .release-commit
# is `worktree-...` and the server echoes that verbatim as `.build`, so an
# identity check would "pass" while promoting a dirty tree. Refuse it on a
# real promotion; --rehearse may still exercise the mechanics.
PROMOTE_COMMIT="$(cat "${TARGET}/.release-commit" 2>/dev/null || echo "")"
[[ -n "$PROMOTE_COMMIT" ]] || fail "release lacks .release-commit: $TARGET"
if [[ "$REHEARSE" != 1 && "$PROMOTE_COMMIT" == worktree-* ]]; then
  fail "refusing to promote non-promotable worktree release (${PROMOTE_COMMIT}); use --rehearse or pack with --from-ref"
fi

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
  if [[ "$REHEARSE" == 1 ]]; then
    # A rehearsal drives its own unit and port and NEVER moves the live
    # pointer; printing "would repoint" here made the plan contradict the
    # contract the operator is relying on.
    echo "would repoint:  NO — rehearsal never touches ${RELEASES_ROOT}/current"
  else
    echo "would repoint:  ${RELEASES_ROOT}/current -> $TARGET (after verification)"
  fi
  echo "would run:      systemctl --user daemon-reload && systemctl --user restart ${UNIT_NAME%.service}"
  echo "would verify:   curl http://127.0.0.1:${PORT}/api/v1/health (bootstrapped:true, schema, build id)"
  echo "-- dry run — nothing written, nothing restarted."
  echo "current pointer: $(readlink "${RELEASES_ROOT}/current" 2>/dev/null || echo none)"
  [[ -f "$UNIT_PATH" ]] && sha256sum "$UNIT_PATH" | sed 's/^/unit sha256 (before): /'
  echo "current resolved: $(readlink -f "${RELEASES_ROOT}/current" 2>/dev/null || echo none)"
  exit 0
fi

# OPS-05: promotion and rehearsal are separate operations. --rehearse drives
# the SAME unit/restart/verify path against its own unit name and port but
# NEVER touches the `current` symlink — a rehearsal can never promote.
# PROMOTION STATE MACHINE
#   prepared -> candidate_running -> verified -> committed
#                              \-> rolled_back (on any failure)
# The `current` pointer is the LAST thing moved, after the candidate has
# been verified. An interrupted promotion can therefore never leave the
# reader pointing at a release that was never confirmed healthy.
PROMOTION_STATE="prepared"

# Serialize concurrent promotions with a filesystem lock BEFORE reading the
# previous state. Capturing PREVIOUS_CURRENT/PREVIOUS_UNIT first is a TOCTOU:
# a waiter would snapshot the pre-winner pointer, then roll back over the
# winner's committed release when its own candidate failed.
if [[ "$REHEARSE" != 1 ]]; then
  exec 9>"${RELEASES_ROOT}/.promotion.lock"
  flock -w 30 9 || fail "another promotion holds the release lock"
fi

PREVIOUS_CURRENT="$(readlink -f "${RELEASES_ROOT}/current" 2>/dev/null || echo "")"
PREVIOUS_UNIT=""
[[ -f "$UNIT_PATH" ]] && PREVIOUS_UNIT="$(cat "$UNIT_PATH")"
echo "promotion: state=prepared previous_current=${PREVIOUS_CURRENT:-none}"
[[ "$REHEARSE" == 1 ]] && echo "rehearse: current pointer NOT touched (rehearsal is not promotion)"

# Unit write is atomic AND reversible: the previous unit bytes are
# preserved before replacement (both on disk for manual recovery and in
# PREVIOUS_UNIT for the scripted rollback), the new unit is written to a
# sibling temp file, then renamed — an interrupted write can never leave a
# truncated unit behind.
mkdir -p "$(dirname "$UNIT_PATH")"
if [[ -f "$UNIT_PATH" ]]; then
  cp "$UNIT_PATH" "${UNIT_PATH}.prev"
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

# A failing daemon-reload or restart must NOT abort here: under `set -e` that
# would skip the rollback below and leave the rejected candidate installed
# with the previous unit already overwritten. Record the failure and let the
# verification gate drive rollback.
RESTART_OK=1
if ! "$SYSTEMCTL" --user daemon-reload; then
  echo "error: daemon-reload failed after installing the candidate unit" >&2
  RESTART_OK=0
fi
if [[ "$RESTART_OK" == 1 ]] && ! "$SYSTEMCTL" --user restart "${UNIT_NAME%.service}"; then
  echo "error: restart of the candidate release failed" >&2
  RESTART_OK=0
fi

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
# A failed restart can never verify healthy: skip straight to rollback.
for i in $( [[ "$RESTART_OK" == 1 ]] && seq 1 "$HEALTH_TIMEOUT" || true ); do
  BODY="$("$CURL" -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null)" || { sleep "$POLL_SLEEP"; continue; }
  # Reject redirects-to-anything and non-JSON before trusting any field.
  if ! printf '%s' "$BODY" | jq -e 'type == "object"' >/dev/null 2>&1; then sleep "$POLL_SLEEP"; continue; fi
  "$SYSTEMCTL" --user is-active --quiet "${UNIT_NAME}" || { sleep "$POLL_SLEEP"; continue; }
  GOT_BUILD="$(printf '%s' "$BODY" | jq -r '.build // ""')"
  GOT_BOOT="$(printf '%s' "$BODY" | jq -r '.bootstrapped // false')"
  GOT_SCHEMA="$(printf '%s' "$BODY" | jq -r '.schemaVersion // -1')"
  if [[ "$GOT_BUILD" == "$EXPECTED_BUILD" && "$GOT_BOOT" == "true" ]]; then
    # Schema must be an integer at or before the release's declared migration
    # version. A non-numeric value ("bad") fails this rather than being
    # compared as a string by `[ -gt ]` under `set -e`.
    if [[ -n "$EXPECTED_SCHEMA" ]]; then
      if ! [[ "$GOT_SCHEMA" =~ ^[0-9]+$ ]] || [[ "$GOT_SCHEMA" -gt "$EXPECTED_SCHEMA" ]]; then
        sleep "$POLL_SLEEP"; continue
      fi
    fi
    HEALTH_OK=1
    break
  fi
  sleep "$POLL_SLEEP"
done
if [[ "$HEALTH_OK" != 1 ]]; then
  PROMOTION_STATE="rolled_back"
  echo "error: health verification FAILED after switch" >&2
  echo "  expected build:      ${EXPECTED_BUILD}" >&2
  echo "  last response:       ${BODY:-<unreachable>}" >&2
  "$SYSTEMCTL" --user --no-pager --lines 10 status "${UNIT_NAME}" >&2 || true
  journalctl --user -u "${UNIT_NAME}" --no-pager -n 20 >&2 || true

  # ROLLBACK. A rehearsal changed no production state: nothing to undo.
  # A promotion restores the previous unit bytes AND restarts the previous
  # release, then verifies the restored instance's own reported identity.
  # Restoring the unit without restarting leaves the rejected candidate
  # running under the old definition — worse than doing nothing.
  if [[ "$REHEARSE" == 1 ]]; then
    # Production is untouched, but the rehearsal's OWN unit is still
    # installed with Restart=always and is still crash-looping. Leave it
    # running and it keeps retrying forever, holding the port and spamming
    # the journal. Stop and remove it so a failed rehearsal leaves nothing
    # behind; the release directory itself stays for inspection.
    "$SYSTEMCTL" --user stop "${UNIT_NAME}" >/dev/null 2>&1 || true
    if [[ -f "${UNIT_PATH}" ]]; then
      rm -f "${UNIT_PATH}" && "$SYSTEMCTL" --user daemon-reload || true
    fi
    echo "rehearse: production untouched; rehearsal unit stopped and removed" >&2
  else
    ROLLBACK_OK=1
    if [[ -n "$PREVIOUS_UNIT" ]]; then
      ROLLBACK_TMP="${UNIT_PATH}.rollback.$$"
      if printf '%s\n' "$PREVIOUS_UNIT" > "$ROLLBACK_TMP" && mv -T "$ROLLBACK_TMP" "$UNIT_PATH" \
         && "$SYSTEMCTL" --user daemon-reload; then
        echo "rollback: previous unit definition restored" >&2
      else
        echo "ROLLBACK FAILED: could not restore previous unit (preserved at ${UNIT_PATH}.prev)" >&2
        ROLLBACK_OK=0
      fi
    else
      echo "ROLLBACK FAILED: no previous unit definition captured" >&2
      ROLLBACK_OK=0
    fi

    if [[ "$ROLLBACK_OK" == 1 ]]; then
      # Restart the PREVIOUS release and prove it came back, rather than
      # assuming daemon-reload alone revived it.
      if "$SYSTEMCTL" --user restart "${UNIT_NAME%.service}" 2>/dev/null; then
        RESTORED_OK=0
        PREVIOUS_EXPECTED_BUILD=""
        if [[ -n "$PREVIOUS_CURRENT" && -f "${PREVIOUS_CURRENT}/.release-commit" ]]; then
          PREVIOUS_EXPECTED_BUILD="$(cat "${PREVIOUS_CURRENT}/.release-commit")"
        fi
        for _ in $(seq 1 "$HEALTH_TIMEOUT"); do
          R_BODY="$("$CURL" -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null)" || { sleep "$POLL_SLEEP"; continue; }
          # Never trust a non-object body: a transient HTML/error page would
          # otherwise make `jq` fail and (under set -e) abort before the
          # ROLLBACK CRITICAL diagnostics print.
          printf '%s' "$R_BODY" | jq -e 'type == "object"' >/dev/null 2>&1 || { sleep "$POLL_SLEEP"; continue; }
          "$SYSTEMCTL" --user is-active --quiet "${UNIT_NAME}" || { sleep "$POLL_SLEEP"; continue; }
          R_STATUS="$(printf '%s' "$R_BODY" | jq -r '.status // ""' 2>/dev/null || echo "")"
          R_BOOT="$(printf '%s' "$R_BODY" | jq -r '.bootstrapped // false' 2>/dev/null || echo false)"
          R_HAS_BUILD="$(printf '%s' "$R_BODY" | jq -r 'has("build")' 2>/dev/null || echo false)"
          R_BUILD="$(printf '%s' "$R_BODY" | jq -r '.build // ""' 2>/dev/null || echo "")"
          [[ "$R_BOOT" == "true" ]] || { sleep "$POLL_SLEEP"; continue; }
          if [[ "$R_HAS_BUILD" == "true" ]]; then
            # Modern health carries the running build: require it to match the
            # previous release, or be non-empty when nothing is known.
            if [[ -n "$PREVIOUS_EXPECTED_BUILD" && "$R_BUILD" == "$PREVIOUS_EXPECTED_BUILD" ]] \
               || [[ -z "$PREVIOUS_EXPECTED_BUILD" && "$R_BUILD" != "" ]]; then
              RESTORED_OK=1
              break
            fi
          elif [[ "$R_STATUS" == "ok" ]]; then
            # Legacy compatibility: releases older than 89c974d report no
            # `.build` at all. Active + bootstrapped + status ok is the
            # strongest identity that release can prove.
            echo "rollback: previous release lacks build field (legacy health); verified active+bootstrapped" >&2
            RESTORED_OK=1
            break
          fi
          sleep "$POLL_SLEEP"
        done
        if [[ "$RESTORED_OK" == 1 ]]; then
          echo "rollback: previous release ${PREVIOUS_CURRENT:-?} verified running" >&2
        else
          echo "ROLLBACK CRITICAL: previous unit restored but the service did not report identity" >&2
          echo "  last response: ${R_BODY:-<unreachable>}" >&2
          echo "  restore manually: systemctl --user restart ${UNIT_NAME%.service}" >&2
          ROLLBACK_OK=0
        fi
      else
        echo "ROLLBACK CRITICAL: restart of previous release failed" >&2
        ROLLBACK_OK=0
      fi
    fi

    [[ "$ROLLBACK_OK" == 1 ]] || echo "ROLLBACK INCOMPLETE — production service state unknown" >&2
  fi

  echo "rollback: scripts/release-use.sh <previous-release> (see --list)" >&2
  exit 1
fi

# COMMIT. The candidate is verified running with the exact expected build
# identity, so only now does the reader-visible pointer move.
if [[ "$REHEARSE" != 1 ]]; then
  ln -sfn "$TARGET" "${RELEASES_ROOT}/.current.tmp.$$"
  mv -T "${RELEASES_ROOT}/.current.tmp.$$" "${RELEASES_ROOT}/current"
  PROMOTION_STATE="committed"
  echo "promotion: state=committed current -> ${TARGET}"
else
  echo "rehearse: candidate verified; current pointer still NOT touched"
fi
echo "health: ${BODY}"
echo "unit: ${UNIT_PATH} (release pinned: ${TARGET})"
[[ "$REHEARSE" == 1 ]] || echo "live release: $(readlink "${RELEASES_ROOT}/current")"
