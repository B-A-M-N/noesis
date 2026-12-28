#!/usr/bin/env bash
# OPS-14 container rehearsal: build the image from the repo Dockerfile and
# prove it can actually serve, report its build identity, and persist data
# across a restart.
#
#   scripts/docker-rehearsal.sh [commit] [schema]
#
# Uses a throwaway container name and port; never touches the live service.
# Requires a working docker daemon.
set -euo pipefail

COMMIT="${1:-$(git rev-parse HEAD)}"
SCHEMA="${2:-}"
IMAGE="noesis-docker-rehearsal:$$"
NAME="noesis-docker-rehearsal-$$"
PORT="${NOESIS_DOCKER_PORT:-8899}"
DATA_DIR="$(mktemp -d)"
KEY="$(head -c 32 /dev/urandom | xxd -p)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  # The container writes as uid 1001; remove as root when needed.
  rm -rf "$DATA_DIR" 2>/dev/null || sudo rm -rf "$DATA_DIR" 2>/dev/null || true
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }

# A world-writable data dir: the image runs as a non-root user.
chmod 777 "$DATA_DIR"

echo "== building $IMAGE (commit ${COMMIT:0:12}, schema ${SCHEMA:-none}) =="
docker build -t "$IMAGE" -f Dockerfile \
  --build-arg NOESIS_BUILD_COMMIT="$COMMIT" \
  --build-arg NOESIS_SCHEMA_VERSION="$SCHEMA" . >/dev/null

echo "== start without a master key: must fail closed =="
if docker run --rm --name "${NAME}-nokey" -v "$DATA_DIR:/data" "$IMAGE" >/dev/null 2>&1; then
  fail "container started without a master key"
fi
pass "container fails closed without a master key"

echo "== start with a key =="
docker run -d --name "$NAME" -e NOESIS_MASTER_KEY_INLINE="$KEY" \
  -v "$DATA_DIR:/data" -p "${PORT}:8787" "$IMAGE" >/dev/null

health() { curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/v1/health" 2>/dev/null; }
body=""
for _ in $(seq 1 30); do
  sleep 1
  body="$(health || true)"
  [[ -n "$body" ]] && break
done
[[ -n "$body" ]] || fail "container never became healthy"
pass "container serves /api/v1/health"

# Identity: the container must report the commit it was built with, never "dev".
case "$body" in
  *"\"build\":\"$COMMIT\""*) pass "health reports the built commit" ;;
  *) fail "health did not report $COMMIT (got: $body)" ;;
esac
case "$body" in
  *'"build":"dev"'*) fail "health reported build \"dev\" — the marker is missing" ;;
esac
case "$body" in
  *'"bootstrapped":false'*) pass "health reports an unbootstrapped fresh volume" ;;
  *) fail "fresh volume did not report bootstrapped:false (got: $body)" ;;
esac

# Web assets must be served from the image.
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${PORT}/")"
[[ "$code" == "200" ]] || fail "web root did not serve 200 (got $code)"
pass "container serves the web bundle"

# Persistence: restart and confirm the data volume survived.
docker restart "$NAME" >/dev/null
body=""
for _ in $(seq 1 30); do
  sleep 1
  body="$(health || true)"
  [[ -n "$body" ]] && break
done
[[ -n "$body" ]] || fail "container did not come back after restart"
case "$body" in
  *"\"build\":\"$COMMIT\""*) pass "identity survives a restart" ;;
  *) fail "identity lost after restart (got: $body)" ;;
esac
[[ -f "$DATA_DIR/noesis.db" ]] || fail "no database persisted on the volume"
pass "data volume persisted the database"

echo
echo "container rehearsal passed"
