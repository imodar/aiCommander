#!/usr/bin/env bash
# Requirements check for a Commander host. install.sh and update.sh run it on every run;
# run it by hand any time:  sudo bash /opt/aicommander/src/deploy/host/check.sh
#
#   --stage preinstall   before the first install: the host itself (OS, systemd, disk, network, ports)
#   --stage preupdate    before an update: everything, but a stopped service is only a warning
#   --stage post         after install/update (default): everything, the service must be healthy
#   --first-run          sign-ins still to do are listed as next steps instead of failures
#
# Exit 0 = no failures. Every failure prints the fix. Nothing here changes the host.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/host/lib.sh
. "$HERE/lib.sh"

STAGE="post"
FIRST_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --stage) STAGE="${2:-}"; shift 2 ;;
    --first-run) FIRST_RUN=1; shift ;;
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done
case "$STAGE" in preinstall|preupdate|post) ;; *) die "--stage must be preinstall, preupdate or post" ;; esac

FAILS=0; WARNS=0; TODOS=()
ok()   { printf '  %s[ OK ]%s %s\n' "$C_GRN" "$C_OFF" "$1"; }
warn() { WARNS=$((WARNS + 1)); printf '  %s[WARN]%s %s\n' "$C_YEL" "$C_OFF" "$1"; [ -n "${2:-}" ] && printf '         %sfix:%s %s\n' "$C_DIM" "$C_OFF" "$2"; }
fail() { FAILS=$((FAILS + 1)); printf '  %s[FAIL]%s %s\n' "$C_RED" "$C_OFF" "$1"; [ -n "${2:-}" ] && printf '         %sfix:%s %s\n' "$C_YEL" "$C_OFF" "$2"; }
# A missing sign-in never blocks an update (the update may be the fix); after it, it fails.
todo() { if [ "$FIRST_RUN" = 1 ] || [ "$STAGE" = "preupdate" ]; then TODOS+=("$1: $2"); printf '  %s[TODO]%s %s\n' "$C_YEL" "$C_OFF" "$1"; else fail "$1" "$2"; fi; }
section() { printf '\n%s%s%s\n' "$C_BLU" "$1" "$C_OFF"; }
installed() { [ "$STAGE" != "preinstall" ]; }
env_get() { # value of KEY in a KEY=value file, quotes stripped
  [ -r "$2" ] || return 0
  sed -n "s/^[[:space:]]*$1=//p" "$2" | tail -n1 | sed "s/^['\"]//; s/['\"]$//"
}

section "System"
if [ "$(id -u)" -eq 0 ]; then ok "running as root"; else fail "not running as root" "sudo bash $0 --stage $STAGE"; fi
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID:-}:${VERSION_ID:-}" in
    ubuntu:22.04|ubuntu:24.04|ubuntu:2[4-9].*|debian:12|debian:13) ok "OS: ${PRETTY_NAME:-$ID}" ;;
    almalinux:8*|almalinux:9*|rocky:8*|rocky:9*|cloudlinux:8*|cloudlinux:9*|rhel:8*|rhel:9*) ok "OS: ${PRETTY_NAME:-$ID}" ;;
    ubuntu:*|debian:*) warn "OS: ${PRETTY_NAME:-$ID} is older than tested (Ubuntu 22.04/24.04, Debian 12)" "use Ubuntu 24.04 LTS if anything below fails" ;;
    *) fail "OS: ${PRETTY_NAME:-unknown} is not supported" "use Ubuntu 24.04 LTS, Debian 12 or AlmaLinux 8/9" ;;
  esac
else
  fail "no /etc/os-release: cannot tell the OS" "use Ubuntu 24.04 LTS"
fi
case "$(uname -m)" in x86_64|aarch64) ok "CPU: $(uname -m)" ;; *) fail "CPU $(uname -m) is not x86_64 or aarch64" "use a 64-bit server" ;; esac
if [ "$(cat /proc/1/comm 2>/dev/null)" = "systemd" ] && command -v systemctl >/dev/null; then
  ok "systemd is the init system"
else
  fail "systemd is not running as PID 1 (container or shared hosting?)" "use a real VPS or VM; Commander runs as systemd services"
