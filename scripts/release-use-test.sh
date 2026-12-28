#!/usr/bin/env bash
# Promotion-transaction tests for scripts/release-use.sh.
#
# Exercises the real script against a fixture release tree with fake
# systemctl/curl, so every branch runs without touching the user's systemd
# or ~/noesis-releases. Never run against production.
#
#   bash scripts/release-use-test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${HERE}/release-use.sh"
ROOT="$(mktemp -d)"
trap 'rm -rf "$ROOT"' EXIT

pass=0
fail=0

ok()   { pass=$((pass+1)); echo "PASS: $*"; }
bad()  { fail=$((fail+1)); echo "FAIL: $*"; }

# assert_eq <actual> <expected> <label>
assert_eq() {
  if [[ "$1" == "$2" ]]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi
}

# assert_contains <haystack> <needle> <label>
assert_contains() {
  if [[ "$1" == *"$2"* ]]; then ok "$3"; else bad "$3 (missing '$2' in: $1)"; fi
}

assert_not_contains() {
  if [[ "$1" != *"$2"* ]]; then ok "$3"; else bad "$3 (unexpected '$2' in: $1)"; fi
}

# build_fixture: releases root with prev (live) + cand releases
build_fixture() {
  rm -rf "$ROOT/releases" "$ROOT/home" "$ROOT/bin" "$ROOT/log"
  mkdir -p "$ROOT/releases"/{cand,prev}/apps/server/dist \
           "$ROOT/home/.config/systemd/user" "$ROOT/bin" "$ROOT/log"
  for r in cand prev; do
    echo "build-$r" > "$ROOT/releases/$r/.release-commit"
    echo "7"        > "$ROOT/releases/$r/.release-schema"
    touch "$ROOT/releases/$r/.release-complete"
    echo "// server" > "$ROOT/releases/$r/apps/server/dist/main.js"
  done
  ln -sfn "$ROOT/releases/prev" "$ROOT/releases/current"
  cat > "$ROOT/home/.config/systemd/user/noesis.service" <<'EOF'
[Unit]
Description=Noesis production server (single owner)

[Service]
Type=simple
WorkingDirectory=/old/prev
ExecStart=/usr/bin/node /old/prev/apps/server/dist/main.js
EOF
  cat > "$ROOT/bin/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$ROOT/log/calls"
case "\$*" in
  *daemon-reload*) exit 0 ;;
  *is-active*)     exit 0 ;;
  *restart*)       echo "\$*" > "$ROOT/log/restarted"; exit 0 ;;
  *)               exit 0 ;;
esac
EOF
  chmod +x "$ROOT/bin/systemctl"
}

# fake curl: emits JSON from $ROOT/log/health.json, or fails if that file is absent
write_curl() {
  # Health is stateful across the promotion phases:
  #   1. candidate poll  -> health.json
  #   2. after rollback restart -> health-after-restart.json (if present)
  #   3. otherwise non-JSON (or health.json) per scenario
  cat > "$ROOT/bin/curl" <<EOF
#!/usr/bin/env bash
f="$ROOT/log/health.json"
g="$ROOT/log/health-after-rollback.json"
h="$ROOT/log/health-nonjson.txt"
# The rollback restart is the SECOND restart of the promotion (the first is
# the candidate). Only then may the body switch to the post-rollback one.
n=\$(grep -c 'restart' "$ROOT/log/calls" 2>/dev/null || echo 0)
if [[ "\$n" -ge 2 && -f "\$g" ]]; then cat "\$g"; exit 0; fi
if [[ -f "\$h" ]]; then cat "\$h"; exit 0; fi
[[ -f "\$f" ]] || exit 7
cat "\$f"
EOF
  chmod +x "$ROOT/bin/curl"
}

# systemctl stub whose restart exit code depends on the restart number:
# the FIRST restart is the candidate (succeeds), later ones are rollback.
write_systemctl_rollback_restart_fail() {
  cat > "$ROOT/bin/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$ROOT/log/calls"
case "\$*" in
  *restart*)
    n=\$(grep -c 'restart' "$ROOT/log/calls" 2>/dev/null || echo 0)
    [[ \$n -le 1 ]] && exit 0
    exit 1
    ;;
  *) exit 0 ;;
esac
EOF
  chmod +x "$ROOT/bin/systemctl"
}

run() {
  NOESIS_RELEASES_ROOT="$ROOT/releases" \
  NOESIS_POLL_SLEEP=0.05 \
  NOESIS_HEALTH_TIMEOUT=10 \
  NOESIS_SYSTEMCTL="$ROOT/bin/systemctl" \
  NOESIS_CURL="$ROOT/bin/curl" \
  HOME="$ROOT/home" \
  bash "$SCRIPT" "$@"
}

