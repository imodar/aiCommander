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
#   ~/aicommander/tools        Node.js and the Claude Code CLI
#   ~/aicommander/etc          commander.env (your settings), paths.env, deploy.conf
#   ~/aicommander/state        data/, secrets/, data-backups/, home/ (CLI sign-ins), work dirs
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
  cat > "$SUDOERS.new" <<SUDO
# Written by deploy/account/install.sh: lets $ACCOUNT run update.sh (start/stop its own Commander only).
$ACCOUNT ALL=(root) NOPASSWD: $SYSTEMCTL start $UNIT_SVC, $SYSTEMCTL stop $UNIT_SVC, $SYSTEMCTL restart $UNIT_SVC, $SYSTEMCTL reset-failed $UNIT_SVC
SUDO
  chmod 440 "$SUDOERS.new"
  visudo -cqf "$SUDOERS.new" || { rm -f "$SUDOERS.new"; die "the sudoers rule does not validate"; }
  mv -f "$SUDOERS.new" "$SUDOERS"
  systemctl daemon-reload
}
