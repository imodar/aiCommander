#!/usr/bin/env bash
# First deploy of Commander on a VPS (Ubuntu 24.04 / Debian 12, systemd). Safe to run again:
# it never touches existing data, secrets or your settings file.
#
#   sudo bash /opt/aicommander/src/deploy/host/install.sh --domain ai.modar.cc [options]
#
#   --domain NAME        the HTTPS address (DNS A record must point here)
#   --owner NAME         owner login name (default: modar); the password is asked for
#   --email ADDRESS      e-mail for Let's Encrypt notices (optional)
#   --advisor KIND       claude (default) | codex | off
#   --proxy KIND         caddy (default) | cpanel (default on cPanel/WHM: Apache + AutoSSL in front)
#                        | none (you run your own HTTPS proxy, see nginx.conf.example)
#   --setup-firewall     enable ufw/firewalld with only SSH, 80 and 443 open (not on cPanel: use its firewall)
#   --reset-password     ask for a new owner password and restart
#   --password-stdin     read the owner password from stdin instead of asking (for automation)
#
# Layout: code $APP_ROOT/{src,releases,current}; settings /etc/aicommander;
# data /var/lib/aicommander/{data,secrets}; advisor home /var/lib/aicadvisor.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/host/lib.sh
. "$HERE/lib.sh"

OWNER="modar"; ACME_EMAIL="${ACME_EMAIL:-}"; SETUP_FW=0; RESET_PW=0; PW_STDIN=0
ARGS=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?}"; shift 2 ;;
    --owner) OWNER="${2:?}"; shift 2 ;;
    --email) ACME_EMAIL="${2:?}"; shift 2 ;;
    --advisor) ADVISOR="${2:?}"; shift 2 ;;
    --proxy) PROXY="${2:?}"; shift 2 ;;
    --setup-firewall) SETUP_FW=1; shift ;;
    --reset-password) RESET_PW=1; shift ;;
    --password-stdin) PW_STDIN=1; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
need_root
case "$ADVISOR" in claude|codex|off) ;; *) die "--advisor must be claude, codex or off" ;; esac
case "$PROXY" in caddy|cpanel|none) ;; *) die "--proxy must be caddy, cpanel or none" ;; esac
[ -n "$PKG" ] || die "no apt-get or dnf: use Ubuntu/Debian or AlmaLinux/Rocky/CloudLinux"
if [ "$SETUP_FW" = 1 ] && [ -d /usr/local/cpanel ]; then die "on cPanel, manage the firewall in WHM (CSF / firewalld); 8787 stays on localhost anyway. Re-run without --setup-firewall"; fi
[ -n "$DOMAIN" ] || die "give the address: --domain ai.modar.cc"
echo "$DOMAIN" | grep -qE '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' || die "--domain must be a host name like ai.modar.cc"
echo "$OWNER" | grep -qE '^[A-Za-z0-9._-]{1,64}$' || die "--owner may use letters, digits, . _ - only"

exec 9>/run/aicommander-deploy.lock
flock -n 9 || die "another install or update is running"

# The checkout this script lives in must be $SRC_DIR (where update.sh pulls).
REPO_ROOT="$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null)" || die "run this from a git clone of the repository"
if [ "$(realpath "$REPO_ROOT")" != "$(realpath -m "$SRC_DIR")" ]; then
  [ -e "$SRC_DIR" ] && die "$SRC_DIR already exists; run $SRC_DIR/deploy/host/install.sh instead"
  say "moving the checkout to $SRC_DIR"
  mkdir -p "$APP_ROOT"
  mv "$REPO_ROOT" "$SRC_DIR"
  chown -R root:root "$SRC_DIR"   # root runs these scripts: nobody else may edit them
  exec bash "$SRC_DIR/deploy/host/install.sh" "${ARGS[@]}"
fi

if [ "$RESET_PW" = 0 ]; then
  say "checking the host before installing"
  bash "$HERE/check.sh" --stage preinstall --domain "$DOMAIN" || die "fix the [FAIL] lines above, then run install.sh again"
