# Shared helpers for deploy/host/{check,install,update}.sh. Sourced, not run.
# shellcheck shell=bash
# shellcheck disable=SC2034  # settings used by the scripts that source this file

# Defaults. /etc/aicommander/deploy.conf (written by install.sh) overrides them.
DEPLOY_CONF="${DEPLOY_CONF:-/etc/aicommander/deploy.conf}"
DOMAIN=""
BRANCH="main"
APP_ROOT="/opt/aicommander"          # src/ (git checkout), releases/, current -> releases/<id>
STATE_DIR="/var/lib/aicommander"     # home of SVC_USER: data/, secrets/, data-backups/, work dirs
ADV_HOME="/var/lib/aicadvisor"       # home of ADV_USER: its own Claude / Codex sign-in
ETC_DIR="/etc/aicommander"
SVC_USER="aicommander"
ADV_USER="aicadvisor"
SOCK_GROUP="aicsock"
PORT="8787"
PROXY=""                             # caddy | cpanel | none (empty: cpanel on a cPanel server, else caddy)
TLS_MODE="acme"                      # acme (Let's Encrypt, needs public DNS) | internal (Caddy's own CA, for VPN/LAN only)
ADVISOR="claude"                     # claude | codex | off
CLAUDE_CODE_VERSION="2.1.332"
CODEX_VERSION="0.172.0"
NODE_MIN="22.12.0"
MIN_FREE_MB=2048
# sudo on RHEL-family systems drops /usr/local/bin, where npm puts claude and codex.
PATH="/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:$PATH"
umask 022   # releases and system files must be readable by the service users
# shellcheck disable=SC1090
[ -r "$DEPLOY_CONF" ] && . "$DEPLOY_CONF"

if [ -z "$PROXY" ]; then if [ -d /usr/local/cpanel ]; then PROXY="cpanel"; else PROXY="caddy"; fi; fi
if command -v apt-get >/dev/null 2>&1; then PKG="apt"; elif command -v dnf >/dev/null 2>&1; then PKG="dnf"; else PKG=""; fi
NOLOGIN="$(command -v nologin 2>/dev/null || echo /usr/sbin/nologin)"

SRC_DIR="$APP_ROOT/src"
RELEASES_DIR="$APP_ROOT/releases"
CURRENT="$APP_ROOT/current"
DATA_DIR="$STATE_DIR/data"
SECRETS_DIR="$STATE_DIR/secrets"
ENV_FILE="$ETC_DIR/commander.env"
PATHS_ENV="$ETC_DIR/paths.env"
LIBEXEC="/usr/local/libexec/aicommander"
RUNNER_SOCK_DIR="/run/aicommander-advisor"
UNIT_SVC="aicommander.service"
UNIT_ADV="aicommander-advisor.service"

if [ -t 1 ]; then
  C_RED=$'\e[1;31m'; C_GRN=$'\e[1;32m'; C_YEL=$'\e[1;33m'; C_BLU=$'\e[1;34m'; C_DIM=$'\e[2m'; C_OFF=$'\e[0m'
else
  C_RED=""; C_GRN=""; C_YEL=""; C_BLU=""; C_DIM=""; C_OFF=""
fi

say()  { printf '%s==>%s %s\n' "$C_BLU" "$C_OFF" "$*"; }
die()  { printf '%sERROR:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

need_root() { [ "$(id -u)" -eq 0 ] || die "run as root: sudo bash $0"; }

# version_ge 22.12.0 22.23.5 -> true when $2 >= $1
version_ge() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n1)" = "$1" ]; }

claude_bin() { command -v claude 2>/dev/null || true; }
codex_bin()  { command -v codex 2>/dev/null || true; }

# Runs a command as another user with a clean environment (no root variables leak in).
as_user() {
  local user="$1" home="$2"; shift 2
  runuser -u "$user" -- env -i HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "$@"
}

health_local() { curl -fsS --noproxy '*' --max-time 5 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; }

wait_healthy() {
  local i
  for i in $(seq 1 "${1:-40}"); do
    health_local && return 0
    sleep 1
  done
  return 1
}

# ---------------------------------------------------------------------------
# Releases: each build is a clean copy of one commit in $RELEASES_DIR/<id>;
# $CURRENT points at the running one, so a failed update switches straight back.

release_sha() { cat "$1/.release-sha" 2>/dev/null || true; }

