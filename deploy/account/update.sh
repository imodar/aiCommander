#!/usr/bin/env bash
# Pull the latest main from GitHub and redeploy Commander inside the cPanel account.
# Run as the account (no root needed), e.g. over SSH as modarai:
#
#   bash ~/aicommander/src/deploy/account/update.sh [--force] [--with-tests] [--no-snapshot]
#
# Order: check -> git pull (fast-forward only) -> build a new release beside the running one
# -> stop -> snapshot data + secrets -> switch -> start -> health. If the new release does not
# come up healthy, or anything fails after the stop, it switches back by itself.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/account/lib.sh
. "$HERE/lib.sh"

FORCE=0; WITH_TESTS=0; SNAPSHOT=1
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --with-tests) WITH_TESTS=1 ;;
    --no-snapshot) SNAPSHOT=0 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) die "unknown option: $a (see --help)" ;;
  esac
done
export WITH_TESTS
# Root may start it too; the work is then done as the account.
if is_root; then exec runuser -u "$ACCOUNT" -- env HOME="$ACCOUNT_HOME" bash "$0" "$@"; fi
[ "$(id -un)" = "$ACCOUNT" ] || die "run as $ACCOUNT"
[ -r "$DEPLOY_CONF" ] || die "not installed yet: as root, run $SRC_DIR/deploy/account/install.sh --domain ..."

if [ "${AIC_UPDATE_STAGE2:-0}" != 1 ]; then
  exec 9>"$APP_ROOT/.update.lock"
  flock -n 9 || die "another update is running"
  say "checking before the update"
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
  git -C "$SRC_DIR" merge --ff-only --quiet FETCH_HEAD || die "the checkout cannot fast-forward to $BRANCH (local commits?). See: git -C $SRC_DIR status"
  [ "$old" != "$new" ] && git -C "$SRC_DIR" --no-pager log --oneline --no-decorate "$old..$new" | head -n 30 || true
  # Continue with the scripts from the new commit, so deploy fixes in main apply right away.
  AIC_UPDATE_STAGE2=1 exec bash "$SRC_DIR/deploy/account/update.sh" "$@"
fi

install_claude || die "could not install the Claude Code CLI; nothing was changed"
install_codex || die "could not install the Codex CLI; nothing was changed"
# OmniRoute is optional: a failure here never stops Commander's update.
omni_state="$(install_omniroute)" || { omni_state="failed"; printf '%sOmniRoute %s could not be installed (output above); Commander updates without it.%s\n' "$C_YEL" "$OMNIROUTE_VERSION" "$C_OFF" >&2; }
prev="$(readlink -f "$CURRENT" 2>/dev/null || true)"
target="$(git -C "$SRC_DIR" rev-parse HEAD)"
dir="$(build_release "$target")" || die "the build of ${target:0:7} failed (output above). The running version was not touched."

need_kb=$(( $(du -sk "$DATA_DIR" "$SECRETS_DIR" 2>/dev/null | awk '{s+=$1} END {print s+0}') + 200000 ))
free_kb=$(df -Pk "$APP_ROOT" | awk 'NR==2 {print $4}')
if [ "$SNAPSHOT" = 1 ] && [ "${free_kb:-0}" -lt "$need_kb" ]; then
  die "not enough disk for the snapshot (need ~$((need_kb / 1024)) MB). Free space, or run with --no-snapshot. Nothing was changed."
fi
write_paths_env
[ "$omni_state" != "failed" ] && write_omniroute_env

snap=""
rolled_back=0
rollback() {
  trap - ERR
  [ "$rolled_back" = 1 ] && return 0
  rolled_back=1
  printf '%sThe update did not come up healthy. Switching back.%s\n' "$C_RED" "$C_OFF" >&2
  if [ -n "$prev" ] && [ -d "$prev" ]; then
    svc stop "$UNIT_SVC" || true
    activate_release "$prev" || true
    svc reset-failed "$UNIT_SVC" 2>/dev/null || true
    svc start "$UNIT_SVC" || true
    if wait_healthy 60; then say "rolled back to $(basename "$prev"); Commander runs the previous version"
    else say "the previous version does not start either; as root: journalctl -u $UNIT_SVC -n 80"; fi
  else
    svc start "$UNIT_SVC" || true
  fi
  if [ -n "$snap" ] && [ -f "$snap/data.tar.gz" ]; then
    say "data from just before the update: $snap. If the old version misreads data the new one changed, restore it:"
    say "  sudo systemctl stop $UNIT_SVC && mv $DATA_DIR $DATA_DIR.failed-\$(date +%s) && tar -C $STATE_DIR -xzf $snap/data.tar.gz && sudo systemctl start $UNIT_SVC"
  fi
}
trap 'rollback; die "update to ${target:0:7} failed and was rolled back"' ERR

say "stopping Commander"
svc stop "$UNIT_SVC"
if [ "$SNAPSHOT" = 1 ]; then
  snap="$APP_ROOT/pre-update/$(date -u +%Y%m%d-%H%M%S)"
  mkdir -p "$snap"
  tar -C "$STATE_DIR" -czf "$snap/data.tar.gz" data
  tar -C "$STATE_DIR" -czf "$snap/secrets.tar.gz" secrets
  chmod 600 "$snap"/*.tar.gz
  say "snapshot of data and secrets: $snap"
  ls -1dt "$APP_ROOT"/pre-update/*/ 2>/dev/null | tail -n +6 | xargs -r rm -rf || true
fi
activate_release "$dir"
svc start "$UNIT_SVC"

if ! wait_healthy 60; then
  rollback
  rm -rf "$dir"
  die "update to ${target:0:7} failed and was rolled back"
fi
trap - ERR
prune_releases

if [ "$omni_state" != "failed" ] && [ -x "$OMNI_BIN" ]; then
  if ! systemctl cat "$UNIT_OMNI" >/dev/null 2>&1 || ! sudo -n -l "$SYSTEMCTL" restart "$UNIT_OMNI" >/dev/null 2>&1; then
    printf '%sOmniRoute is installed but not set up as a service yet. Once, as root:%s bash %s/deploy/account/install.sh --domain %s\n' "$C_YEL" "$C_OFF" "$SRC_DIR" "$DOMAIN"
  else
    if [ "$omni_state" = "changed" ] || ! omniroute_healthy; then
      say "restarting OmniRoute $OMNIROUTE_VERSION"
      svc reset-failed "$UNIT_OMNI" 2>/dev/null || true
      svc restart "$UNIT_OMNI" || true
    fi
    if wait_omniroute 90; then omniroute_setup && prune_omniroute || true
    else printf '%sOmniRoute does not answer on 127.0.0.1:%s. Commander works without it. Log (as root): journalctl -u %s -n 50%s\n' "$C_YEL" "$OMNIROUTE_PORT" "$UNIT_OMNI" "$C_OFF"; fi
  fi
fi

say "checking everything after the update"
if bash "$HERE/check.sh" --stage post; then
  printf '\n%sUpdated to %s%s (%s).\n' "$C_GRN" "${target:0:7}" "$C_OFF" "$(git -C "$SRC_DIR" log -1 --format=%s "$target")"
else
  die "Commander runs ${target:0:7}, but some checks fail (above). Each [FAIL] line shows its fix."
fi