fi

if [ "$RESET_PW" = 1 ] && [ -L "$CURRENT" ] && [ -r "$ENV_FILE" ]; then
  : # fall through to the password step only
else
  say "installing system packages ($PKG)"
  if [ "$PKG" = "apt" ]; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq ca-certificates curl git gnupg iproute2 util-linux tar >/dev/null
  else
    dnf install -y -q ca-certificates curl git tar iproute util-linux shadow-utils >/dev/null
  fi
  if ! command -v node >/dev/null || ! version_ge "$NODE_MIN" "$(node -p 'process.versions.node')"; then
    say "installing Node.js 22"
    if [ "$PKG" = "apt" ]; then
      install -d -m 755 /etc/apt/keyrings
      curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
      echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
      apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
    else
      # AlmaLinux / Rocky / RHEL 8 and 9 ship Node 22 as a module stream.
      { dnf module reset -y -q nodejs && dnf module install -y -q nodejs:22/common; } >/dev/null 2>&1 \
        || dnf install -y -q nodejs >/dev/null
    fi
    hash -r
    version_ge "$NODE_MIN" "$(node -p 'process.versions.node')" || die "Node.js $(node -v 2>/dev/null) is older than $NODE_MIN; install Node 22 (https://nodejs.org/en/download) and run again"
    command -v npm >/dev/null || { [ "$PKG" = "dnf" ] && dnf install -y -q npm >/dev/null; }
  fi
  if [ -z "$(claude_bin)" ]; then
    say "installing Claude Code CLI $CLAUDE_CODE_VERSION"
    npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" >/dev/null
  fi
  if [ "$ADVISOR" = "codex" ] && [ -z "$(codex_bin)" ]; then
    say "installing Codex CLI $CODEX_VERSION"
    npm install -g --no-audit --no-fund "@openai/codex@$CODEX_VERSION" >/dev/null
  fi
  if [ "$PROXY" = "caddy" ] && ! command -v caddy >/dev/null; then
    say "installing Caddy (HTTPS with automatic Let's Encrypt certificates)"
    if [ "$PKG" = "apt" ]; then apt-get install -y -qq caddy >/dev/null; else dnf install -y -q epel-release >/dev/null 2>&1 || true; dnf install -y -q caddy >/dev/null; fi \
      || die "could not install caddy; see https://caddyserver.com/docs/install"
  fi
  if [ "$SETUP_FW" = 1 ]; then
    if [ "$PKG" = "apt" ]; then
      apt-get install -y -qq ufw >/dev/null
      # Every port sshd (or its socket unit) listens on, plus what sshd -T says; 22 if none found.
      ssh_ports="$( { ss -Hltnp 2>/dev/null | awk '/"sshd"/ {n=split($4,a,":"); print a[n]}'; systemctl show ssh.socket -p Listen --value 2>/dev/null | grep -oE '[0-9]+ \(Stream\)' | grep -oE '^[0-9]+'; sshd -T 2>/dev/null | awk '/^port / {print $2}'; } | sort -un | tr '\n' ' ' || true)"
      [ -n "${ssh_ports// /}" ] || ssh_ports=22
      say "firewall: allowing SSH ($ssh_ports), 80 and 443 only"
      for p in $ssh_ports; do ufw allow "$p/tcp" >/dev/null; done
      ufw allow 80/tcp >/dev/null
      ufw allow 443/tcp >/dev/null
      ufw default deny incoming >/dev/null
      ufw default allow outgoing >/dev/null
      ufw --force enable >/dev/null
    else
      dnf install -y -q firewalld >/dev/null && systemctl enable --now firewalld >/dev/null
      ssh_ports="$( { ss -Hltnp 2>/dev/null | awk '/"sshd"/ {n=split($4,a,":"); print a[n]}'; sshd -T 2>/dev/null | awk '/^port / {print $2}'; } | sort -un | tr '\n' ' ' || true)"
      [ -n "${ssh_ports// /}" ] || ssh_ports=22
      say "firewall: allowing SSH ($ssh_ports), 80 and 443 only"
      for p in $ssh_ports; do firewall-cmd -q --permanent --add-port="$p/tcp"; done
      firewall-cmd -q --permanent --add-service=http --add-service=https && firewall-cmd -q --reload
    fi
  fi

  say "creating users and folders"
  getent group "$SOCK_GROUP" >/dev/null || groupadd --system "$SOCK_GROUP"
  id "$SVC_USER" >/dev/null 2>&1 || useradd --system --user-group --home-dir "$STATE_DIR" --shell "$NOLOGIN" "$SVC_USER"
  id "$ADV_USER" >/dev/null 2>&1 || useradd --system --user-group --home-dir "$ADV_HOME" --shell "$NOLOGIN" "$ADV_USER"
  usermod -aG "$SOCK_GROUP" "$SVC_USER"
  install -d -m 700 -o "$SVC_USER" -g "$SVC_USER" "$STATE_DIR" "$DATA_DIR" "$SECRETS_DIR" \
    "$STATE_DIR/orchestrator-work" "$STATE_DIR/advisor-cwd" "$STATE_DIR/workspaces"
  install -d -m 700 -o "$ADV_USER" -g "$ADV_USER" "$ADV_HOME" "$ADV_HOME/work"
  chown -R root:root "$SRC_DIR"
  install -d -m 755 "$APP_ROOT" "$RELEASES_DIR"
  install -d -m 700 "$APP_ROOT/pre-update"
  if [ -z "$(ls -A "$DATA_DIR")" ]; then say "data folder is empty: Commander starts with no projects (no demo data)"; fi

  cat > "$DEPLOY_CONF.new" <<CONF
