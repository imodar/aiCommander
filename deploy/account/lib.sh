# Shared helpers for deploy/account/{check,install,update}.sh. Sourced, not run.
# shellcheck shell=bash
# shellcheck disable=SC2034  # settings used by the scripts that source this file
#
# "Account mode": everything Commander needs lives in ONE folder inside a cPanel account,
# owned by that account, so copying the account (cPanel transfer / pkgacct) moves all of it:
#
#   ~/aicommander/src          git checkout of main (update.sh pulls here)
#   ~/aicommander/releases     built releases; current -> the running one
#   ~/aicommander/pre-update   data + secrets snapshot before each update
#   ~/aicommander/tools        Node.js, the Claude Code and Codex CLIs, OmniRoute
#   ~/aicommander/etc          commander.env (your settings), paths.env, deploy.conf
#   ~/aicommander/state        data/, secrets/, data-backups/, home/ (CLI sign-ins), work dirs
#
# OmniRoute (optional free-model gateway, docs/OMNIROUTE.md) runs as a second service on
# 127.0.0.1:20128: its program in tools/omniroute, its data in state/omniroute, its
# settings in etc/omniroute.env, Commander's key to it in state/secrets/omniroute-api-key.
#
# Only three small things live outside, and install.sh recreates them on a new server:
# the systemd unit, a sudoers rule that lets the account restart that unit, and the Apache
# include that sends https://<domain> to Commander on 127.0.0.1.

ACC_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Reuse the generic helpers (colors, say/die, health, the cPanel Apache include).
# shellcheck source=deploy/host/lib.sh
DEPLOY_CONF=/nonexistent/aicommander-host.conf . "$ACC_HERE/../host/lib.sh"

APP_ROOT="$(cd "$ACC_HERE/../../.." && pwd)"
ACCOUNT="$(stat -c %U "$APP_ROOT")"
ACCOUNT_HOME="$(getent passwd "$ACCOUNT" | cut -d: -f6)"
SRC_DIR="$APP_ROOT/src"
RELEASES_DIR="$APP_ROOT/releases"
CURRENT="$APP_ROOT/current"
TOOLS="$APP_ROOT/tools"
ETC_DIR="$APP_ROOT/etc"
STATE_DIR="$APP_ROOT/state"
DATA_DIR="$STATE_DIR/data"
SECRETS_DIR="$STATE_DIR/secrets"
SVC_HOME="$STATE_DIR/home"
ENV_FILE="$ETC_DIR/commander.env"
PATHS_ENV="$ETC_DIR/paths.env"
DEPLOY_CONF="$ETC_DIR/deploy.conf"
NODE_VERSION="22.23.5"
PROXY="cpanel"
ADVISOR="claude"
DOMAIN=""
# shellcheck disable=SC1090
[ -r "$DEPLOY_CONF" ] && . "$DEPLOY_CONF"
UNIT_SVC="aicommander-$ACCOUNT.service"
SUDOERS="/etc/sudoers.d/aicommander-$ACCOUNT"
NODE="$TOOLS/node/bin/node"
NPM="$TOOLS/node/bin/npm"
CLAUDE="$TOOLS/npm/bin/claude"
CODEX="$TOOLS/npm/bin/codex"
# OmniRoute: pinned, installed per version beside the running one, then switched by symlink.
OMNIROUTE_VERSION="3.8.54"
OMNIROUTE_PORT="20128"
OMNI_LINK="$TOOLS/omniroute"
OMNI_BIN="$OMNI_LINK/bin/omniroute"
OMNI_DATA="$STATE_DIR/omniroute"
OMNI_ENV="$ETC_DIR/omniroute.env"
OMNI_KEY="$SECRETS_DIR/omniroute-api-key"
UNIT_OMNI="aicommander-omniroute-$ACCOUNT.service"
SYSTEMCTL="$(command -v systemctl || echo /usr/bin/systemctl)"
PATH="$TOOLS/node/bin:$TOOLS/npm/bin:$PATH"
umask 077

is_root() { [ "$(id -u)" -eq 0 ]; }
# Runs a command as the account (directly when we already are it).
as_acc() { if is_root; then runuser -u "$ACCOUNT" -- env HOME="$ACCOUNT_HOME" PATH="$PATH" "$@"; else "$@"; fi; }
# systemctl for the unit: root directly, the account through its sudoers rule.
svc() { if is_root; then "$SYSTEMCTL" "$@"; else sudo -n "$SYSTEMCTL" "$@"; fi; }

release_sha() { cat "$1/.release-sha" 2>/dev/null || true; }