fi
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
swap_mb=$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
swapfix="fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab"
if [ $((mem_mb + swap_mb)) -lt 1900 ]; then fail "memory: ${mem_mb} MB RAM + ${swap_mb} MB swap is too little to build" "add swap: $swapfix"
elif [ "$mem_mb" -lt 3900 ] && [ "$swap_mb" -eq 0 ]; then warn "memory: ${mem_mb} MB RAM and no swap: a build next to the running service may run out of memory" "add swap: $swapfix"
else ok "memory: ${mem_mb} MB RAM, ${swap_mb} MB swap"; fi
for d in "$APP_ROOT" "$STATE_DIR"; do
  p="$d"; while [ ! -e "$p" ]; do p="$(dirname "$p")"; done
  free_mb=$(df -Pm "$p" | awk 'NR==2 {print $4}')
  if [ "${free_mb:-0}" -ge "$MIN_FREE_MB" ]; then ok "disk: ${free_mb} MB free for $d"
  elif [ "${free_mb:-0}" -ge 700 ]; then warn "disk: only ${free_mb} MB free for $d" "free space: journalctl --vacuum-size=200M; $( [ "$PKG" = dnf ] && echo "dnf clean all" || echo "apt-get clean"); remove old releases in $RELEASES_DIR"
  else fail "disk: ${free_mb} MB free for $d (need ${MIN_FREE_MB} MB)" "free space or grow the disk: journalctl --vacuum-size=200M; $( [ "$PKG" = dnf ] && echo "dnf clean all" || echo "apt-get clean")"; fi
done
if command -v timedatectl >/dev/null && [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = "yes" ]; then ok "clock is synchronised"
else warn "clock sync not confirmed (sign-ins and HTTPS need a correct clock)" "timedatectl set-ntp true"; fi

section "Tools"
for t in curl git ss runuser flock tar; do
  if command -v "$t" >/dev/null; then ok "$t"; else
    if installed; then fail "$t is missing" "$( [ "$PKG" = dnf ] && echo "dnf install -y curl git iproute util-linux tar" || echo "apt-get install -y curl git iproute2 util-linux tar")"; else warn "$t is missing (install.sh installs it)"; fi
  fi
done
if command -v node >/dev/null; then
  nv="$(node -p 'process.versions.node' 2>/dev/null || echo 0)"
  if version_ge "$NODE_MIN" "$nv"; then ok "Node.js $nv (need $NODE_MIN+)"
  else
    if installed; then fail "Node.js $nv is older than $NODE_MIN" "sudo bash $HERE/install.sh (installs Node 22 from NodeSource)"; else warn "Node.js $nv is older than $NODE_MIN (install.sh installs Node 22)"; fi
  fi
  command -v npm >/dev/null && ok "npm $(npm -v 2>/dev/null)" || fail "npm is missing" "install npm for Node 22 ($( [ "$PKG" = dnf ] && echo "dnf install -y npm" || echo "apt-get install -y nodejs"))"
else
  if installed; then fail "Node.js is missing" "sudo bash $HERE/install.sh"; else warn "Node.js is missing (install.sh installs Node 22)"; fi
fi
CLAUDE="$(claude_bin)"
if [ -n "$CLAUDE" ]; then ok "Claude Code CLI: $($CLAUDE --version 2>/dev/null | head -n1) at $CLAUDE"
elif installed; then fail "Claude Code CLI is not installed" "npm install -g @anthropic-ai/claude-code@$CLAUDE_CODE_VERSION"
else warn "Claude Code CLI is missing (install.sh installs it)"; fi
if [ "$ADVISOR" = "codex" ]; then
  if [ -n "$(codex_bin)" ]; then ok "Codex CLI: $(codex --version 2>/dev/null | head -n1)"
  elif installed; then fail "ADVISOR=codex but the Codex CLI is not installed" "npm install -g @openai/codex@$CODEX_VERSION"
  else warn "Codex CLI is missing (install.sh installs it)"; fi
fi

