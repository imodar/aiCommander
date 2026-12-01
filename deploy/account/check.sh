#!/usr/bin/env bash
# Requirements check for Commander installed inside a cPanel account (deploy/account).
# install.sh and update.sh run it on every run; run it yourself any time, as the account
# or as root:   bash ~/aicommander/src/deploy/account/check.sh
#
#   --stage preinstall | preupdate | post (default)
#   --domain NAME      (before the first install, when deploy.conf does not exist yet)
#
# Exit 0 = no failures. Every [FAIL] line prints its fix. Changes nothing.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/account/lib.sh
. "$HERE/lib.sh"

STAGE="post"
while [ $# -gt 0 ]; do
  case "$1" in
    --stage) STAGE="${2:-}"; shift 2 ;;
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --first-run) shift ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done
case "$STAGE" in preinstall|preupdate|post) ;; *) die "--stage must be preinstall, preupdate or post" ;; esac

FAILS=0; WARNS=0
ok()   { printf '  %s[ OK ]%s %s\n' "$C_GRN" "$C_OFF" "$1"; }
warn() { WARNS=$((WARNS + 1)); printf '  %s[WARN]%s %s\n' "$C_YEL" "$C_OFF" "$1"; [ -n "${2:-}" ] && printf '         %sfix:%s %s\n' "$C_DIM" "$C_OFF" "$2"; }
fail() { FAILS=$((FAILS + 1)); printf '  %s[FAIL]%s %s\n' "$C_RED" "$C_OFF" "$1"; [ -n "${2:-}" ] && printf '         %sfix:%s %s\n' "$C_YEL" "$C_OFF" "$2"; }
section() { printf '\n%s%s%s\n' "$C_BLU" "$1" "$C_OFF"; }
installed() { [ "$STAGE" != "preinstall" ]; }
env_get() { [ -r "$2" ] || return 0; sed -n "s/^[[:space:]]*$1=//p" "$2" | tail -n1 | sed "s/^['\"]//; s/['\"]$//"; }
INSTALL="bash $SRC_DIR/deploy/account/install.sh --domain ${DOMAIN:-ai.example.com}"

section "Account"
if [ "$ACCOUNT" = "root" ] || [ "$(id -u "$ACCOUNT" 2>/dev/null || echo 0)" -eq 0 ]; then
  fail "$APP_ROOT is owned by root" "the folder must belong to the cPanel account: clone it as that user into ~/aicommander/src"