# Written by deploy/host/install.sh. update.sh and check.sh read it.
DOMAIN="$DOMAIN"
BRANCH="$BRANCH"
PROXY="$PROXY"
ADVISOR="$ADVISOR"
PORT="$PORT"
ACME_EMAIL="$ACME_EMAIL"
TLS_MODE="$TLS_MODE"
CONF
  install -d -m 755 "$ETC_DIR"
  mv -f "$DEPLOY_CONF.new" "$DEPLOY_CONF" && chmod 644 "$DEPLOY_CONF"

  if [ -L "$CURRENT" ] && [ "$(release_sha "$(readlink -f "$CURRENT")")" = "$(git -C "$SRC_DIR" rev-parse HEAD)" ]; then
    say "release for $(git -C "$SRC_DIR" rev-parse --short HEAD) is already built"
  else
    dir="$(build_release HEAD)" || die "the build failed (output above)"
    activate_release "$dir"
  fi
  write_system_files
fi

# Owner settings: created once, then only the keys this script owns are kept in line.
set_key() { # KEY VALUE (VALUE written as is)
  if grep -qE "^[[:space:]]*$1=" "$ENV_FILE"; then
    local tmp; tmp="$(mktemp)"
    awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="} $0 ~ "^[[:space:]]*"k"=" {print k"="v; next} {print}' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  fi
}
ask_password() {
  local p1 p2
  if [ "$PW_STDIN" = 1 ]; then
    IFS= read -r p1 || [ -n "$p1" ] || die "no password on stdin"
    [ "${#p1}" -ge 12 ] || die "the owner password needs 12+ characters"
    (cd "$CURRENT" && printf '%s' "$p1" | node --import tsx apps/server/src/cli/hash-password.ts)
    return
  fi
  [ -r /dev/tty ] || die "no terminal to ask for the owner password; run install.sh in an interactive SSH session"
  while :; do
    read -rsp "Owner password for '$OWNER' (12+ characters): " p1 </dev/tty; echo >/dev/tty
    [ "${#p1}" -ge 12 ] || { echo "Too short." >/dev/tty; continue; }
    read -rsp "Same password again: " p2 </dev/tty; echo >/dev/tty
    [ "$p1" = "$p2" ] && break
    echo "They differ, try again." >/dev/tty
  done
  (cd "$CURRENT" && printf '%s' "$p1" | node --import tsx apps/server/src/cli/hash-password.ts)
}
if [ ! -e "$ENV_FILE" ]; then
  say "creating $ENV_FILE"
  hash="$(ask_password)"
  umask 027
  cat > "$ENV_FILE" <<CONF
