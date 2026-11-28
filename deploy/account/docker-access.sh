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
# The account is the owner of this checkout. Safe to run again.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
ACCOUNT="${AIC_ACCOUNT:-$(stat -c %U "$ROOT")}"
say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (WHM > Terminal, or su -)"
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
  # A root-owned copy: root never runs a file the account can change.
  { echo "#!$PY -I"; tail -n +2 "$HERE/docker-helper.py"; } > "$HELPER.new"
  chown root:root "$HELPER.new"; chmod 755 "$HELPER.new"; mv -f "$HELPER.new" "$HELPER"
  if [ ! -f "$CONF" ]; then
    printf '# Containers Commander (%s) may reach for tmux. Written by docker-access.sh.\naccount %s\ndocker %s\n' "$ACCOUNT" "$ACCOUNT" "$DOCKER" > "$CONF"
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
    [ -f "$CONF" ] && sed -i "/^container $c\( \|$\)/d" "$CONF"
    say "$c is no longer allowed"; exit 0 ;;
esac

CONTAINER="$1"; CUSER="${2:-}"
echo "$CONTAINER" | grep -qE '^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$' || die "invalid container name: $CONTAINER"
[ -z "$CUSER" ] || echo "$CUSER" | grep -qE '^([a-z_][a-z0-9_-]{0,31}|[0-9]{1,10})$' || die "invalid user: $CUSER"
"$DOCKER" inspect -f '{{.State.Running}}' "$CONTAINER" >/dev/null 2>&1 || die "docker has no container named $CONTAINER"
install_helper
line="container $CONTAINER${CUSER:+ $CUSER}"
grep -qxF "$line" "$CONF" || echo "$line" >> "$CONF"
say "Commander ($ACCOUNT) may now reach tmux in $CONTAINER${CUSER:+ as $CUSER}."
echo "In Commander: Command Room > Direct > server icon > the $CONTAINER source > Access: Commander's docker helper."
if runuser -u "$ACCOUNT" -- "$PY" "$ROOT/apps/server/src/direct/docker-client.py" "$SOCK" ${CUSER:+-u "$CUSER"} "$CONTAINER" tmux list-sessions -F '#{session_name}' 2>&1 | sed 's/^/  tmux: /'; then :; fi