# Node.js from nodejs.org (checked against SHASUMS256), into the account.
install_node() {
  local arch tarball url sums
  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
  if [ -x "$NODE" ] && [ "$("$NODE" -p 'process.versions.node')" = "$NODE_VERSION" ]; then return 0; fi
  tarball="node-v$NODE_VERSION-linux-$arch.tar.xz"
  url="https://nodejs.org/dist/v$NODE_VERSION"
  say "downloading Node.js $NODE_VERSION into $TOOLS"
  as_acc mkdir -p "$TOOLS/dl"
  as_acc curl -fsSL -o "$TOOLS/dl/$tarball" "$url/$tarball" || die "could not download $url/$tarball"
  sums="$(curl -fsSL "$url/SHASUMS256.txt")" || die "could not download $url/SHASUMS256.txt"
  echo "$sums" | grep " $tarball\$" | (cd "$TOOLS/dl" && sha256sum -c --quiet -) || die "checksum mismatch for $tarball"
  as_acc tar -xJf "$TOOLS/dl/$tarball" -C "$TOOLS"
  as_acc ln -sfn "$TOOLS/node-v$NODE_VERSION-linux-$arch" "$TOOLS/node"
  as_acc rm -f "$TOOLS/dl/$tarball"
}

install_claude() {
  if [ -x "$CLAUDE" ]; then return 0; fi
  say "installing Claude Code CLI $CLAUDE_CODE_VERSION into $TOOLS"
  as_acc "$NPM" install -g --prefix "$TOOLS/npm" --no-audit --no-fund --loglevel=error "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" >/dev/null
}

install_codex() {
  if [ -x "$CODEX" ]; then return 0; fi
  say "installing Codex CLI $CODEX_VERSION into $TOOLS"
  as_acc "$NPM" install -g --prefix "$TOOLS/npm" --no-audit --no-fund --loglevel=error "@openai/codex@$CODEX_VERSION" >/dev/null
}

# OmniRoute <version> into tools/omniroute-<version> (~3 GB), then tools/omniroute points at it.
# The running one keeps its files until it restarts. Prints "changed" when it switched.
install_omniroute() {
  local dir="$TOOLS/omniroute-$OMNIROUTE_VERSION"
  if [ "$(readlink "$OMNI_LINK" 2>/dev/null)" = "$dir" ] && [ -x "$OMNI_BIN" ]; then return 0; fi
  if [ ! -x "$dir/bin/omniroute" ]; then
    say "installing OmniRoute $OMNIROUTE_VERSION into $dir (about 3 GB, a few minutes)" >&2
    as_acc rm -rf "$dir.tmp"
    as_acc "$NPM" install -g --prefix "$dir.tmp" --no-audit --no-fund --loglevel=error "omniroute@$OMNIROUTE_VERSION" >&2 || { as_acc rm -rf "$dir.tmp"; return 1; }
    as_acc mv -T "$dir.tmp" "$dir" || return 1
  fi
  as_acc ln -sfn "$dir" "$OMNI_LINK.new" && as_acc mv -Tf "$OMNI_LINK.new" "$OMNI_LINK" || return 1
  echo changed
}

# Removes OmniRoute versions other than the linked one.
prune_omniroute() {
  local cur d
  cur="$(readlink "$OMNI_LINK" 2>/dev/null || true)"
  for d in "$TOOLS"/omniroute-*/; do
    d="${d%/}"
    [ -d "$d" ] && [ "$d" != "$cur" ] && as_acc rm -rf "$d"
  done
  return 0
}