# build_release <commit> -> prints the new release directory on success.
build_release() {
  local sha id dir
  sha="$(git -C "$SRC_DIR" rev-parse "$1")" || return 1
  id="$(date -u +%Y%m%d-%H%M%S)-${sha:0:7}"
  dir="$RELEASES_DIR/$id"
  mkdir -p "$dir" || return 1
  say "building release $id" >&2
  if ! git -C "$SRC_DIR" archive "$sha" | tar -x -C "$dir"; then rm -rf "$dir"; return 1; fi
  if ! (cd "$dir" && export NODE_OPTIONS=--max-old-space-size=1536 && npm ci --no-audit --no-fund --loglevel=error >&2 && npm run -s build:web >&2); then
    rm -rf "$dir"; return 1
  fi
  if [ "${WITH_TESTS:-0}" = 1 ]; then
    say "running the checks (typecheck + tests)" >&2
    if ! (cd "$dir" && npm run -s check >&2); then rm -rf "$dir"; return 1; fi
  fi
  echo "$sha" > "$dir/.release-sha" || { rm -rf "$dir"; return 1; }
  { chown -R root:root "$dir" && chmod -R u+rwX,go+rX,go-w "$dir"; } || { rm -rf "$dir"; return 1; }
  echo "$dir"
}

activate_release() { ln -sfn "$1" "$CURRENT.new" && mv -Tf "$CURRENT.new" "$CURRENT"; }

