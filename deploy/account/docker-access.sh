#!/usr/bin/env bash
# Let Commander reach tmux inside a container (Direct mode: orch, tl, ...) without sudo.
#
# Commander's systemd unit runs with NoNewPrivileges, so sudo cannot work from it ("effective
# uid is not 0"). This installs a small root helper instead, reached over a Unix socket that
# only the Commander account can use. The helper runs exactly
#   docker exec [-it] [-u USER] CONTAINER tmux <one of Commander's own tmux commands>
# for the containers listed here, nothing else. Run as root:
#
#   bash ~modarai/aicommander/src/deploy/account/docker-access.sh lane1 [USER]   allow a container
#   bash .../docker-access.sh --remove lane1                                       stop allowing it
#   bash .../docker-access.sh --refresh                                            reinstall the helper after an update
#   bash .../docker-access.sh --status
#
# Options: --channel URL   Commander's agent-channel address (default https://<domain>/agent-channel/mcp)
#          --yes           do not ask before installing the helper (it shows its sha256 and diff first)
#
# Allowing a container lets Commander type into the tmux sessions there, which means running code
# as that container user (the same as the sudoers rule it replaces). Prefer a non-root USER.
# The account is the owner of this checkout. Safe to run again.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
ACCOUNT="${AIC_ACCOUNT:-$(stat -c %U "$ROOT")}"
say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (WHM > Terminal, or su -)"
case "$HERE" in *[[:space:]]*|*[[:cntrl:]]*) die "unexpected characters in $HERE" ;; esac
YES=0; CHANNEL=""; ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1; shift ;;
    --channel) CHANNEL="${2:?}"; shift 2 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
set -- "${ARGS[@]+"${ARGS[@]}"}"
[ "$ACCOUNT" != root ] || die "$ROOT belongs to root; run the copy inside the Commander account"
getent passwd "$ACCOUNT" >/dev/null || die "no such user: $ACCOUNT"
GROUP="$(id -gn "$ACCOUNT")"
DOCKER="${AICOMMANDER_DOCKER:-$(command -v docker || echo /usr/bin/docker)}"
PY="$( [ -x /usr/libexec/platform-python ] && echo /usr/libexec/platform-python || command -v python3 || true)"
[ -n "$PY" ] || die "python3 is needed (dnf install -y python3)"

HELPER=/usr/local/libexec/aicommander-docker-helper
CONF="/etc/aicommander/docker-$ACCOUNT.conf"
SOCK="/run/aicommander-docker-$ACCOUNT.sock"
UNIT="aicommander-docker-$ACCOUNT"

install_helper() {
  install -d -o root -g root -m 755 /usr/local/libexec /etc/aicommander
  # Root runs a root-owned COPY, so later changes in the account's folder change nothing. The source
  # is in the account's checkout, though: look at what is about to be installed.
  tmp="$(mktemp)"
  { echo "#!$PY -I"; tail -n +2 "$HERE/docker-helper.py"; } > "$tmp"
  if [ -f "$HELPER" ] && cmp -s "$tmp" "$HELPER"; then rm -f "$tmp"
  else
    echo "Helper to install as root: sha256 $(sha256sum "$tmp" | cut -c1-64)"
    if [ -f "$HELPER" ]; then diff -u "$HELPER" "$tmp" | head -n 200 || true; else echo "(new install; source: $HERE/docker-helper.py)"; fi
    if [ "$YES" != 1 ]; then
      [ -t 0 ] || { rm -f "$tmp"; die "review the helper above, then run again with --yes"; }
      read -r -p "Install it? Type yes: " ans; [ "$ans" = yes ] || { rm -f "$tmp"; die "nothing installed"; }
    fi
    chown root:root "$tmp"; chmod 755 "$tmp"; mv -f "$tmp" "$HELPER"
  fi
  if [ ! -f "$CONF" ]; then
    printf '# Containers Commander (%s) may reach for tmux. Written by docker-access.sh.\naccount %s\ndocker %s\n' "$ACCOUNT" "$ACCOUNT" "$DOCKER" > "$CONF"
  fi
  # The one agent-channel address the helper lets Commander connect sessions to.
  if [ -z "$CHANNEL" ]; then
    dom="$(sed -n 's/^DOMAIN=//p' "$ROOT/../etc/deploy.conf" 2>/dev/null | tr -d "\"' " | head -n1)"
    [ -n "$dom" ] && CHANNEL="https://$dom/agent-channel/mcp"
  fi
  if [ -n "$CHANNEL" ]; then
    echo "$CHANNEL" | grep -qE '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/agent-channel/mcp$' || die "--channel must look like https://ai.example.com/agent-channel/mcp"
    grep -v '^channel ' "$CONF" > "$CONF.new" || true
    echo "channel $CHANNEL" >> "$CONF.new"; mv -f "$CONF.new" "$CONF"
  fi
  chown root:root "$CONF"; chmod 644 "$CONF"
  cat > "/etc/systemd/system/$UNIT.socket" <<EOF