current_target() { readlink -f "$ROOT/releases/current" 2>/dev/null | xargs -r basename; }
unit_working_dir() { sed -n 's/^WorkingDirectory=//p' "$ROOT/home/.config/systemd/user/noesis.service"; }

echo "== 1. successful promotion commits only after verification =="
build_fixture
write_curl
# The candidate reports its own build identity -> verification passes.
echo '{"status":"ok","bootstrapped":true,"build":"build-cand","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "0" "promotion exits 0 on verified candidate"
assert_eq "$(current_target)" "cand" "current pointer moved to candidate"
assert_contains "$out" "state=committed" "promotion reports committed state"
assert_contains "$out" "build-cand" "verification saw the candidate build id"
assert_eq "$(unit_working_dir)" "$ROOT/releases/cand" "unit pinned to candidate release"
[[ -f "$ROOT/log/restarted" ]] && ok "candidate service restarted" || bad "candidate service not restarted"

echo
echo "== 2. wrong build identity is rejected and rolled back =="
build_fixture
write_curl
# Candidate is running but reports the PREVIOUS build -> must not commit.
echo '{"status":"ok","bootstrapped":true,"build":"build-prev","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion exits 1 on wrong build identity"
assert_eq "$(current_target)" "prev" "current pointer NOT moved to rejected candidate"
assert_contains "$out" "health verification FAILED" "failure surfaced"
assert_contains "$out" "rollback: previous unit definition restored" "unit rolled back"
assert_contains "$out" "rollback: previous release" "rollback restarted AND verified previous release"
assert_contains "$(cat "$ROOT/home/.config/systemd/user/noesis.service")" "WorkingDirectory=/old/prev" "unit restored to the exact previous bytes"

echo
echo "== 3. rollback failure is reported as critical =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":true,"build":"build-prev","schemaVersion":7}' > "$ROOT/log/health.json"
# Make the restart of the previous release fail.
cat > "$ROOT/bin/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$ROOT/log/calls"
case "\$*" in
  *restart*)
    n=\$(grep -c 'restart' "$ROOT/log/calls" 2>/dev/null || echo 0)
    # First restart = candidate start (succeeds). Later restarts = rollback
    # of the previous release (fails), which is the defect under test.
    [[ \$n -le 1 ]] && exit 0
    exit 1
    ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$ROOT/bin/systemctl"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion still exits 1 when rollback fails"
assert_contains "$out" "ROLLBACK CRITICAL" "rollback failure is critical, not silent"
assert_contains "$out" "ROLLBACK INCOMPLETE" "unknown production state is stated"
assert_eq "$(current_target)" "prev" "current pointer still untouched"

echo
echo "== 4. schema newer than candidate is rejected =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":true,"build":"build-cand","schemaVersion":99}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion exits 1 on newer schema"
assert_eq "$(current_target)" "prev" "current pointer NOT moved"
assert_contains "$out" "health verification FAILED" "schema mismatch surfaced"

echo
echo "== 5. not-bootstrapped candidate is rejected =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":false,"build":"build-cand","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion exits 1 when not bootstrapped"
assert_eq "$(current_target)" "prev" "current pointer NOT moved"

echo
echo "== 6. unverified candidate never reaches the pointer =="
build_fixture
write_curl
# Server never becomes reachable.
rm -f "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion exits 1 when health never succeeds"
assert_eq "$(current_target)" "prev" "current pointer never moved"
assert_contains "$out" "health verification FAILED" "unreachable candidate surfaced"

echo
echo "== 7. rehearsal never touches production =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":true,"build":"build-cand","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand --rehearse --port 8799 --unit noesis-rehearsal.service 2>&1)"; rc=$?
assert_eq "$rc" "0" "rehearsal exits 0"
assert_eq "$(current_target)" "prev" "rehearsal leaves current pointer alone"
assert_contains "$out" "current pointer still NOT touched" "rehearsal states pointer untouched"
[[ -f "$ROOT/home/.config/systemd/user/noesis-rehearsal.service" ]] \
  && ok "rehearsal wrote its own unit" || bad "rehearsal unit missing"
[[ ! -f "$ROOT/home/.config/systemd/user/noesis.service.prev" ]] \
  && ok "rehearsal did not touch the production unit" || bad "production unit was modified"