prune_releases() { # keep the current one and the 3 newest
  local keep cur
  cur="$(readlink -f "$CURRENT" 2>/dev/null || true)"
  keep="$(ls -1dt "$RELEASES_DIR"/*/ 2>/dev/null | head -n 3 | sed 's#/$##' || true)"
  for d in "$RELEASES_DIR"/*/; do
    d="${d%/}"
    [ "$d" = "$cur" ] && continue
    echo "$keep" | grep -qxF "$d" || rm -rf "$d"
  done
}

# ---------------------------------------------------------------------------
# System files: rewritten by install.sh and by every update, so unit or path
# changes in main reach the server. $ENV_FILE (the owner's settings) is never rewritten.

write_system_files() {
  local node claude codex
  node="$(command -v node)"; claude="$(claude_bin)"; codex="$(codex_bin)"
  [ -n "$node" ] || die "node is missing"
  [ -n "$claude" ] || die "the Claude Code CLI is missing"
  mkdir -p "$ETC_DIR" "$LIBEXEC"
  chmod 755 "$ETC_DIR"

  cat > "$PATHS_ENV" <<CONF
# Written by deploy/host (install.sh / update.sh) on every run. Do not edit:
# put your own settings in $ENV_FILE, which is read after this file and wins.
NODE_ENV=production
DISABLE_AUTOUPDATER=1
AICOMMANDER_HOST=127.0.0.1
AICOMMANDER_PORT=$PORT
AICOMMANDER_DATA_ROOT=$DATA_DIR
AICOMMANDER_SECRETS_DIR=$SECRETS_DIR
AICOMMANDER_WEB_DIST=$CURRENT/apps/web/dist
AICOMMANDER_WORKSPACE_ROOTS=$STATE_DIR/workspaces
CLAUDE_PATH=$claude
CLAUDE_ORCHESTRATOR_WORKDIR=$STATE_DIR/orchestrator-work
CLAUDE_ADVISOR_PATH=$LIBEXEC/advisor-claude
CLAUDE_ADVISOR_WORKDIR=$STATE_DIR/advisor-cwd
CODEX_ADVISOR_PATH=$LIBEXEC/advisor-codex
CODEX_ADVISOR_ISOLATION=runner
CODEX_ADVISOR_WORKDIR=$STATE_DIR/advisor-cwd
CONF
  chmod 644 "$PATHS_ENV"

  # The advisor wrappers Commander calls in place of claude / codex: they only talk to the
  # runner socket, so the advisor's programs run as $ADV_USER with its own sign-in.
  local t
  for t in claude codex; do
    cat > "$LIBEXEC/advisor-$t" <<SH
#!/bin/sh
# Written by deploy/host. Runs $t as the advisor user through the advisor runner.
ADVISOR_RUNNER_SOCKET=$RUNNER_SOCK_DIR/runner.sock
export ADVISOR_RUNNER_SOCKET
exec $node $CURRENT/deploy/advisor-runner/client.mjs $t "\$@"
SH
    chmod 755 "$LIBEXEC/advisor-$t"
  done

  cat > "/etc/systemd/system/$UNIT_ADV" <<UNIT
# Written by deploy/host. The advisor runner: runs only claude or codex, as $ADV_USER,
# with its own home and sign-in. It cannot see Commander's data or secrets.
[Unit]
Description=aiCommander advisor runner
After=network-online.target
Wants=network-online.target

[Service]
User=$ADV_USER
Group=$SOCK_GROUP
Environment=HOME=$ADV_HOME
Environment=DISABLE_AUTOUPDATER=1
Environment=ADVISOR_HOME=$ADV_HOME
Environment=ADVISOR_WORKDIR=$ADV_HOME/work
Environment=ADVISOR_RUNNER_SOCKET=$RUNNER_SOCK_DIR/runner.sock
Environment=ADVISOR_CLAUDE_BIN=$claude
Environment=ADVISOR_CODEX_BIN=${codex:-/usr/bin/codex}
WorkingDirectory=$ADV_HOME/work
# --preserve-symlinks-main: runner.mjs starts only when run as the main module, and "current" is a symlink.
ExecStart=$node --preserve-symlinks-main $CURRENT/deploy/advisor-runner/runner.mjs
RuntimeDirectory=aicommander-advisor
RuntimeDirectoryMode=0750
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$ADV_HOME
InaccessiblePaths=-$STATE_DIR -$ETC_DIR
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
TasksMax=256
MemoryMax=2G

[Install]
WantedBy=multi-user.target
UNIT

  cat > "/etc/systemd/system/$UNIT_SVC" <<UNIT
# Written by deploy/host. Commander: API + web UI on 127.0.0.1:$PORT, behind the HTTPS proxy.
[Unit]
Description=aiCommander (Modar.cc aiCommand Center)
After=network-online.target $UNIT_ADV
Wants=network-online.target $UNIT_ADV
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
User=$SVC_USER
Group=$SVC_USER
SupplementaryGroups=$SOCK_GROUP
Environment=HOME=$STATE_DIR
EnvironmentFile=$PATHS_ENV
EnvironmentFile=$ENV_FILE
WorkingDirectory=$CURRENT
ExecStart=$node --import tsx apps/server/src/main.ts
# A clean stop on SIGTERM releases the store's writer lock.
KillSignal=SIGTERM
TimeoutStopSec=25
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$STATE_DIR
InaccessiblePaths=-$ADV_HOME
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
TasksMax=512
MemoryMax=3G

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
}

write_caddyfile() {
  local f=/etc/caddy/Caddyfile marker="# Managed by aiCommander deploy/host"
  [ "$PROXY" = "caddy" ] || return 0
  [ -n "$DOMAIN" ] || die "no domain: run install.sh --domain ai.example.com"
  mkdir -p /etc/caddy
  if [ -s "$f" ] && ! grep -qF "$marker" "$f"; then
    if grep -q '/usr/share/caddy' "$f"; then
      mv "$f" "$f.default-$(date +%s)"   # the package's welcome page
    else
      die "$f already has other sites. Add this block to it yourself, then re-run with --proxy none:
$DOMAIN {
	reverse_proxy 127.0.0.1:$PORT
}"
    fi
  fi
  {
    echo "$marker (install.sh / update.sh rewrite this file: edits here are lost on the next update)."
    if [ -n "${ACME_EMAIL:-}" ]; then printf '{\n\temail %s\n}\n\n' "$ACME_EMAIL"; fi
    cat <<CADDY
$DOMAIN {
	encode zstd gzip
	header {
$( [ "$TLS_MODE" = "internal" ] || printf '\t\tStrict-Transport-Security "max-age=31536000"' )
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		-Server
	}
	$( [ "$TLS_MODE" = "internal" ] && echo "tls internal" )
	# Commander listens on loopback only; Caddy adds X-Forwarded-For/Proto (AICOMMANDER_TRUST_PROXY=1).
	reverse_proxy 127.0.0.1:$PORT
}
CADDY
  } > "$f.new"
  caddy fmt --overwrite "$f.new" >/dev/null 2>&1 || true
  local out
  out="$(caddy validate --config "$f.new" --adapter caddyfile 2>&1)" || { echo "$out" >&2; die "the generated Caddyfile does not validate: caddy validate --config $f.new"; }
  mv -f "$f.new" "$f"
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
}

# ---------------------------------------------------------------------------
# cPanel / WHM servers: Apache (or LiteSpeed) already owns 80 and 443 and AutoSSL holds the
# certificate, so Commander is put behind the domain's own vhost with a userdata include.

cpanel_owner() { # the cPanel user that owns $DOMAIN, or nothing
  local o=""
  [ -x /scripts/whoowns ] && o="$(/scripts/whoowns "$DOMAIN" 2>/dev/null | head -n1)"
  [ -z "$o" ] && [ -r /etc/userdomains ] && o="$(awk -F': ' -v d="$DOMAIN" '$1==d {print $2}' /etc/userdomains | head -n1)"
  echo "$o"
}
cpanel_include_dir() { echo "/etc/apache2/conf.d/userdata/$1/2_4/$2/$DOMAIN"; } # ssl|std owner

write_cpanel_include() {
  [ "$PROXY" = "cpanel" ] || return 0
  [ -d /usr/local/cpanel ] || die "--proxy cpanel needs a cPanel/WHM server"
  local owner d marker="# Managed by aiCommander deploy/host (install.sh / update.sh rewrite this file)."
  owner="$(cpanel_owner)"
  [ -n "$owner" ] || die "$DOMAIN is not a domain on this cPanel server yet. In cPanel: Domains > Create A New Domain > $DOMAIN (any document root), wait for AutoSSL (SSL/TLS Status > Run AutoSSL), then run install.sh again."
  d="$(cpanel_include_dir ssl "$owner")"; mkdir -p "$d"
  cat > "$d/aicommander.conf" <<CONF
$marker
# Proxies https://$DOMAIN to Commander on 127.0.0.1:$PORT. AutoSSL keeps the certificate;
# /.well-known stays on the document root so AutoSSL can renew it, except the two OAuth
# discovery documents of the MCP endpoint (ChatGPT reads them before it can connect).
<IfModule proxy_http_module>
	ProxyRequests Off
	ProxyPreserveHost On
	<IfModule headers_module>
		RequestHeader set X-Forwarded-Proto "https"
	</IfModule>
	# The first matching ProxyPass wins: these two must stay above the /.well-known/ exclusion.
	ProxyPass /.well-known/oauth-authorization-server http://127.0.0.1:$PORT/.well-known/oauth-authorization-server
	ProxyPass /.well-known/oauth-protected-resource http://127.0.0.1:$PORT/.well-known/oauth-protected-resource
	ProxyPass /.well-known/ !
	# Live updates are server-sent events: flush at once, allow long reads.
	ProxyPass / http://127.0.0.1:$PORT/ flushpackets=on timeout=3600 keepalive=On
	ProxyPassReverse / http://127.0.0.1:$PORT/
</IfModule>
<IfModule headers_module>
	Header always set Strict-Transport-Security "max-age=31536000"
	Header always set X-Content-Type-Options "nosniff"
	Header always set X-Frame-Options "DENY"
	Header always set Referrer-Policy "no-referrer"
</IfModule>
CONF
  d="$(cpanel_include_dir std "$owner")"; mkdir -p "$d"
  cat > "$d/aicommander.conf" <<CONF
$marker
# Plain http only redirects to https (AutoSSL checks under /.well-known stay reachable).
<IfModule rewrite_module>
	RewriteEngine On
	RewriteCond %{REQUEST_URI} !^/\.well-known/
	RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]
</IfModule>
CONF
  chmod 644 "$(cpanel_include_dir ssl "$owner")/aicommander.conf" "$(cpanel_include_dir std "$owner")/aicommander.conf"
  if [ -x /scripts/ensure_vhost_includes ]; then /scripts/ensure_vhost_includes --user="$owner" >/dev/null 2>&1 || true; fi
  /scripts/rebuildhttpdconf >/dev/null 2>&1 || true
  local out
  out="$(apachectl -t 2>&1)" || { echo "$out" >&2; die "Apache rejects the configuration (above). The include is in $(cpanel_include_dir ssl "$owner")"; }
  /scripts/restartsrv_httpd >/dev/null 2>&1 || apachectl graceful
}

write_proxy_config() {
  case "$PROXY" in
    caddy) write_caddyfile ;;
    cpanel) write_cpanel_include ;;
    none) : ;;
  esac
}