# etc/omniroute.env: written once (random secrets and dashboard password), then only the
# safety switches are put back on every run.
write_omniroute_env() {
  as_acc mkdir -p "$OMNI_DATA"
  as_acc chmod 700 "$OMNI_DATA"
  if [ ! -e "$OMNI_ENV" ]; then
    as_acc tee "$OMNI_ENV" >/dev/null <<CONF
# OmniRoute settings (created by deploy/account; install.sh and update.sh never change the
# secrets below). Add free provider keys in Commander (Accounts & Keys). The optional dashboard
# is http://127.0.0.1:$OMNIROUTE_PORT through an SSH tunnel (docs/OMNIROUTE.md), password =
# INITIAL_PASSWORD. If you change it in the dashboard, put the new one here too, so Commander
# and update.sh can still sign in and keep the free-only settings.
INITIAL_PASSWORD=$(openssl rand -hex 12)
JWT_SECRET=$(openssl rand -hex 48)
API_KEY_SECRET=$(openssl rand -hex 32)
CONF
  fi
  local tmp k v
  tmp="$(as_acc mktemp -p "$ETC_DIR")"
  as_acc grep -vE '^[[:space:]]*(DATA_DIR|PORT|HOST|OMNIROUTE_SERVER_HOST|API_HOST|REQUIRE_API_KEY|ENABLE_SOCKS5_PROXY|NEXT_PUBLIC_ENABLE_SOCKS5_PROXY|INSPECTOR_HTTP_PROXY_AUTOSTART|NODE_ENV|HOME|PATH|BASE_URL|NEXT_PUBLIC_BASE_URL|OMNIROUTE_AUTO_FREE_FALLBACK_TO_FULL_POOL|# Enforced)' "$OMNI_ENV" | as_acc tee "$tmp" >/dev/null
  as_acc tee -a "$tmp" >/dev/null <<CONF
# Enforced by deploy/account on every install and update (loopback only, key required, no SOCKS proxy):
DATA_DIR=$OMNI_DATA
PORT=$OMNIROUTE_PORT
HOST=127.0.0.1
OMNIROUTE_SERVER_HOST=127.0.0.1
API_HOST=127.0.0.1
REQUIRE_API_KEY=true
ENABLE_SOCKS5_PROXY=false
NEXT_PUBLIC_ENABLE_SOCKS5_PROXY=false
INSPECTOR_HTTP_PROXY_AUTOSTART=false
OMNIROUTE_AUTO_FREE_FALLBACK_TO_FULL_POOL=false
BASE_URL=http://127.0.0.1:$OMNIROUTE_PORT
NEXT_PUBLIC_BASE_URL=http://127.0.0.1:$OMNIROUTE_PORT
NODE_ENV=production
HOME=$OMNI_DATA
PATH=$TOOLS/node/bin:/usr/local/bin:/usr/bin:/bin
CONF
  as_acc mv -f "$tmp" "$OMNI_ENV"
  as_acc chmod 600 "$OMNI_ENV"
}

omniroute_healthy() { curl -fsS --noproxy '*' --max-time 5 -o /dev/null "http://127.0.0.1:$OMNIROUTE_PORT/api/monitoring/health" 2>/dev/null; }
wait_omniroute() { local i; for i in $(seq 1 "${1:-90}"); do omniroute_healthy && return 0; sleep 2; done; return 1; }

# Free-only settings + Commander's key (deploy/account/omniroute-setup.mjs). Never fatal.
omniroute_setup() {
  as_acc "$NODE" "$ACC_HERE/omniroute-setup.mjs" "$OMNI_BIN" "$OMNI_ENV" "$OMNI_KEY" || {
    printf '%sOmniRoute is running, but its free-only setup did not finish (message above).%s\n' "$C_YEL" "$C_OFF" >&2
    return 1
  }
}

# build_release <commit> -> prints the new release directory (built as the account).
build_release() {
  local sha id dir
  sha="$(as_acc git -C "$SRC_DIR" rev-parse "$1")" || return 1
  id="$(date -u +%Y%m%d-%H%M%S)-${sha:0:7}"
  dir="$RELEASES_DIR/$id"
  as_acc mkdir -p "$dir" || return 1
  say "building release $id" >&2
  if ! as_acc bash -c 'git -C "$1" archive "$2" | tar -x -C "$3"' _ "$SRC_DIR" "$sha" "$dir"; then rm -rf "$dir"; return 1; fi
  if ! as_acc bash -c 'cd "$1" && export NODE_OPTIONS=--max-old-space-size=1536 && npm ci --no-audit --no-fund --loglevel=error && npm run -s build:web' _ "$dir" >&2; then
    rm -rf "$dir"; return 1
  fi
  if [ "${WITH_TESTS:-0}" = 1 ]; then
    say "running the checks (typecheck + tests)" >&2
    as_acc bash -c 'cd "$1" && npm run -s check' _ "$dir" >&2 || { rm -rf "$dir"; return 1; }
  fi
  as_acc bash -c 'echo "$1" > "$2/.release-sha" && chmod -R go-rwx "$2"' _ "$sha" "$dir" || { rm -rf "$dir"; return 1; }
  echo "$dir"
}

activate_release() { as_acc ln -sfn "$1" "$CURRENT.new" && as_acc mv -Tf "$CURRENT.new" "$CURRENT"; }

