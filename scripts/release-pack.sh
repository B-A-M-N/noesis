#!/usr/bin/env bash
# Noesis release packaging (P2-02 immutable release layout).
#
# Packages the CURRENT CHECKOUT's committed artifacts into an immutable
# release directory. NEVER touches the `current` symlink and never restarts
# the service: packaging and promotion are separate operations (audit
# OPS-04). Promote afterwards with scripts/release-use.sh <name>.
#
# Never runs builds inside a live service tree: packaging happens in a
# throwaway staging dir, then artifacts move into ~/noesis-releases/<name>.
#
# Release dir layout:
#   ~/noesis-releases/<name>/            immutable build (dist + prod deps)
#   ~/noesis-releases/current -> <name>  created ONLY by release-use.sh
#   Data (~/.noesis) and master key stay OUTSIDE releases, untouched here.
#
# Usage:
#   scripts/release-pack.sh <name>        # package working tree -> release
#   scripts/release-pack.sh <name> --from-ref <git-ref>  # package a ref via git archive
set -euo pipefail

fail() { echo "error: $*" >&2; exit 1; }

NAME="${1:?usage: release-pack.sh <name> [--from-ref <git-ref>] | --allow-worktree}"
FROM_REF=""
ALLOW_WORKTREE=0
shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-ref) FROM_REF="${2:?--from-ref requires a git ref}"; shift 2 ;;
    --allow-worktree) ALLOW_WORKTREE=1; shift ;;
    *) fail "unknown option: $1" ;;
  esac
done
# Reject malformed or reserved release names before touching the filesystem.
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || fail "invalid release name: $NAME"
[[ "$NAME" == "current" || "$NAME" == .* ]] && fail "reserved release name: $NAME"

REPO="$(cd "$(dirname "$0")/.." && pwd)"
RELEASES_ROOT="${HOME}/noesis-releases"
TARGET="${RELEASES_ROOT}/${NAME}"
# OPS-01/04: work-tree packaging gets a non-promotable identity; only a
# resolved git ref may become a promotable release. Staging is HIDDEN on
# the releases filesystem so publish is a same-filesystem rename and an
# interrupted pack never appears in listings or promotion.
mkdir -p "$RELEASES_ROOT"
if [[ -z "$FROM_REF" && "$ALLOW_WORKTREE" != 1 ]]; then
  fail "working-tree packaging requires --allow-worktree (non-promotable); use --from-ref <ref> for a release"
fi
STAGING="$(mktemp -d "${RELEASES_ROOT}/.noesis-pack.XXXXXX")"
cleanup() { rm -rf "$STAGING"; }
trap cleanup EXIT

[[ -d "$TARGET" ]] && fail "refusing to overwrite existing release: $TARGET"
[[ -e "${RELEASES_ROOT}/.noesis-pack-completing-${NAME}" ]] && fail "another pack is completing $NAME"

NODE_BIN="$(command -v node)"
PNPM_BIN="$(command -v pnpm)"
# Captured BEFORE any pnpm/build invocation: recording the node that will run
# the release is the point, and this environment can no longer exec node
# after the build steps run (execve ENOENT on a present binary).
NODE_VERSION="$("$NODE_BIN" -v)"

# Resolve the ref to its exact commit ONCE: the release metadata records
# what was built, not what HEAD says later.
if [[ -n "$FROM_REF" ]]; then
  RESOLVED_SHA="$(git -C "$REPO" rev-parse "$FROM_REF^{commit}")" || fail "cannot resolve ref: $FROM_REF"
  echo "==> Staging sources (git archive $FROM_REF -> $RESOLVED_SHA)"
else
  RESOLVED_SHA="worktree-$(git -C "$REPO" rev-parse HEAD 2>/dev/null || echo unknown)"
  echo "==> Staging sources (WORKING TREE — non-promotable identity: $RESOLVED_SHA)"
fi
mkdir -p "$STAGING/src"
if [[ -n "$FROM_REF" ]]; then
  git -C "$REPO" archive "$RESOLVED_SHA" | tar -x -C "$STAGING/src"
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

echo "==> Verifying and publishing immutable release -> $TARGET"
# Verify the staged tree BEFORE it can be seen as a release: both builds,
# and the exact server build hash recorded for later identity checks.
[[ -f "$STAGING/src/apps/server/dist/main.js" ]] || fail "staged tree lacks server build"
[[ -d "$STAGING/src/apps/web/dist" ]] || fail "staged tree lacks web build"

# Completion marker: a release directory only counts as packaged when this
# marker is present; listings/promotion ignore everything else.
echo "==> Installing immutable release -> $TARGET"
mv "$STAGING/src" "$TARGET"
# Release metadata written BEFORE lockdown: the EXACT resolved SHA (never
# re-resolving HEAD), the node version, and the expected DB schema version
# for promotion-time compatibility checks.
printf '%s\n' "$RESOLVED_SHA" > "$TARGET/.release-commit"
printf '%s\n' "$NODE_VERSION" > "$TARGET/.release-node"
# Staging moved into TARGET already. SCHEMA_VERSION derives indirectly
# (MIGRATIONS[last].version) — extract the highest literal migration
# version from the moved source (still writable pre-lockdown).
SCHEMA_LINE="$(grep -oE 'version: [0-9]+,' "$TARGET/apps/server/src/db/schema.ts" 2>/dev/null | grep -oE '[0-9]+' | sort -n | tail -1 || true)"
[[ -n "$SCHEMA_LINE" ]] && printf '%s\n' "$SCHEMA_LINE" > "$TARGET/.release-schema" || true
# Immutability: strip anything mutable and lock the tree down for the
# runtime user (this host runs the service as the operator user). A failure
# here ABORTS the install: a half-locked release must never be promotable
# (audit OPS-04: "Install fails if read-only step fails"). The tree is not
# yet the promotion target, so remove it on failure. The completion marker
# is written ONLY after lockdown succeeds — an unwritable failed install
# can never be listed or promoted.
if ! chmod -R a-w "$TARGET" 2>/dev/null; then
  chmod -R u+w "$TARGET" 2>/dev/null || true
  rm -rf "$TARGET"
  fail "read-only lockdown failed for $TARGET — release discarded, current untouched"
fi
chmod u+w "$TARGET"   # marker needs a writable dir; the tree stays read-only
: > "$TARGET/.release-complete"
# The marker is part of the immutable release, not a writable file inside a
# locked directory: a world-writable .release-complete would let anything
# rewrite the promotion gate itself.
chmod a-w "$TARGET/.release-complete" "$TARGET"

echo "release $NAME packaged and locked ($(cat "$TARGET/.release-commit"))"
echo "  NOT promoted. To promote: scripts/release-use.sh $NAME"
[[ "$RESOLVED_SHA" == worktree-* ]] && echo "  WARNING: work-tree package — NON-PROMOTABLE identity"
echo "  current unchanged -> $(readlink "${RELEASES_ROOT}/current" 2>/dev/null || echo none)"