section "Network (outbound HTTPS)"
probe() { # any HTTP answer means the host is reachable
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 12 "$1" 2>/dev/null || true)
  if [ -n "$code" ] && [ "$code" != "000" ]; then ok "$2 ($1 -> $code)"; else fail "$2: cannot reach $1" "allow outbound HTTPS (443) to it in the server's and the provider's firewall; check DNS in /etc/resolv.conf"; fi
}
probe https://github.com "GitHub"
probe https://api.github.com "GitHub API"
probe https://api.anthropic.com "Anthropic API"
probe https://claude.ai "Claude sign-in"
probe https://registry.npmjs.org "npm registry"
if ! command -v node >/dev/null || ! version_ge "$NODE_MIN" "$(node -p 'process.versions.node' 2>/dev/null || echo 0)"; then [ "$PKG" = "apt" ] && probe https://deb.nodesource.com "NodeSource (Node 22)"; fi
if [ -d "$SRC_DIR/.git" ]; then
  if timeout 25 git -C "$SRC_DIR" ls-remote --exit-code origin "refs/heads/$BRANCH" >/dev/null 2>&1; then ok "git can read $BRANCH from $(git -C "$SRC_DIR" remote get-url origin)"
  else fail "git cannot read $BRANCH from origin ($(git -C "$SRC_DIR" remote get-url origin 2>/dev/null))" "the deploy key must be added on GitHub (repo Settings > Deploy keys); test: git -C $SRC_DIR ls-remote origin"; fi
fi

section "Ports"
listener() { ss -Hltnp "sport = :$1" 2>/dev/null; }
l="$(listener "$PORT")"
if ! installed; then
  if [ -z "$l" ]; then ok "port $PORT is free"
  elif systemctl is-active --quiet "$UNIT_SVC" 2>/dev/null && echo "$l" | grep -q '"node"'; then ok "port $PORT is Commander's own (re-install)"
  else fail "port $PORT is in use: $l" "stop that program, or set PORT= in $DEPLOY_CONF"; fi
else
  if [ -z "$l" ]; then
    if [ "$STAGE" = "post" ]; then fail "nothing listens on 127.0.0.1:$PORT" "journalctl -u $UNIT_SVC -n 50"; else warn "nothing listens on $PORT (Commander stopped?)"; fi
  elif echo "$l" | grep -qE '(0\.0\.0\.0|\[::\]|\*):'"$PORT"; then fail "port $PORT listens on all addresses" "AICOMMANDER_HOST must be 127.0.0.1 in $ENV_FILE"
  elif echo "$l" | grep -q '"node"'; then ok "Commander listens on 127.0.0.1:$PORT only"
  else fail "port $PORT is held by another program: $l" "stop it, or change PORT= in $DEPLOY_CONF and re-run install.sh"; fi