prune_releases() { # keep the current one and the 3 newest
  local keep cur d
  cur="$(readlink -f "$CURRENT" 2>/dev/null || true)"
  keep="$(ls -1dt "$RELEASES_DIR"/*/ 2>/dev/null | head -n 3 | sed 's#/$##' || true)"
  for d in "$RELEASES_DIR"/*/; do
    d="${d%/}"
    [ "$d" = "$cur" ] && continue
    echo "$keep" | grep -qxF "$d" || rm -rf "$d"
  done
}

write_paths_env() {
  as_acc tee "$PATHS_ENV" >/dev/null <<CONF
# Written by deploy/account on every install and update. Do not edit: your own settings go
# in $ENV_FILE, which is read after this file and wins.
NODE_ENV=production
DISABLE_AUTOUPDATER=1
HOME=$SVC_HOME
PATH=$TOOLS/node/bin:$TOOLS/npm/bin:/usr/local/bin:/usr/bin:/bin
AICOMMANDER_HOST=127.0.0.1
AICOMMANDER_PORT=$PORT
AICOMMANDER_DATA_ROOT=$DATA_DIR
AICOMMANDER_SECRETS_DIR=$SECRETS_DIR
AICOMMANDER_WEB_DIST=$CURRENT/apps/web/dist
AICOMMANDER_WORKSPACE_ROOTS=$STATE_DIR/workspaces
CLAUDE_PATH=$CLAUDE
CLAUDE_ORCHESTRATOR_WORKDIR=$STATE_DIR/orchestrator-work
CLAUDE_ADVISOR_PATH=$CLAUDE
CLAUDE_ADVISOR_WORKDIR=$STATE_DIR/advisor-cwd
CODEX_PATH=$CODEX
CODEX_ADVISOR_PATH=$CODEX
CODEX_ADVISOR_WORKDIR=$STATE_DIR/advisor-cwd
# Commander runs as this cPanel account, which is kept for Commander alone (no websites on it).
CODEX_ADVISOR_ISOLATION=dedicated-user
# OmniRoute (free models through Claude Code): local address and Commander's key file.
OMNIROUTE_URL=http://127.0.0.1:$OMNIROUTE_PORT
OMNIROUTE_KEY_FILE=$OMNI_KEY
OMNIROUTE_ENV_FILE=$OMNI_ENV
CONF
  as_acc chmod 600 "$PATHS_ENV"
}

# Root only: the things outside the account (recreated on a new server by install.sh).
write_root_files() {
  is_root || die "this step needs root"
  cat > "/etc/systemd/system/$UNIT_SVC" <<UNIT
# Written by $APP_ROOT/src/deploy/account/install.sh. Recreate it on a new server by running
# that script again as root. Everything else Commander needs is inside $APP_ROOT.
[Unit]
Description=aiCommander ($ACCOUNT)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
User=$ACCOUNT
Group=$(id -gn "$ACCOUNT")
EnvironmentFile=$PATHS_ENV
EnvironmentFile=$ENV_FILE
WorkingDirectory=$CURRENT
ExecStart=$NODE --import tsx apps/server/src/main.ts
KillSignal=SIGTERM
TimeoutStopSec=25
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$STATE_DIR
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
TasksMax=512
MemoryMax=4G

[Install]
WantedBy=multi-user.target
UNIT
  chmod 644 "/etc/systemd/system/$UNIT_SVC"
  cat > "/etc/systemd/system/$UNIT_OMNI" <<UNIT
# Written by $APP_ROOT/src/deploy/account/install.sh. OmniRoute, the free-model gateway
# Commander uses through Claude Code. Loopback only; settings in $OMNI_ENV.
[Unit]
Description=OmniRoute for aiCommander ($ACCOUNT)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
User=$ACCOUNT
Group=$(id -gn "$ACCOUNT")
EnvironmentFile=$OMNI_ENV
WorkingDirectory=$OMNI_DATA
ExecStart=$OMNI_BIN serve --no-open --no-recovery --port $OMNIROUTE_PORT
KillMode=control-group
KillSignal=SIGTERM
TimeoutStopSec=25
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$OMNI_DATA $TOOLS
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
  chmod 644 "/etc/systemd/system/$UNIT_OMNI"
  cat > "$SUDOERS.new" <<SUDO
# Written by deploy/account/install.sh: lets $ACCOUNT run update.sh (start/stop its own Commander and OmniRoute only).
$ACCOUNT ALL=(root) NOPASSWD: $SYSTEMCTL start $UNIT_SVC, $SYSTEMCTL stop $UNIT_SVC, $SYSTEMCTL restart $UNIT_SVC, $SYSTEMCTL reset-failed $UNIT_SVC, $SYSTEMCTL start $UNIT_OMNI, $SYSTEMCTL stop $UNIT_OMNI, $SYSTEMCTL restart $UNIT_OMNI, $SYSTEMCTL reset-failed $UNIT_OMNI
SUDO
  chmod 440 "$SUDOERS.new"
  visudo -cqf "$SUDOERS.new" || { rm -f "$SUDOERS.new"; die "the sudoers rule does not validate"; }
  mv -f "$SUDOERS.new" "$SUDOERS"
  systemctl daemon-reload
}