# Written by $HERE/docker-access.sh: Commander's docker helper socket (only $ACCOUNT may connect).
[Unit]
Description=aiCommander docker helper socket ($ACCOUNT)

[Socket]
ListenStream=$SOCK
SocketUser=root
SocketGroup=$GROUP
SocketMode=0660
Accept=yes
MaxConnections=32

[Install]
WantedBy=sockets.target
EOF
  cat > "/etc/systemd/system/$UNIT@.service" <<EOF
# Written by $HERE/docker-access.sh. One process per connection; see $HELPER.
[Unit]
Description=aiCommander docker helper ($ACCOUNT)

[Service]
ExecStart=$HELPER $CONF
StandardInput=socket
StandardOutput=journal
StandardError=journal
User=root
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=read-only
ProtectSystem=full
ProtectKernelTunables=yes
ProtectKernelModules=yes
RestrictAddressFamilies=AF_UNIX
TasksMax=64
MemoryMax=256M
RuntimeMaxSec=12h
EOF
  chmod 644 "/etc/systemd/system/$UNIT.socket" "/etc/systemd/system/$UNIT@.service"
  systemctl daemon-reload
  systemctl enable --now "$UNIT.socket" >/dev/null
}

case "${1:-}" in
  ""|-h|--help) sed -n '2,15p' "$0"; exit 0 ;;
  --status)
    systemctl is-active "$UNIT.socket" 2>/dev/null || true
    [ -f "$CONF" ] && grep '^container' "$CONF" || echo "no containers allowed yet"
    exit 0 ;;
  --refresh) install_helper; say "helper reinstalled for $ACCOUNT"; exit 0 ;;
  --remove)
    c="${2:?container}"
    echo "$c" | grep -qE '^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$' || die "invalid container name: $c"
    [ -f "$CONF" ] && { awk -v c="$c" '!($1 == "container" && $2 == c)' "$CONF" > "$CONF.new"; mv -f "$CONF.new" "$CONF"; chown root:root "$CONF"; chmod 644 "$CONF"; }
    say "$c is no longer allowed"; exit 0 ;;
esac

CONTAINER="$1"; CUSER="${2:-}"
echo "$CONTAINER" | grep -qE '^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$' || die "invalid container name: $CONTAINER"
[ -z "$CUSER" ] || echo "$CUSER" | grep -qE '^([a-z_][a-z0-9_-]{0,31}|[0-9]{1,10})$' || die "invalid user: $CUSER"
"$DOCKER" inspect -f '{{.State.Running}}' "$CONTAINER" >/dev/null 2>&1 || die "docker has no container named $CONTAINER"
# Typing into a session runs code as its container user; say plainly when that reaches further.
priv="$("$DOCKER" inspect -f '{{.HostConfig.Privileged}}' "$CONTAINER" 2>/dev/null || true)"
mounts="$("$DOCKER" inspect -f '{{range .Mounts}}{{.Source}} {{end}}' "$CONTAINER" 2>/dev/null || true)"
[ "$priv" = true ] && echo "WARNING: $CONTAINER is privileged: code run in it can reach this host."
case " $mounts " in *docker.sock*|*" / "*) echo "WARNING: $CONTAINER mounts the docker socket or /: code run in it can reach this host." ;; esac
[ -z "$CUSER" ] && echo "Note: no USER given, so any user in $CONTAINER is allowed (including root). Give the user that runs tmux there to narrow it."
install_helper
# This container's line is replaced, so allowing it for one user also narrows an earlier "any user".
awk -v c="$CONTAINER" '!($1 == "container" && $2 == c)' "$CONF" > "$CONF.new"
echo "container $CONTAINER${CUSER:+ $CUSER}" >> "$CONF.new"
mv -f "$CONF.new" "$CONF"; chown root:root "$CONF"; chmod 644 "$CONF"
say "Commander ($ACCOUNT) may now reach tmux in $CONTAINER${CUSER:+ as $CUSER}."
echo "In Commander: Command Room > Direct > server icon > the $CONTAINER source > Access: Commander's docker helper."
echo "Test from Commander's side: open the Direct panel and refresh; the $CONTAINER sessions should be listed."
