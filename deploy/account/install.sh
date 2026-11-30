#!/usr/bin/env bash
# Install Commander INSIDE a cPanel account, so that copying the account moves all of it.
# Run as root (WHM > Terminal, or su -), from the account's own clone:
#
#   bash /home2/modarai/aicommander/src/deploy/account/install.sh --domain ai.modar.cc [options]
#
#   --domain NAME        the HTTPS address; create it in cPanel first (Domains) and run AutoSSL
#   --owner NAME         owner login name for Commander (default: modar); the password is asked for
#   --port N             local port (default 8787)
#   --reset-password     ask for a new owner password and restart
#   --password-stdin     read the owner password from stdin instead of asking
#
# Safe to run again; after moving the account to a new server, run it once there as root.
# It never touches data, secrets or your settings file once they exist.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/account/lib.sh
. "$HERE/lib.sh"

OWNER="modar"; RESET_PW=0; PW_STDIN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?}"; shift 2 ;;
    --owner) OWNER="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --reset-password) RESET_PW=1; shift ;;
    --password-stdin) PW_STDIN=1; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
is_root || die "run as root (WHM > Terminal, or su -). Updates later run as $ACCOUNT without root."
[ -n "$DOMAIN" ] || die "give the address: --domain ai.modar.cc"
echo "$DOMAIN" | grep -qE '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' || die "--domain must be a host name like ai.modar.cc"
echo "$OWNER" | grep -qE '^[A-Za-z0-9._-]{1,64}$' || die "--owner may use letters, digits, . _ - only"
echo "$PORT" | grep -qE '^[0-9]{4,5}$' || die "--port must be a number"
[ "$ACCOUNT" != "root" ] || die "$APP_ROOT belongs to root. Clone it AS the cPanel user into ~/aicommander/src (see docs/DEPLOY-SERVER.md)"
[ "$SRC_DIR" = "$(cd "$HERE/../.." && pwd)" ] || die "run the copy in $SRC_DIR"

exec 9>"/run/aicommander-$ACCOUNT.lock"
flock -n 9 || die "another install or update is running"

if [ "$RESET_PW" = 0 ]; then
  say "checking the server"
  bash "$HERE/check.sh" --stage preinstall --domain "$DOMAIN" || die "fix the [FAIL] lines above, then run again"

  say "folders inside $APP_ROOT"
  as_acc mkdir -p "$RELEASES_DIR" "$TOOLS" "$APP_ROOT/pre-update" "$ETC_DIR" \
    "$STATE_DIR" "$DATA_DIR" "$SECRETS_DIR" "$SVC_HOME" "$STATE_DIR/orchestrator-work" "$STATE_DIR/advisor-cwd" "$STATE_DIR/workspaces"
  as_acc chmod 700 "$APP_ROOT" "$APP_ROOT/pre-update" "$ETC_DIR" "$STATE_DIR" "$DATA_DIR" "$SECRETS_DIR" "$SVC_HOME"
  [ -z "$(ls -A "$DATA_DIR")" ] && say "data folder is empty: Commander starts with no projects (no demo data)"

  install_node
  install_claude
  install_codex
  OMNI_OK=1
  install_omniroute >/dev/null || { OMNI_OK=0; printf '%sOmniRoute could not be installed (output above); Commander is installed without it. Run install.sh again later.%s\n' "$C_YEL" "$C_OFF"; }

  as_acc tee "$DEPLOY_CONF" >/dev/null <<CONF
# Written by deploy/account/install.sh. update.sh and check.sh read it.
DOMAIN="$DOMAIN"
BRANCH="$BRANCH"
PORT="$PORT"
TLS_MODE="$TLS_MODE"
CONF

  if [ -L "$CURRENT" ] && [ "$(release_sha "$(readlink -f "$CURRENT")")" = "$(as_acc git -C "$SRC_DIR" rev-parse HEAD)" ]; then
    say "release for $(as_acc git -C "$SRC_DIR" rev-parse --short HEAD) is already built"
  else
    dir="$(build_release HEAD)" || die "the build failed (output above)"
    activate_release "$dir"
  fi
  write_paths_env
  write_omniroute_env
fi