echo
echo "== 7b. failed rehearsal leaves no crash-looping unit behind =="
build_fixture
write_curl
# Health never satisfies the identity check: the rehearsal must fail closed
# AND stop/remove its own unit rather than leaving it retrying forever.
echo '{"status":"ok","bootstrapped":true,"build":"wrong-build","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand --rehearse --port 8799 --unit noesis-rehearsal.service 2>&1)"; rc=$?
assert_eq "$rc" "1" "failed rehearsal exits non-zero"
assert_contains "$out" "stopped and removed" "failed rehearsal reports unit cleanup"
assert_eq "$(current_target)" "prev" "failed rehearsal leaves current pointer alone"
[[ ! -f "$ROOT/home/.config/systemd/user/noesis-rehearsal.service" ]] \
  && ok "failed rehearsal removed its unit" || bad "failed rehearsal left a live unit behind"

echo
echo "== 8. incomplete release is refused before any state change =="
build_fixture
write_curl
rm -f "$ROOT/releases/cand/.release-complete"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "incomplete release refused"
assert_eq "$(current_target)" "prev" "current pointer untouched"
assert_contains "$out" "incomplete" "refusal reason is explicit"

echo
echo "== 9. dry-run changes nothing =="
build_fixture
write_curl
before_link="$(readlink "$ROOT/releases/current")"
before_unit="$(sha256sum "$ROOT/home/.config/systemd/user/noesis.service" | awk '{print $1}')"
out="$(run cand --dry-run 2>&1)"; rc=$?
assert_eq "$rc" "0" "dry-run exits 0"
assert_eq "$(readlink "$ROOT/releases/current")" "$before_link" "dry-run leaves pointer untouched"
assert_eq "$(sha256sum "$ROOT/home/.config/systemd/user/noesis.service" | awk '{print $1}')" "$before_unit" "dry-run leaves unit untouched"
assert_contains "$out" "dry run" "dry-run is labelled"
assert_contains "$out" "unit sha256 (before)" "dry-run reports unit hash"
assert_contains "$out" "after verification" "promotion dry-run marks the pointer move as post-verification"

echo
echo "== 9b. rehearsal dry-run never promises a pointer move =="
build_fixture
before_link="$(readlink "$ROOT/releases/current")"
out="$(run cand --dry-run --rehearse --unit noesis-rehearsal.service --port 8799 --data-dir "$ROOT/rehearsal-data" 2>&1)"; rc=$?
assert_eq "$rc" "0" "rehearsal dry-run exits 0"
assert_contains "$out" "rehearsal never touches" "rehearsal plan says the pointer is not moved"
assert_not_contains "$out" "would repoint:  $ROOT/releases/current" "rehearsal plan does not claim a repoint"
assert_eq "$(readlink "$ROOT/releases/current")" "$before_link" "rehearsal dry-run leaves pointer untouched"
assert_contains "$out" "restart noesis-rehearsal" "rehearsal restarts its own unit, not production"
assert_not_contains "$out" "restart noesis.service" "rehearsal never restarts the production unit"

echo
echo "== 10. --list reports the live release =="
build_fixture
out="$(run --list 2>&1)"
assert_contains "$out" "current -> $ROOT/releases/prev" "--list shows live pointer"
assert_contains "$out" "cand" "--list enumerates releases"
# `current` is a symlink to a release, not a release entry of its own.
if [[ "$(grep -c '^  current ' <<<"$out")" == "0" ]]; then
  ok "--list does not enumerate the current symlink as a release"
else
  bad "--list enumerated the current symlink as a release"
fi

echo
echo "== 11. worktree (non-promotable) release is refused on promotion =="
build_fixture
write_curl
echo "worktree-deadbeef" > "$ROOT/releases/cand/.release-commit"
echo '{"status":"ok","bootstrapped":true,"build":"worktree-deadbeef","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "worktree release refused on promotion"
assert_contains "$out" "non-promotable worktree" "refusal names the reason"
assert_eq "$(current_target)" "prev" "current pointer untouched"
# --rehearse may still exercise the mechanics against the same release.
out="$(run cand --rehearse --port 8799 --unit noesis-rehearsal.service 2>&1)"; rc=$?
assert_eq "$rc" "0" "worktree release allowed under --rehearse"
assert_eq "$(current_target)" "prev" "rehearsal still leaves the pointer alone"

