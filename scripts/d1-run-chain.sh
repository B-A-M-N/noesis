#!/usr/bin/env bash
# D1 history chain — end-to-end recoverability against REAL historical builds.
#
# Builds three historical revisions in disposable trees, seeds a synthetic
# database with each (its own code), then proves against the CURRENT build:
#   1. the historical build creates a verified backup of its own db;
#   2. the current build opens the historical db in place TWICE (upgrade +
#      restart): chat retained, schema converged to the current ladder;
#   3. the current build creates a verified backup of the upgraded db;
#   4. restore into an empty target + fresh open sees the chat;
#   5. the historical build REFUSES a future-schema snapshot (fail closed)
#      and restores its OWN original snapshot successfully (rollback).
#
# Prerequisites: git, pnpm, node. Runtime ~2 minutes. No network.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d /tmp/d1-chain-XXXX)"
trap 'rm -rf "$WORK"' EXIT
cd "$REPO"

echo "[d1] extracting historical trees"
for rev in c042462 73ba573 af852c7; do
  mkdir -p "$WORK/hist-$rev"
  git archive "$rev" | tar -x -C "$WORK/hist-$rev"
  cp -r "$REPO/node_modules" "$WORK/hist-$rev/node_modules"
done

echo "[d1] building historical revisions (cold, in isolated trees)"
for rev in c042462 73ba573 af852c7; do
  (cd "$WORK/hist-$rev" && pnpm build > /dev/null 2>&1)
done

echo "[d1] seeding one synthetic database per historical build"
: > "$WORK/hist-dirs.txt"
for rev in c042462 73ba573 af852c7; do
  out=$(node "$REPO/scripts/d1-seed-historical.mjs" "$WORK/hist-$rev/apps/server/dist/main.js" 2>/dev/null | grep DATADIR | cut -d= -f2)
  echo "$rev $out" >> "$WORK/hist-dirs.txt"
done

echo "[d1] running the proof chain against the current build"
HIST_DIRS_FILE="$WORK/hist-dirs.txt" node "$REPO/scripts/d1-history-chain.mjs"