ask_password() {
  local p1 p2
  if [ "$PW_STDIN" = 1 ]; then
    IFS= read -r p1 || [ -n "$p1" ] || die "no password on stdin"
  else
    [ -r /dev/tty ] || die "no terminal to ask for the owner password"
    while :; do
      read -rsp "Owner password for '$OWNER' (12+ characters): " p1 </dev/tty; echo >/dev/tty
      [ "${#p1}" -ge 12 ] || { echo "Too short." >/dev/tty; continue; }
      read -rsp "Same password again: " p2 </dev/tty; echo >/dev/tty
      [ "$p1" = "$p2" ] && break
      echo "They differ, try again." >/dev/tty
    done
  fi
  [ "${#p1}" -ge 12 ] || die "the owner password needs 12+ characters"
  printf '%s' "$p1" | as_acc bash -c 'cd "$1" && "$2" --import tsx apps/server/src/cli/hash-password.ts' _ "$CURRENT" "$NODE"
}
set_key() { # KEY VALUE
  local tmp
  tmp="$(as_acc mktemp -p "$ETC_DIR")"
  as_acc awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="; done=0} $0 ~ "^[[:space:]]*"k"=" {print k"="v; done=1; next} {print} END{if(!done) print k"="v}' "$ENV_FILE" | as_acc tee "$tmp" >/dev/null
  as_acc mv -f "$tmp" "$ENV_FILE"
}
if [ ! -e "$ENV_FILE" ]; then
  say "creating $ENV_FILE"
  hash="$(ask_password)"
  as_acc tee "$ENV_FILE" >/dev/null <<CONF
# Your Commander settings (created by install.sh; it and update.sh never overwrite it).
# Only hashes and switches here: tokens and API keys go in on the Accounts & Keys page and
# are stored encrypted in $SECRETS_DIR.
AICOMMANDER_OWNER_USERNAME=$OWNER
# New password: as root, bash $SRC_DIR/deploy/account/install.sh --domain $DOMAIN --reset-password
AICOMMANDER_OWNER_PASSWORD_HASH='$hash'
AICOMMANDER_ALLOWED_ORIGINS=https://$DOMAIN
# Apache (cPanel) is the one proxy in front.
AICOMMANDER_TRUST_PROXY=1
# Advisor for the relay: claude or off. Its Claude account is chosen in Agent Studio.
AICOMMANDER_ADVISOR=claude
# GitHub writes (merge, comment, open PR) after your approval. Off until you set 1.
AICOMMANDER_GITHUB_WRITES=0
# Work mode (the orchestrator may edit files in a project's work location). Off until you set 1.
AICOMMANDER_ORCHESTRATOR_WRITES=0
CONF
elif [ "$RESET_PW" = 1 ]; then
  hash="$(ask_password)"
  set_key AICOMMANDER_OWNER_PASSWORD_HASH "'$hash'"
  say "owner password changed"
fi
set_key AICOMMANDER_ALLOWED_ORIGINS "https://$DOMAIN"
set_key AICOMMANDER_TRUST_PROXY 1
as_acc sed -i '/^[[:space:]]*AICOMMANDER_INSECURE_DEV_COOKIES=/d; /^[[:space:]]*AICOMMANDER_HOST=/d; /^[[:space:]]*AICOMMANDER_ALLOW_NON_LOOPBACK_BIND=/d' "$ENV_FILE"
as_acc chmod 600 "$ENV_FILE"

say "systemd unit, sudoers rule and Apache include (the only files outside $APP_ROOT)"
write_root_files
systemctl enable "$UNIT_SVC" >/dev/null 2>&1
systemctl restart "$UNIT_SVC"
wait_healthy 60 || { journalctl -u "$UNIT_SVC" -n 40 --no-pager || true; die "Commander did not become healthy (log above)"; }
write_cpanel_include
if [ "$RESET_PW" = 0 ] && [ "${OMNI_OK:-0}" = 1 ]; then
  say "starting OmniRoute (free models, 127.0.0.1:$OMNIROUTE_PORT only)"
  systemctl enable "$UNIT_OMNI" >/dev/null 2>&1
  systemctl restart "$UNIT_OMNI" || true
  if wait_omniroute 90; then omniroute_setup && prune_omniroute || true
  else journalctl -u "$UNIT_OMNI" -n 30 --no-pager || true; printf '%sOmniRoute did not start (log above). Commander works without it.%s\n' "$C_YEL" "$C_OFF"; fi
fi
k=""; [ "$TLS_MODE" = "internal" ] && k="-k"
for _ in $(seq 1 20); do curl -fsS $k --noproxy '*' --max-time 5 "https://$DOMAIN/api/health" >/dev/null 2>&1 && break; sleep 2; done
prune_releases

say "checking everything"
if bash "$HERE/check.sh" --stage post; then
  cat <<DONE

${C_GRN}Commander is installed inside $APP_ROOT.${C_OFF}
  Open:      https://$DOMAIN   (sign in as '$(sed -n 's/^AICOMMANDER_OWNER_USERNAME=//p' "$ENV_FILE")')
  Update:    as $ACCOUNT (no root needed): bash $SRC_DIR/deploy/account/update.sh
  Check:     bash $SRC_DIR/deploy/account/check.sh
  Logs:      journalctl -u $UNIT_SVC -f
  OmniRoute: free models only; add free API keys in its dashboard (docs/OMNIROUTE.md),
             password: grep INITIAL_PASSWORD $OMNI_ENV
  New server after an account move: as root, run this install.sh again.
DONE
else
  die "installed, but some checks fail (above). Fix them and run: bash $HERE/check.sh"
fi