# Your Commander settings (created by install.sh; it and update.sh never overwrite it).
# Only hashes and switches here, never a token or password: tokens and API keys go in on
# the Accounts & Keys page and are stored encrypted in $SECRETS_DIR.
AICOMMANDER_OWNER_USERNAME=$OWNER
# scrypt hash of the owner password. New one: sudo bash $SRC_DIR/deploy/host/install.sh --reset-password
AICOMMANDER_OWNER_PASSWORD_HASH='$hash'
AICOMMANDER_ALLOWED_ORIGINS=https://$DOMAIN
# One reverse proxy (Caddy) in front.
AICOMMANDER_TRUST_PROXY=1
# Advisor for the relay: claude, codex or off (sign it in as the advisor user, see docs/DEPLOY-SERVER.md).
AICOMMANDER_ADVISOR=$ADVISOR
# GitHub writes (merge, comment, open PR) after your approval. Off until you set 1.
AICOMMANDER_GITHUB_WRITES=0
# Work mode (the orchestrator may edit files in a project's work location). Off until you set 1.
AICOMMANDER_ORCHESTRATOR_WRITES=0
CONF
  umask 022
elif [ "$RESET_PW" = 1 ]; then
  hash="$(ask_password)"
  set_key AICOMMANDER_OWNER_PASSWORD_HASH "'$hash'"
  say "owner password changed"
fi
set_key AICOMMANDER_ALLOWED_ORIGINS "https://$DOMAIN"
[ "$PROXY" != "none" ] && set_key AICOMMANDER_TRUST_PROXY 1
set_key AICOMMANDER_ADVISOR "$ADVISOR"
sed -i '/^[[:space:]]*AICOMMANDER_INSECURE_DEV_COOKIES=/d; /^[[:space:]]*AICOMMANDER_HOST=/d; /^[[:space:]]*AICOMMANDER_ALLOW_NON_LOOPBACK_BIND=/d' "$ENV_FILE"
chown "root:$SVC_USER" "$ENV_FILE" && chmod 640 "$ENV_FILE"

say "starting the services"
systemctl enable "$UNIT_ADV" "$UNIT_SVC" >/dev/null 2>&1
systemctl restart "$UNIT_ADV"
systemctl restart "$UNIT_SVC"
wait_healthy 60 || { journalctl -u "$UNIT_SVC" -n 40 --no-pager || true; die "Commander did not become healthy (log above)"; }
write_proxy_config
if [ "$PROXY" != "none" ]; then
  say "waiting for the HTTPS certificate for $DOMAIN"
  k=""; [ "$TLS_MODE" = "internal" ] && k="-k"
  for _ in $(seq 1 45); do curl -fsS $k --noproxy '*' --max-time 5 "https://$DOMAIN/api/health" >/dev/null 2>&1 && break; sleep 2; done
fi
prune_releases

say "checking everything"
if bash "$HERE/check.sh" --stage post --first-run; then
  cat <<DONE

${C_GRN}Commander is installed.${C_OFF}
  Open:      https://$DOMAIN   (sign in as '$(sed -n 's/^AICOMMANDER_OWNER_USERNAME=//p' "$ENV_FILE")')
  Update:    sudo bash $SRC_DIR/deploy/host/update.sh
  Check:     sudo bash $SRC_DIR/deploy/host/check.sh
  Logs:      journalctl -u $UNIT_SVC -f
DONE
else
  die "installed, but some checks fail (above). Fix them and run: sudo bash $HERE/check.sh"
fi