echo
echo "== 12. invalid and reserved release names are refused =="
build_fixture
write_curl
# `current` resolves to a real, complete, verifiable release, so without the
# name guard it would promote (rc 0). Health matches prev's identity on
# purpose: the ONLY thing that can stop this is the name validation itself.
echo '{"status":"ok","bootstrapped":true,"build":"build-prev","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run current 2>&1)"; rc=$?
assert_eq "$rc" "1" "reserved name 'current' refused"
assert_contains "$out" "reserved release name" "refusal names the reservation, not a later check"
assert_eq "$(current_target)" "prev" "pointer untouched"
# Traversal must never be accepted as a release name either.
out="$(run "../releases/cand" 2>&1)"; rc=$?
assert_eq "$rc" "1" "path-traversal name refused"
assert_contains "$out" "invalid release name" "traversal rejected by the name guard"
for bad_name in ".hidden" "with space"; do
  out="$(run "$bad_name" 2>&1)"; rc=$?
  assert_eq "$rc" "1" "release name '$bad_name' refused"
  assert_contains "$out" "invalid release name" "'$bad_name' rejected by the name guard"
done
assert_eq "$(current_target)" "prev" "pointer untouched after name refusals"

echo
echo "== 13. candidate restart failure still triggers full rollback =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":true,"build":"build-prev","schemaVersion":7}' > "$ROOT/log/health.json"
# The candidate's own restart fails; the rollback restart must still run.
cat > "$ROOT/bin/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$ROOT/log/calls"
case "\$*" in
  *restart*)
    n=\$(grep -c 'restart' "$ROOT/log/calls" 2>/dev/null || echo 0)
    [[ \$n -eq 1 ]] && exit 1   # candidate restart fails
    exit 0                      # rollback restart works
    ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$ROOT/bin/systemctl"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion exits 1 when the candidate restart fails"
assert_contains "$out" "restart of the candidate release failed" "restart failure surfaced"
assert_contains "$out" "rollback: previous unit definition restored" "rollback ran despite restart failure"
assert_contains "$(cat "$ROOT/home/.config/systemd/user/noesis.service")" "WorkingDirectory=/old/prev" "previous unit restored"
assert_eq "$(current_target)" "prev" "pointer untouched"

echo
echo "== 14. rollback verifies a legacy release with no build field =="
build_fixture
write_curl
# Candidate fails identity, then the restored legacy release reports no
# `.build` at all (pre-89c974d health) while being active + bootstrapped.
echo '{"status":"ok","bootstrapped":true,"build":"build-cand","schemaVersion":7}' > "$ROOT/log/health.json"
echo '{"status":"ok","bootstrapped":true,"version":"0.1.0"}' > "$ROOT/log/health-after-rollback.json"
cat > "$ROOT/bin/systemctl" <<EOF
#!/usr/bin/env bash
echo "systemctl \$*" >> "$ROOT/log/calls"
case "\$*" in
  *restart*)
    n=\$(grep -c 'restart' "$ROOT/log/calls" 2>/dev/null || echo 0)
    [[ \$n -le 1 ]] && exit 0
    exit 0
    ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$ROOT/bin/systemctl"
# Force a candidate failure by making its build identity wrong.
echo '{"status":"ok","bootstrapped":true,"build":"wrong-candidate","schemaVersion":7}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion fails on wrong candidate identity"
assert_contains "$out" "legacy health" "legacy rollback path identified"
assert_not_contains "$out" "ROLLBACK CRITICAL" "legacy rollback is NOT reported critical"
assert_contains "$out" "rollback: previous release" "rollback verified the previous release"

echo
echo "== 15. rollback survives a non-JSON health body =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":true,"build":"wrong-candidate","schemaVersion":7}' > "$ROOT/log/health.json"
printf '<html>502 Bad Gateway</html>' > "$ROOT/log/health-nonjson.txt"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion fails cleanly on non-JSON health"
assert_contains "$out" "ROLLBACK CRITICAL" "rollback critical path still reported"
assert_not_contains "$out" "unbound variable" "no shell abort on non-JSON body"
assert_contains "$out" "ROLLBACK INCOMPLETE" "unknown state is stated, not silent"

echo
echo "== 16. non-integer schemaVersion is rejected =="
build_fixture
write_curl
echo '{"status":"ok","bootstrapped":true,"build":"build-cand","schemaVersion":"bad"}' > "$ROOT/log/health.json"
out="$(run cand 2>&1)"; rc=$?
assert_eq "$rc" "1" "promotion exits 1 on non-integer schemaVersion"
assert_eq "$(current_target)" "prev" "current pointer NOT moved"
assert_contains "$out" "health verification FAILED" "bad schema surfaced as verification failure"

echo
echo "----------------------------------------"
echo "passed: $pass   failed: $fail"
[[ "$fail" == 0 ]]