fi
if [ "$PROXY" = "cpanel" ]; then
  for p in 80 443; do
    l="$(listener "$p")"
    if echo "$l" | grep -qE '"(httpd|apache2|litespeed|lshttpd|nginx)"'; then ok "port $p: the cPanel web server"
    elif [ -z "$l" ]; then fail "nothing listens on port $p" "WHM > Restart Services > HTTP Server (Apache)"
    else warn "port $p is held by $(echo "$l" | grep -o '"[^"]*"' | head -n1)"; fi
  done
fi
if [ "$PROXY" = "caddy" ]; then
  for p in 80 443; do
    l="$(listener "$p")"
    if [ -z "$l" ]; then
      if [ "$STAGE" = "post" ]; then fail "nothing listens on port $p" "systemctl restart caddy; journalctl -u caddy -n 50"; else ok "port $p is free"; fi
    elif echo "$l" | grep -q '"caddy"'; then ok "port $p: Caddy"
    else fail "port $p is used by another web server: $(echo "$l" | grep -o '"[^"]*"' | head -n1)" "stop it (systemctl disable --now nginx apache2), or install with --proxy none and add deploy/host/nginx.conf.example to it"; fi
  done
fi

section "Domain and firewall"
if [ -z "$DOMAIN" ]; then
  if installed; then fail "no DOMAIN in $DEPLOY_CONF" "re-run install.sh --domain ai.example.com"; else warn "no domain given yet (install.sh --domain ...)"; fi
else
  ips="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')"
  mine="$(ip -o addr show scope global 2>/dev/null | awk '{sub(/\/.*/, "", $4); print $4}' | tr '\n' ' ')"
  if [ -z "$ips" ]; then
    if [ "$STAGE" = "post" ]; then fail "$DOMAIN does not resolve" "add a DNS A record: $DOMAIN -> this server's public IP"; else warn "$DOMAIN does not resolve yet" "add a DNS A record: $DOMAIN -> this server's public IP"; fi
  else
    hit=0; for ip in $ips; do case " $mine " in *" $ip "*) hit=1 ;; esac; done
    if [ "$hit" = 1 ]; then ok "$DOMAIN -> $ips(this server)"
    else warn "$DOMAIN -> $ips, but this server's addresses are: ${mine:-none}" "fine behind provider NAT; otherwise fix the A record"; fi
  fi
fi
if [ -x /usr/sbin/csf ] && csf -l >/dev/null 2>&1; then
  ok "CSF firewall is active"
  grep -qE "^TCP_IN *= *\"([^\"]*,)?$PORT(,|\")" /etc/csf/csf.conf 2>/dev/null && fail "CSF opens port $PORT to the outside" "remove $PORT from TCP_IN in /etc/csf/csf.conf, then csf -r"
elif systemctl is-active --quiet firewalld 2>/dev/null; then
  ok "firewalld is active"
  firewall-cmd --list-ports 2>/dev/null | grep -qw "$PORT/tcp" && fail "firewalld opens port $PORT" "firewall-cmd --permanent --remove-port=$PORT/tcp && firewall-cmd --reload"
elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
  ok "ufw firewall is active"
  rules="$(ufw status 2>/dev/null)"
  echo "$rules" | grep -qE "^$PORT(/tcp)?[[:space:]].*ALLOW" && fail "ufw allows port $PORT from outside" "ufw delete allow $PORT/tcp (only 80 and 443 should be open, plus SSH)"
  if [ "$PROXY" = "caddy" ]; then
    for p in 80 443; do echo "$rules" | grep -qE "^($p(/tcp)?|.*(Caddy|WWW Full|Nginx Full|Apache Full))[[:space:]].*ALLOW" || fail "ufw does not allow port $p" "ufw allow $p/tcp"; done
  fi
else
  if [ -d /usr/local/cpanel ]; then warn "no active host firewall" "WHM > ConfigServer Security & Firewall (or firewalld): allow only SSH, 80, 443 and the cPanel ports you use"
  else warn "no active host firewall (ufw/firewalld)" "sudo bash $HERE/install.sh --domain ${DOMAIN:-ai.example.com} --setup-firewall (opens SSH, 80, 443 only), and open the same in the provider's panel"; fi
fi

section "Users and permissions"
if ! installed; then
  ok "skipped before install"
else
  for u in "$SVC_USER" "$ADV_USER"; do
    if ! id "$u" >/dev/null 2>&1; then fail "user $u does not exist" "sudo bash $HERE/install.sh"; continue; fi
    [ "$(id -u "$u")" -ne 0 ] || fail "user $u has uid 0" "recreate it as a normal system user"
    if id -nG "$u" | tr ' ' '\n' | grep -qxE 'sudo|wheel|admin|adm|root|docker|lxd'; then fail "user $u is in a privileged group ($(id -nG "$u"))" "gpasswd -d $u <group>"; else ok "user $u has no sudo/docker groups"; fi
    sh="$(getent passwd "$u" | cut -d: -f7)"
    case "$sh" in */nologin|*/false) ok "user $u cannot log in ($sh)" ;; *) warn "user $u has login shell $sh" "usermod -s $NOLOGIN $u" ;; esac
  done
  if id "$SVC_USER" >/dev/null 2>&1 && id "$ADV_USER" >/dev/null 2>&1; then
    [ "$SVC_USER" != "$ADV_USER" ] && ok "advisor runs as its own user ($ADV_USER), apart from Commander ($SVC_USER)" || fail "advisor and Commander share one user" "set ADV_USER to a dedicated user"
    id -nG "$SVC_USER" | tr ' ' '\n' | grep -qx "$SOCK_GROUP" && ok "$SVC_USER is in $SOCK_GROUP (advisor socket)" || fail "$SVC_USER is not in group $SOCK_GROUP" "usermod -aG $SOCK_GROUP $SVC_USER"
  fi
  perm() { # path owner mode
    if [ ! -e "$1" ]; then fail "$1 is missing" "sudo bash $HERE/install.sh"; return; fi
    local o m; o="$(stat -c %U "$1")"; m="$(stat -c %a "$1")"
    if [ "$o" = "$2" ] && [ "$m" = "$3" ]; then ok "$1 ($o, $m)"; else fail "$1 is $o $m, want $2 $3" "chown $2 $1 && chmod $3 $1"; fi
  }
  perm "$STATE_DIR" "$SVC_USER" 700
  perm "$DATA_DIR" "$SVC_USER" 700
  perm "$SECRETS_DIR" "$SVC_USER" 700
  perm "$ADV_HOME" "$ADV_USER" 700
  [ -e "$SECRETS_DIR/master.key" ] && perm "$SECRETS_DIR/master.key" "$SVC_USER" 600
  case "$(realpath -m "$SECRETS_DIR")/" in "$(realpath -m "$DATA_DIR")"/*) fail "secrets dir is inside the data dir" "keep $SECRETS_DIR outside $DATA_DIR" ;; esac
  if [ -e "$ENV_FILE" ]; then
    o="$(stat -c '%U:%G' "$ENV_FILE")"; m="$(stat -c %a "$ENV_FILE")"
    if [ "$o" = "root:$SVC_USER" ] && [ "$m" = "640" ]; then ok "$ENV_FILE (root:$SVC_USER, 640)"; else fail "$ENV_FILE is $o $m, want root:$SVC_USER 640" "chown root:$SVC_USER $ENV_FILE && chmod 640 $ENV_FILE"; fi
  else fail "$ENV_FILE is missing" "sudo bash $HERE/install.sh"; fi
  fs="$(stat -f -c %T "$DATA_DIR" 2>/dev/null || echo unknown)"
  case "$fs" in tmpfs|overlayfs|overlay|ramfs|nfs*|cifs|smb*|fuse*) fail "data dir is on $fs (Commander refuses it)" "put $STATE_DIR on a local disk (ext4/xfs/btrfs)" ;; *) ok "data dir filesystem: $fs" ;; esac
  if id "$SVC_USER" >/dev/null 2>&1 && id "$ADV_USER" >/dev/null 2>&1; then
    runuser -u "$ADV_USER" -- test -r "$DATA_DIR/." 2>/dev/null && fail "the advisor user can read Commander's data" "chmod 700 $STATE_DIR $DATA_DIR" || ok "the advisor user cannot read Commander's data or secrets"
    runuser -u "$SVC_USER" -- test -r "$ADV_HOME/." 2>/dev/null && fail "Commander's user can read the advisor's home (its sign-in)" "chmod 700 $ADV_HOME" || ok "Commander's user cannot read the advisor's sign-in"
  fi
  for d in "$DATA_DIR" "$SECRETS_DIR"; do
    [ -d "$d" ] && runuser -u "$SVC_USER" -- test -w "$d" 2>/dev/null && ok "$SVC_USER can write $d" || fail "$SVC_USER cannot write $d" "chown -R $SVC_USER: $d"
  done
fi

section "Configuration"
if ! installed; then
  ok "skipped before install"
else
  if [ -d "$SRC_DIR/.git" ]; then
    [ "$(stat -c %U "$SRC_DIR")" = "root" ] && ok "checkout is owned by root" || fail "$SRC_DIR is owned by $(stat -c %U "$SRC_DIR"): that user could change what root runs" "chown -R root:root $SRC_DIR"
    b="$(git -C "$SRC_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)"
    [ "$b" = "$BRANCH" ] && ok "checkout $SRC_DIR is on $BRANCH" || fail "checkout $SRC_DIR is on '$b', not $BRANCH" "git -C $SRC_DIR checkout $BRANCH"
    if [ -z "$(git -C "$SRC_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ]; then ok "checkout has no local edits"
    else fail "checkout has local edits (an update would overwrite them)" "git -C $SRC_DIR status; keep what you need, then: git -C $SRC_DIR checkout -- ."; fi
  else fail "$SRC_DIR is not a git checkout" "git clone the repository to $SRC_DIR (see docs/DEPLOY-SERVER.md)"; fi
  if [ -L "$CURRENT" ] && [ -f "$CURRENT/apps/server/src/main.ts" ] && [ -d "$CURRENT/node_modules" ] && [ -f "$CURRENT/apps/web/dist/index.html" ]; then
    ok "current release: $(readlink "$CURRENT" | xargs basename)"
  else fail "no built release at $CURRENT" "sudo bash $HERE/update.sh --force"; fi
  if [ -r "$ENV_FILE" ]; then
    h="$(env_get AICOMMANDER_OWNER_PASSWORD_HASH "$ENV_FILE")"
    case "$h" in scrypt\$replace-me|"") fail "owner password hash is not set" "sudo bash $HERE/install.sh --reset-password" ;; scrypt\$*) ok "owner login: $(env_get AICOMMANDER_OWNER_USERNAME "$ENV_FILE") (password hash set)" ;; *) fail "owner password hash is malformed" "sudo bash $HERE/install.sh --reset-password" ;; esac
    [ "$(env_get AICOMMANDER_INSECURE_DEV_COOKIES "$ENV_FILE")" = "1" ] && fail "AICOMMANDER_INSECURE_DEV_COOKIES=1 on a server" "remove that line from $ENV_FILE"
    origins="$(env_get AICOMMANDER_ALLOWED_ORIGINS "$ENV_FILE")"
    if [ -n "$DOMAIN" ]; then
      case ",$origins," in *",https://$DOMAIN,"*) ok "allowed origin https://$DOMAIN" ;; *) fail "AICOMMANDER_ALLOWED_ORIGINS is '$origins', not https://$DOMAIN" "set AICOMMANDER_ALLOWED_ORIGINS=https://$DOMAIN in $ENV_FILE" ;; esac
    fi
    tp="$(env_get AICOMMANDER_TRUST_PROXY "$ENV_FILE")"
    if [ "$PROXY" != "none" ] || [ -n "$tp" ]; then [ "$tp" = "1" ] && ok "trusts one proxy hop" || fail "AICOMMANDER_TRUST_PROXY is '${tp:-unset}', want 1 behind the HTTPS proxy" "set AICOMMANDER_TRUST_PROXY=1 in $ENV_FILE"; fi
    hst="$(env_get AICOMMANDER_HOST "$ENV_FILE")"
    case "${hst:-127.0.0.1}" in 127.0.0.1|::1|localhost) ok "binds to loopback only" ;; *) fail "AICOMMANDER_HOST=$hst exposes Commander without HTTPS" "remove AICOMMANDER_HOST from $ENV_FILE" ;; esac
    grep -Eiq '^[[:space:]]*[A-Z_]*(TOKEN|API_KEY|SECRET)[A-Z_]*=.+' "$ENV_FILE" && warn "$ENV_FILE seems to hold a token or key" "add tokens on the Accounts & Keys page instead (stored encrypted)"
  fi
  [ -r "$PATHS_ENV" ] && ok "$PATHS_ENV present" || fail "$PATHS_ENV is missing" "sudo bash $HERE/install.sh"
fi

section "Services"
if ! installed; then
  ok "skipped before install"
else
  for u in "$UNIT_ADV" "$UNIT_SVC"; do
    if ! systemctl cat "$u" >/dev/null 2>&1; then fail "$u is not installed" "sudo bash $HERE/install.sh"; continue; fi
    [ "$(systemctl is-enabled "$u" 2>/dev/null)" = "enabled" ] && ok "$u starts at boot" || fail "$u is not enabled" "systemctl enable $u"
    if systemctl is-active --quiet "$u"; then ok "$u is running"
    elif [ "$STAGE" = "post" ]; then fail "$u is not running" "journalctl -u $u -n 50 --no-pager"
    else warn "$u is not running (the update restarts it)"; fi
  done
  if [ "$ADVISOR" != "off" ]; then
    [ -S "$RUNNER_SOCK_DIR/runner.sock" ] && ok "advisor socket $RUNNER_SOCK_DIR/runner.sock" || { [ "$STAGE" = "post" ] && fail "advisor socket is missing" "journalctl -u $UNIT_ADV -n 50"; }
  fi
  if [ "$PROXY" = "caddy" ]; then
    if systemctl is-active --quiet caddy; then ok "caddy is running"; else fail "caddy is not running" "systemctl restart caddy; journalctl -u caddy -n 50"; fi
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && ok "Caddyfile is valid" || fail "Caddyfile does not validate" "caddy validate --config /etc/caddy/Caddyfile"
  fi
  if [ "$PROXY" = "cpanel" ]; then
    owner="$(cpanel_owner)"
    if [ -z "$owner" ]; then fail "$DOMAIN is not a domain in cPanel" "cPanel > Domains > Create A New Domain > $DOMAIN, then Run AutoSSL"
    elif [ -f "$(cpanel_include_dir ssl "$owner")/aicommander.conf" ]; then ok "Apache include for $DOMAIN (cPanel user $owner)"
    else fail "Apache include for $DOMAIN is missing" "sudo bash $HERE/install.sh --domain $DOMAIN"; fi
    mods="$(apachectl -M 2>/dev/null || httpd -M 2>/dev/null || true)"
    for m in proxy_http_module headers_module rewrite_module; do
      echo "$mods" | grep -q "$m" && ok "Apache module $m" || fail "Apache module $m is not loaded" "WHM > EasyApache 4 > Customize > Apache Modules: enable mod_${m%_module}, then Provision"
    done
    if command -v getenforce >/dev/null && [ "$(getenforce 2>/dev/null)" = "Enforcing" ]; then
      [ "$(getsebool httpd_can_network_connect 2>/dev/null | awk '{print $3}')" = "on" ] && ok "SELinux lets Apache reach Commander" || fail "SELinux blocks Apache from reaching 127.0.0.1:$PORT" "setsebool -P httpd_can_network_connect 1"
    fi
  fi
  if health_local; then ok "health: http://127.0.0.1:$PORT/api/health"
  elif [ "$STAGE" = "post" ]; then fail "Commander does not answer on 127.0.0.1:$PORT" "journalctl -u $UNIT_SVC -n 80 --no-pager"
  else warn "Commander does not answer yet"; fi
  if [ "$STAGE" = "post" ] && [ -n "$DOMAIN" ] && [ "$PROXY" != "none" ]; then
    k=""; [ "$TLS_MODE" = "internal" ] && k="-k"
    code="$(curl -sS $k --noproxy '*' -o /dev/null -w '%{http_code}' --max-time 20 "https://$DOMAIN/api/health" 2>/dev/null || true)"
    if [ "$code" = "200" ]; then ok "https://$DOMAIN answers with a valid certificate"
    else fail "https://$DOMAIN does not answer (${code:-no answer}); the certificate needs DNS and ports 80/443 open" "$( [ "$PROXY" = cpanel ] && echo "check the A record, and in cPanel > SSL/TLS Status that $DOMAIN has a valid AutoSSL certificate (Run AutoSSL); Apache log: /etc/apache2/logs/error_log" || echo "check the A record, open 80 and 443 in the provider firewall, then: journalctl -u caddy -n 50 --no-pager")"; fi
  fi
fi

section "Sign-ins"
if ! installed; then
  ok "skipped before install"
elif [ -z "$CLAUDE" ]; then
  fail "cannot check sign-ins without the Claude Code CLI"
else
  signed_in() { as_user "$1" "$2" "$CLAUDE" auth status --json 2>/dev/null | grep -q '"loggedIn":[[:space:]]*true'; }
  case "$ADVISOR" in
    claude)
      if signed_in "$ADV_USER" "$ADV_HOME"; then ok "advisor ($ADV_USER) is signed in to Claude"
      else todo "advisor ($ADV_USER) is not signed in to Claude" "sudo -u $ADV_USER -H $CLAUDE auth login --claudeai   (or run without an advisor: install.sh --domain $DOMAIN --advisor off)"; fi ;;
    codex)
      if as_user "$ADV_USER" "$ADV_HOME" codex login status >/dev/null 2>&1; then ok "advisor ($ADV_USER) is signed in to Codex"
      else todo "advisor ($ADV_USER) is not signed in to Codex" "sudo -u $ADV_USER -H codex login --device-auth"; fi ;;
    off) ok "advisor is off (ADVISOR=off)" ;;
  esac
  if signed_in "$SVC_USER" "$STATE_DIR"; then ok "orchestrator default Claude sign-in is present"
  else warn "no default Claude sign-in for the orchestrator" "add a Claude account on the Accounts & Keys page and assign it to the orchestrator in Agent Studio (sign-in happens in the browser)"; fi
fi

printf '\n'
if [ "$FAILS" -gt 0 ]; then
  printf '%s%d check(s) FAILED%s, %d warning(s). Fix the [FAIL] lines above (each shows the fix), then run again.\n' "$C_RED" "$FAILS" "$C_OFF" "$WARNS"
  exit 1
fi
printf '%sAll required checks passed%s (%d warning(s)).\n' "$C_GRN" "$C_OFF" "$WARNS"
if [ "${#TODOS[@]}" -gt 0 ]; then
  printf '\n%sStill to do by you:%s\n' "$C_YEL" "$C_OFF"
  for t in "${TODOS[@]}"; do printf '  - %s\n' "$t"; done
fi
exit 0