else ok "account: $ACCOUNT (home $ACCOUNT_HOME)"; fi
case "$APP_ROOT/" in "$ACCOUNT_HOME"/*) ok "everything is under the account: $APP_ROOT" ;; *) fail "$APP_ROOT is not inside $ACCOUNT's home ($ACCOUNT_HOME)" "clone to $ACCOUNT_HOME/aicommander/src" ;; esac
if is_root || [ "$(id -un)" = "$ACCOUNT" ]; then ok "running as $(id -un)"; else fail "running as $(id -un)" "run as $ACCOUNT or root"; fi
if id -nG "$ACCOUNT" | tr ' ' '\n' | grep -qxE 'wheel|sudo|root|docker'; then warn "$ACCOUNT is in a privileged group ($(id -nG "$ACCOUNT"))" "Commander runs as this account; keep it a normal cPanel user"; fi
others="$(find "$APP_ROOT" -xdev ! -user "$ACCOUNT" -print -quit 2>/dev/null)"
[ -z "$others" ] && ok "every file in $APP_ROOT belongs to $ACCOUNT (an account copy takes it all)" || fail "files not owned by $ACCOUNT, e.g. $others" "as root: chown -R $ACCOUNT: $APP_ROOT"

section "System"
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}:${VERSION_ID:-}" in
    almalinux:8*|almalinux:9*|rocky:8*|rocky:9*|cloudlinux:8*|cloudlinux:9*|rhel:8*|rhel:9*|ubuntu:2[2-9].*|debian:1[2-9]) ok "OS: ${PRETTY_NAME:-$ID}" ;;
    *) warn "OS: ${PRETTY_NAME:-unknown} is not one that was tested" ;;
  esac
fi
[ "$(cat /proc/1/comm 2>/dev/null)" = "systemd" ] && ok "systemd is the init system" || fail "systemd is not running as PID 1" "use a VPS or a dedicated server"
[ -d /usr/local/cpanel ] && ok "cPanel/WHM server" || warn "no cPanel here (/usr/local/cpanel)" "account mode is meant for cPanel; on a plain VPS use deploy/host"
mem_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
[ "$mem_mb" -ge 1500 ] && ok "memory available: ${mem_mb} MB" || fail "only ${mem_mb} MB memory available (the build needs ~1.5 GB)" "free memory or add swap"
free_mb=$(df -Pm "$APP_ROOT" | awk 'NR==2 {print $4}')
if [ "${free_mb:-0}" -ge "$MIN_FREE_MB" ]; then ok "disk: ${free_mb} MB free"
else fail "disk: ${free_mb} MB free (need ${MIN_FREE_MB} MB)" "free space in the account, or raise its disk quota in WHM"; fi
if command -v quota >/dev/null; then
  q="$(quota -u "$ACCOUNT" 2>/dev/null | awk 'NR>2 && $3>0 {print $2" of "$3" KB"}' | head -n1)"
  [ -n "$q" ] && warn "the account has a disk quota (used $q)" "releases and snapshots need ~1.5 GB; WHM > Modify an Account > Disk Space Quota"
fi
fs="$(stat -f -c %T "$APP_ROOT" 2>/dev/null || echo unknown)"
case "$fs" in tmpfs|overlayfs|overlay|nfs*|cifs|fuse*) fail "$APP_ROOT is on $fs (Commander refuses it)" "use a local disk" ;; *) ok "filesystem: $fs" ;; esac
[ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = "yes" ] && ok "clock is synchronised" || warn "clock sync not confirmed" "timedatectl set-ntp true (as root)"

section "Tools"
for t in curl git tar xz sha256sum ss openssl; do command -v "$t" >/dev/null && ok "$t" || fail "$t is missing" "as root: dnf install -y curl git tar xz coreutils iproute openssl"; done
if [ -x "$NODE" ]; then
  nv="$("$NODE" -p 'process.versions.node')"
  version_ge "$NODE_MIN" "$nv" && ok "Node.js $nv in $TOOLS/node" || fail "Node.js $nv is older than $NODE_MIN" "$INSTALL"
elif installed; then fail "Node.js is missing in $TOOLS" "$INSTALL"
else ok "Node.js: install.sh puts $NODE_VERSION in $TOOLS"; fi
if [ -x "$CLAUDE" ]; then ok "Claude Code CLI: $("$CLAUDE" --version 2>/dev/null | head -n1)"
elif installed; then fail "Claude Code CLI is missing in $TOOLS" "$INSTALL"
else ok "Claude Code CLI: install.sh puts it in $TOOLS"; fi
if [ -x "$CODEX" ]; then ok "Codex CLI: $("$CODEX" --version 2>/dev/null | head -n1)"
elif installed; then warn "Codex CLI is not in $TOOLS yet" "the next update.sh installs it"
else ok "Codex CLI: install.sh puts it in $TOOLS"; fi

# Direct mode: Claude Code's own terminal, bridged to the browser (tmux + a Python pty helper).
command -v tmux >/dev/null && ok "tmux $(tmux -V 2>/dev/null | awk '{print $2}') (Direct mode terminals)" || warn "tmux is missing: Direct mode cannot open or start Claude Code sessions" "as root: dnf install -y tmux"
if command -v python3 >/dev/null || [ -x /usr/libexec/platform-python ]; then ok "python3 for the terminal bridge"; else warn "no python3: Direct mode terminals cannot open" "as root: dnf install -y python3"; fi
# Containers (orch/tl in lane1) are reached through a root helper, since sudo cannot run under NoNewPrivileges.
DH_CONF="/etc/aicommander/docker-$ACCOUNT.conf"
if [ -f "$DH_CONF" ]; then
  if [ -S "/run/aicommander-docker-$ACCOUNT.sock" ]; then ok "docker helper for Direct mode: $(grep -c '^container' "$DH_CONF") container(s) allowed"
  else warn "docker helper is configured but its socket is not running" "as root: bash $SRC_DIR/deploy/account/docker-access.sh --refresh"; fi
  if ! cmp -s <(tail -n +2 /usr/local/libexec/aicommander-docker-helper 2>/dev/null) <(tail -n +2 "$SRC_DIR/deploy/account/docker-helper.py"); then
    warn "the installed docker helper is older than this version" "as root: bash $SRC_DIR/deploy/account/docker-access.sh --refresh"
  fi
fi

section "Network (outbound HTTPS)"
probe() {
  local code; code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 12 "$1" 2>/dev/null || true)
  if [ -n "$code" ] && [ "$code" != "000" ]; then ok "$2 ($code)"; else fail "$2: cannot reach $1" "allow outbound HTTPS (443) in CSF/firewalld (WHM) and the provider"; fi
}
probe https://github.com "GitHub"
probe https://api.github.com "GitHub API"
probe https://api.anthropic.com "Anthropic API"
probe https://claude.ai "Claude sign-in"
code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 12 https://auth.openai.com 2>/dev/null || true)
if [ -n "$code" ] && [ "$code" != "000" ]; then ok "Codex sign-in (OpenAI) ($code)"; else warn "Codex sign-in (OpenAI): cannot reach https://auth.openai.com" "only needed for Codex accounts: allow outbound HTTPS to auth.openai.com and chatgpt.com"; fi
probe https://registry.npmjs.org "npm registry"
[ -x "$NODE" ] || probe https://nodejs.org/dist/ "nodejs.org"
if [ -d "$SRC_DIR/.git" ]; then
  if as_acc timeout 25 git -C "$SRC_DIR" ls-remote --exit-code origin "refs/heads/$BRANCH" >/dev/null 2>&1; then ok "git can read $BRANCH from GitHub"
  else fail "git cannot read $BRANCH from $(as_acc git -C "$SRC_DIR" remote get-url origin 2>/dev/null)" "the deploy key ($ACCOUNT_HOME/.ssh/aicommander_deploy.pub) must be added on GitHub > repo Settings > Deploy keys"; fi
fi

section "Commander port"
l="$(ss -Hltnp "sport = :$PORT" 2>/dev/null)"; [ -n "$l" ] || l="$(ss -Hltn "sport = :$PORT" 2>/dev/null)"
if ! installed; then
  if [ -z "$l" ]; then ok "port $PORT is free"
  elif systemctl is-active --quiet "$UNIT_SVC" 2>/dev/null; then ok "port $PORT is Commander's own (re-install)"
  else fail "port $PORT is in use: $l" "stop that program, or set PORT=\"8788\" in $DEPLOY_CONF and run install.sh again"; fi
elif [ -z "$l" ]; then
  [ "$STAGE" = "post" ] && fail "nothing listens on 127.0.0.1:$PORT" "journalctl -u $UNIT_SVC -n 50 --no-pager" || warn "Commander is not listening (stopped?)"
elif echo "$l" | grep -qE '(0\.0\.0\.0|\[::\]|\*):'"$PORT"; then fail "port $PORT listens on all addresses" "AICOMMANDER_HOST must stay 127.0.0.1"
else ok "Commander listens on 127.0.0.1:$PORT only"; fi
if [ -x /usr/sbin/csf ] && grep -qE "^TCP_IN *= *\"([^\"]*,)?$PORT(,|\")" /etc/csf/csf.conf 2>/dev/null; then fail "CSF opens $PORT to the outside" "remove $PORT from TCP_IN in WHM > ConfigServer Security & Firewall"; fi

section "Settings and permissions"
if ! installed; then ok "skipped before install"; else
  perm() { [ -e "$1" ] || { fail "$1 is missing" "$INSTALL"; return; }; local m; m="$(stat -c %a "$1")"; [ "$m" = "$2" ] && ok "$1 ($m)" || fail "$1 is $m, want $2" "chmod $2 $1"; }
  for d in "$APP_ROOT" "$STATE_DIR" "$DATA_DIR" "$SECRETS_DIR" "$SVC_HOME" "$ETC_DIR"; do perm "$d" 700; done
  perm "$ENV_FILE" 600
  [ -e "$SECRETS_DIR/master.key" ] && perm "$SECRETS_DIR/master.key" 600
  served="$(grep -lsE "^documentroot: $APP_ROOT(/|\$)" /var/cpanel/userdata/"$ACCOUNT"/* 2>/dev/null | head -n1)"
  case "$APP_ROOT/" in */public_html/*|*/www/*) served="$APP_ROOT" ;; esac
  [ -z "$served" ] && ok "$APP_ROOT is not served by any website" || fail "a website's document root covers $APP_ROOT ($served)" "keep ~/aicommander outside public_html and outside every domain's document root"
  if [ -d "$SRC_DIR/.git" ]; then
    b="$(as_acc git -C "$SRC_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)"
    [ "$b" = "$BRANCH" ] && ok "checkout is on $BRANCH" || fail "checkout is on '$b', not $BRANCH" "git -C $SRC_DIR checkout $BRANCH"
    [ -z "$(as_acc git -C "$SRC_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ] && ok "checkout has no local edits" || fail "checkout has local edits (an update would refuse)" "git -C $SRC_DIR status"
  else fail "$SRC_DIR is not a git checkout" "git clone the repository there (docs/DEPLOY-SERVER.md)"; fi
  [ -L "$CURRENT" ] && [ -f "$CURRENT/apps/web/dist/index.html" ] && [ -d "$CURRENT/node_modules" ] && ok "current release: $(basename "$(readlink "$CURRENT")")" || fail "no built release at $CURRENT" "bash $SRC_DIR/deploy/account/update.sh --force"
  h="$(env_get AICOMMANDER_OWNER_PASSWORD_HASH "$ENV_FILE")"
  case "$h" in scrypt\$*) ok "owner login: $(env_get AICOMMANDER_OWNER_USERNAME "$ENV_FILE")" ;; *) fail "owner password hash is not set" "as root: $INSTALL --reset-password" ;; esac
  case ",$(env_get AICOMMANDER_ALLOWED_ORIGINS "$ENV_FILE")," in *",https://$DOMAIN,"*) ok "allowed origin https://$DOMAIN" ;; *) fail "AICOMMANDER_ALLOWED_ORIGINS is not https://$DOMAIN" "set it in $ENV_FILE" ;; esac
  [ "$(env_get AICOMMANDER_TRUST_PROXY "$ENV_FILE")" = "1" ] && ok "trusts one proxy hop (Apache)" || fail "AICOMMANDER_TRUST_PROXY must be 1" "set it in $ENV_FILE"
  [ "$(env_get AICOMMANDER_INSECURE_DEV_COOKIES "$ENV_FILE")" = "1" ] && fail "AICOMMANDER_INSECURE_DEV_COOKIES=1 on a server" "remove it from $ENV_FILE"
  hst="$(env_get AICOMMANDER_HOST "$ENV_FILE")"; case "${hst:-127.0.0.1}" in 127.0.0.1|::1|localhost) ok "binds to loopback only" ;; *) fail "AICOMMANDER_HOST=$hst" "remove it from $ENV_FILE" ;; esac
fi

section "Service and HTTPS"
if ! installed; then ok "skipped before install"; else
  if systemctl cat "$UNIT_SVC" >/dev/null 2>&1; then
    [ "$(systemctl is-enabled "$UNIT_SVC" 2>/dev/null)" = "enabled" ] && ok "$UNIT_SVC starts at boot" || fail "$UNIT_SVC is not enabled" "as root: systemctl enable $UNIT_SVC"
    if systemctl is-active --quiet "$UNIT_SVC"; then ok "$UNIT_SVC is running"
    elif [ "$STAGE" = "post" ]; then fail "$UNIT_SVC is not running" "journalctl -u $UNIT_SVC -n 50 --no-pager"
    else warn "$UNIT_SVC is not running (the update starts it)"; fi
  else fail "$UNIT_SVC is not installed (new server?)" "as root: $INSTALL"; fi
  if is_root; then [ -f "$SUDOERS" ] && ok "sudoers rule for update.sh" || fail "$SUDOERS is missing" "as root: $INSTALL"
  else sudo -n -l "$SYSTEMCTL" restart "$UNIT_SVC" >/dev/null 2>&1 && ok "$ACCOUNT may restart its Commander (update.sh)" || fail "$ACCOUNT may not restart $UNIT_SVC" "as root: $INSTALL"; fi
  if is_root && [ -d /usr/local/cpanel ]; then
    owner="$(cpanel_owner)"
    if [ -z "$owner" ]; then fail "$DOMAIN is not a domain in cPanel" "cPanel > Domains > Create A New Domain > $DOMAIN, then SSL/TLS Status > Run AutoSSL"
    elif [ -f "$(cpanel_include_dir ssl "$owner")/aicommander.conf" ]; then ok "Apache include for $DOMAIN (cPanel user $owner)"
    else fail "Apache include for $DOMAIN is missing" "as root: $INSTALL"; fi
    mods="$(apachectl -M 2>/dev/null || httpd -M 2>/dev/null || true)"
    for m in proxy_http_module headers_module rewrite_module; do
      echo "$mods" | grep -q "$m" && ok "Apache module $m" || fail "Apache module $m is not loaded" "WHM > EasyApache 4 > Customize > Apache Modules: enable mod_${m%_module}, then Provision"
    done
    if command -v getenforce >/dev/null && [ "$(getenforce 2>/dev/null)" = "Enforcing" ]; then
      [ "$(getsebool httpd_can_network_connect 2>/dev/null | awk '{print $3}')" = "on" ] && ok "SELinux lets Apache reach Commander" || fail "SELinux blocks Apache from 127.0.0.1:$PORT" "setsebool -P httpd_can_network_connect 1"
    fi
  fi
  if health_local; then ok "health: http://127.0.0.1:$PORT/api/health"
  elif [ "$STAGE" = "post" ]; then fail "Commander does not answer on 127.0.0.1:$PORT" "journalctl -u $UNIT_SVC -n 80 --no-pager"
  else warn "Commander does not answer yet"; fi
  if [ "$STAGE" = "post" ] && [ -n "$DOMAIN" ]; then
    k=""; [ "$TLS_MODE" = "internal" ] && k="-k"
    code="$(curl -sS $k --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 20 "https://$DOMAIN/api/health" 2>/dev/null || true)"
    [ "$code" = "200" ] && ok "https://$DOMAIN answers with a valid certificate" || fail "https://$DOMAIN does not answer (${code:-no answer})" "check the A record and that cPanel > SSL/TLS Status shows a valid AutoSSL certificate for $DOMAIN; Apache log: /etc/apache2/logs/error_log"
  fi
fi

section "OmniRoute (free models, optional)"
if [ ! -x "$OMNI_BIN" ]; then
  if [ "${free_mb:-0}" -ge $((MIN_FREE_MB + 4000)) ]; then ok "not installed yet: the next install.sh or update.sh adds OmniRoute $OMNIROUTE_VERSION (~3 GB)"
  else warn "not installed, and it needs ~4 GB more disk than is free (${free_mb} MB)" "free space or raise the account's quota; Commander works without OmniRoute"; fi
else
  ov="$(readlink "$OMNI_LINK" 2>/dev/null | sed 's/.*omniroute-//')"
  [ "$ov" = "$OMNIROUTE_VERSION" ] && ok "OmniRoute $ov in $OMNI_LINK" || warn "OmniRoute ${ov:-?} is installed, this version wants $OMNIROUTE_VERSION" "bash $SRC_DIR/deploy/account/update.sh --force"
  if ! systemctl cat "$UNIT_OMNI" >/dev/null 2>&1; then warn "$UNIT_OMNI is not set up yet" "once, as root: $INSTALL"
  elif systemctl is-active --quiet "$UNIT_OMNI"; then ok "$UNIT_OMNI is running"
  else warn "$UNIT_OMNI is not running" "as root: journalctl -u $UNIT_OMNI -n 50 --no-pager"; fi
  ol="$(ss -Hltn 2>/dev/null | awk '{print $4}' | grep -E ":(${OMNIROUTE_PORT}|20131|20132)\$" || true)"
  if [ -z "$ol" ]; then [ "$STAGE" = "post" ] && systemctl cat "$UNIT_OMNI" >/dev/null 2>&1 && warn "OmniRoute does not listen on 127.0.0.1:$OMNIROUTE_PORT"
  elif echo "$ol" | grep -qvE '^(127\.0\.0\.1|\[::1\]):'; then fail "OmniRoute listens beyond loopback: $(echo "$ol" | tr '\n' ' ')" "HOST/API_HOST must stay 127.0.0.1 in $OMNI_ENV (update.sh writes them)"
  else ok "OmniRoute listens on 127.0.0.1 only"; fi
  if [ -x /usr/sbin/csf ] && grep -qE "^TCP_IN *= *\"([^\"]*,)?$OMNIROUTE_PORT(,|\")" /etc/csf/csf.conf 2>/dev/null; then fail "CSF opens $OMNIROUTE_PORT to the outside" "remove $OMNIROUTE_PORT from TCP_IN in WHM > ConfigServer Security & Firewall"; fi
  [ "$(env_get REQUIRE_API_KEY "$OMNI_ENV")" = "true" ] && ok "OmniRoute requires an API key" || fail "REQUIRE_API_KEY is not true in $OMNI_ENV" "bash $SRC_DIR/deploy/account/update.sh --force"
  if [ -s "$OMNI_KEY" ]; then
    code="$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 10 -H "authorization: Bearer $(cat "$OMNI_KEY" 2>/dev/null)" "http://127.0.0.1:$OMNIROUTE_PORT/v1/models" 2>/dev/null || true)"
    [ "$code" = "200" ] && ok "Commander's OmniRoute key works" || warn "Commander's OmniRoute key answered ${code:-nothing}" "bash $SRC_DIR/deploy/account/update.sh --force (it renews the key)"
  else warn "Commander has no OmniRoute key yet" "the next install.sh or update.sh creates it"; fi
fi

section "Sign-ins"
if ! installed || [ ! -x "$CLAUDE" ]; then ok "skipped"; else
  if as_acc env HOME="$SVC_HOME" "$CLAUDE" auth status --json 2>/dev/null | grep -q '"loggedIn":[[:space:]]*true'; then ok "a default Claude sign-in exists"
  else warn "no default Claude sign-in yet" "in Commander: Accounts & Keys > add a Claude account > Sign in, then Agent Studio: assign it to the advisor and the orchestrator"; fi
fi

printf '\n'
if [ "$FAILS" -gt 0 ]; then
  printf '%s%d check(s) FAILED%s, %d warning(s). Fix the [FAIL] lines above (each shows the fix), then run again.\n' "$C_RED" "$FAILS" "$C_OFF" "$WARNS"
  exit 1
fi
printf '%sAll required checks passed%s (%d warning(s)).\n' "$C_GRN" "$C_OFF" "$WARNS"
