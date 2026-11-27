#!/usr/bin/env bash
# Pull the latest main from GitHub and redeploy Commander. Checks everything before and after.
#
#   sudo bash /opt/aicommander/src/deploy/host/update.sh [--force] [--with-tests] [--no-snapshot]
#
#   --force         rebuild and restart even when already on the latest commit
#   --with-tests    run the repository checks (typecheck + tests) on the new release first
#   --no-snapshot   skip the copy of data/ and secrets/ taken before the switch
#
# Order: check -> git pull (fast-forward only) -> build a new release beside the running one
# -> stop -> snapshot data -> switch -> start -> health. If the new release does not come up
# healthy, it switches back to the previous release by itself. Data is never deleted.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/host/lib.sh
. "$HERE/lib.sh"

FORCE=0; WITH_TESTS=0; SNAPSHOT=1
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --with-tests) WITH_TESTS=1 ;;
    --no-snapshot) SNAPSHOT=0 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) die "unknown option: $a (see --help)" ;;
  esac
done
export WITH_TESTS
need_root
[ -r "$DEPLOY_CONF" ] || die "Commander is not installed here yet: run install.sh first"

if [ "${AIC_UPDATE_STAGE2:-0}" != 1 ]; then
  exec 9>/run/aicommander-deploy.lock
  flock -n 9 || die "another install or update is running"

  say "checking the server before the update"
  bash "$HERE/check.sh" --stage preupdate || die "fix the [FAIL] lines above first; nothing was changed"

  say "fetching $BRANCH from GitHub"
  git -C "$SRC_DIR" fetch --quiet origin "$BRANCH" || die "git fetch failed (network or deploy key); nothing was changed"
  old="$(git -C "$SRC_DIR" rev-parse HEAD)"
  new="$(git -C "$SRC_DIR" rev-parse FETCH_HEAD)"
  running="$(release_sha "$(readlink -f "$CURRENT")")"
  if [ "$old" = "$new" ] && [ "$running" = "$new" ] && [ "$FORCE" = 0 ]; then
    say "already on the latest $BRANCH (${new:0:7}); nothing to deploy"
    exec bash "$HERE/check.sh" --stage post
  fi
  git -C "$SRC_DIR" merge --ff-only --quiet FETCH_HEAD \
    || die "the checkout cannot fast-forward to $BRANCH (local commits?). See: git -C $SRC_DIR status"
  [ "$old" != "$new" ] && git -C "$SRC_DIR" --no-pager log --oneline --no-decorate "$old..$new" | head -n 30 || true
  # Run the rest with the scripts from the new commit, so deploy fixes in main apply right away.
  AIC_UPDATE_STAGE2=1 exec bash "$SRC_DIR/deploy/host/update.sh" "$@"
fi

prev="$(readlink -f "$CURRENT" 2>/dev/null || true)"
target="$(git -C "$SRC_DIR" rev-parse HEAD)"
dir="$(build_release "$target")" || die "the build of ${target:0:7} failed (output above). The running version was not touched."

say "stopping Commander"
systemctl stop "$UNIT_SVC"
if [ "$SNAPSHOT" = 1 ]; then
  snap="$APP_ROOT/pre-update/$(date -u +%Y%m%d-%H%M%S)"
  install -d -m 700 "$APP_ROOT/pre-update" "$snap"
  tar -C "$STATE_DIR" -czf "$snap/data.tar.gz" data
  tar -C "$STATE_DIR" -czf "$snap/secrets.tar.gz" secrets
  chmod 600 "$snap"/*.tar.gz
  say "snapshot of data and secrets: $snap"
  # keep the 5 newest snapshots
  ls -1dt "$APP_ROOT"/pre-update/*/ 2>/dev/null | tail -n +6 | xargs -r rm -rf || true
fi

activate_release "$dir"
write_system_files
[ "$PROXY" = "caddy" ] && write_caddyfile
systemctl restart "$UNIT_ADV"
systemctl start "$UNIT_SVC"

if ! wait_healthy 60; then
  printf '%sThe new release did not become healthy. Switching back.%s\n' "$C_RED" "$C_OFF" >&2
  journalctl -u "$UNIT_SVC" -n 15 --no-pager -o cat >&2 || true
  if [ -n "$prev" ] && [ -d "$prev" ]; then
    systemctl stop "$UNIT_SVC" || true
    activate_release "$prev"
    write_system_files
    # The crash loop may have hit systemd's start limit; clear it before starting the old release.
    systemctl reset-failed "$UNIT_SVC" 2>/dev/null || true
    systemctl restart "$UNIT_ADV" || true
    systemctl start "$UNIT_SVC" || true
    if wait_healthy 60; then
      say "rolled back to $(basename "$prev"); Commander runs the previous version"
    else
      say "the previous version does not start either: journalctl -u $UNIT_SVC -n 80"
    fi
    [ "$SNAPSHOT" = 1 ] && say "data from just before the update: $snap (restore: stop the service, move $DATA_DIR aside, tar -C $STATE_DIR -xzf $snap/data.tar.gz)"
  fi
  die "update to ${target:0:7} failed and was rolled back"
fi
prune_releases

say "checking everything after the update"
if bash "$HERE/check.sh" --stage post; then
  printf '\n%sUpdated to %s%s (%s).\n' "$C_GRN" "${target:0:7}" "$C_OFF" "$(git -C "$SRC_DIR" log -1 --format=%s "$target")"
else
  die "Commander runs ${target:0:7}, but some checks fail (above). Each [FAIL] line shows its fix."
fi
