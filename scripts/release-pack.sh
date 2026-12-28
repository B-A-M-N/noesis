#!/usr/bin/env bash
# Noesis release packaging (P2-02 immutable release layout).
#
# Packages the CURRENT CHECKOUT's committed artifacts into an immutable
# release directory and atomically repoints the `current` symlink. Never
# runs builds inside a live service tree: packaging happens in a throwaway
# staging dir, then artifacts move into ~/noesis-releases/<name>.
#
# Release dir layout:
#   ~/noesis-releases/<name>/          immutable build (dist + prod deps)
#   ~/noesis-releases/current -> <name>  atomic symlink swap (ln -sfn + mv -T)
#   Data (~/.noesis) and master key stay OUTSIDE releases, untouched here.
#
# Usage:
#   scripts/release-pack.sh <name>        # package working tree -> release
#   scripts/release-pack.sh <name> --from-ref <git-ref>  # package a ref via git archive
set -euo pipefail

NAME="${1:?usage: release-pack.sh <name> [--from-ref <git-ref>]}"
FROM_REF=""
if [[ "${2:-}" == "--from-ref" ]]; then
  FROM_REF="${3:?--from-ref requires a git ref}"
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
RELEASES_ROOT="${HOME}/noesis-releases"
TARGET="${RELEASES_ROOT}/${NAME}"
STAGING="$(mktemp -d /tmp/noesis-release.XXXXXX)"
cleanup() { rm -rf "$STAGING"; }
trap cleanup EXIT

if [[ -d "$TARGET" ]]; then
  echo "refusing to overwrite existing release: $TARGET" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
PNPM_BIN="$(command -v pnpm)"

echo "==> Staging sources (${FROM_REF:+git archive $FROM_REF}${FROM_REF:-working tree})"
mkdir -p "$STAGING/src"
if [[ -n "$FROM_REF" ]]; then
  git -C "$REPO" archive "$FROM_REF" | tar -x -C "$STAGING/src"
else
  # Working-tree packaging: copy tracked sources only (never .git, node_modules).
  rsync -a \
    --exclude node_modules --exclude .git --exclude data --exclude .noesis \
    --exclude '.verify-*' --exclude '*.log' --exclude test-results \
    --exclude playwright-report --exclude e2e-server.log \
    "$REPO"/ "$STAGING/src"/
fi

echo "==> Building in staging (never in the service tree)"
cd "$STAGING/src"
"$PNPM_BIN" install --frozen-lockfile
"$PNPM_BIN" build
"$PNPM_BIN" install --frozen-lockfile --prod

echo "==> Installing immutable release -> $TARGET"
mkdir -p "$RELEASES_ROOT"
mv "$STAGING/src" "$TARGET"
# Release metadata is written BEFORE the tree is locked down.
printf '%s\n' "$([[ -n "$FROM_REF" ]] && git -C "$REPO" rev-parse "$FROM_REF" || git -C "$REPO" rev-parse HEAD)" > "$TARGET/.release-commit"
"$NODE_BIN" -v > "$TARGET/.release-node"
# Immutability: strip anything mutable and lock the tree down for the
# runtime user (this host runs the service as the operator user).
chmod -R a-w "$TARGET" || true

echo "==> Atomically repointing current -> $NAME"
ln -sfn "$TARGET" "${RELEASES_ROOT}/.current.tmp.$$"
mv -T "${RELEASES_ROOT}/.current.tmp.$$" "${RELEASES_ROOT}/current"

echo "release $NAME ready ($(cat "$TARGET/.release-commit"))"
echo "  current -> $(readlink "${RELEASES_ROOT}/current")"
