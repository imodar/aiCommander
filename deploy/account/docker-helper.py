#!/usr/bin/python3 -I
"""aiCommander docker helper: lets Commander reach tmux inside chosen containers without sudo.

Commander runs under systemd with NoNewPrivileges, so sudo cannot work there. This helper
runs as root, one process per connection (a systemd socket unit with Accept=yes), and does
exactly one thing: `docker exec [-it] [-u USER] CONTAINER tmux <one allowed command>` for a
container listed in its root-owned config. Nothing the caller sends is run by a shell.

Installed by deploy/account/docker-access.sh (as root) into /usr/local/libexec, never run
from the account's own folders. Standard library only; Python 3.6 compatible.

usage: docker-helper.py CONFIG          (stdin = the accepted connection)

CONFIG (root-owned, not writable by others):
    account modarai
    docker /usr/bin/docker
    container lane1            # any user inside the container
    container lane2 dev        # only as user "dev"

Wire format, both ways: 1 byte type, 4 bytes big-endian length, payload.
  client -> helper: H header (JSON), I stdin bytes, C stdin closed, R "rows cols"
Allowed tmux commands: list-sessions -F, attach-session [-r] -t =NAME, set-buffer/paste-buffer/
send-keys Enter/delete-buffer (achan-* buffers), capture-pane -p -J (last 1-200 lines),
new-window -c DIR with the exact agent-channel connect line or the exact auto-memory-off line,
show-options -gv / set-option -gu @achan-ok and @achan-mem; for the owner's Start and Restart
buttons: a hidden achan-sid window with the exact session-id line, show-options -v / set-option -u
@achan-sid on that session, and respawn-pane -k / new-session -d with the exact Claude Code start line.
  helper -> client: O stdout, E stderr, X exit code (ASCII), F refusal message
"""
import errno
import fcntl
import json
import os
import pty
import pwd
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import termios

NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
CONTAINER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
USER = re.compile(r"^([a-z_][a-z0-9_-]{0,31}|[0-9]{1,10})$")
BUFFER = re.compile(r"^achan-[0-9a-f]{12}$")
CHANNEL_URL = r"https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?/agent-channel/mcp"
CHANNEL_TOKEN = r"acht_[A-Za-z0-9_-]{43}"
WORKDIR = re.compile(r"^/[A-Za-z0-9._/@+-]{0,500}$")
MAX_FRAME = 1024 * 1024
# The one list format Commander uses (apps/server/src/direct/tmux.ts LIST_FORMAT). Formats can run
# commands (#(...)), so no other format is accepted.
LIST_FORMAT = "\t".join(["#{session_name}", "#{session_attached}", "#{session_created}", "#{pane_current_command}", "#{pane_current_path}"])


def connect_command(url, token, config=".claude"):
    """The one shell line Commander may run in a session's container: connect it to the agent channel
    (in the session's account folder, where local scope is kept)."""
    return (
        'PATH="$HOME/.local/bin:$PATH"; '  # docker exec has docker's default PATH; the native installer puts claude in ~/.local/bin
        + ("" if config == ".claude" else 'export CLAUDE_CONFIG_DIR="$HOME/%s"; ' % config)
        + "claude mcp remove --scope local commander >/dev/null 2>&1; "
        "claude mcp add --scope local --transport http commander %s --header 'Authorization: Bearer %s' >/dev/null 2>&1; "
        "tmux set-option -g @achan-ok $?" % (url, token)
    )


CONNECT = re.compile(
    r"^PATH=\"\$HOME/\.local/bin:\$PATH\"; (?:export CLAUDE_CONFIG_DIR=\"\$HOME/(\.claude[A-Za-z0-9._-]{0,40})\"; )?claude mcp remove --scope local commander >/dev/null 2>&1; claude mcp add --scope local --transport http commander (%s) --header 'Authorization: Bearer (%s)' >/dev/null 2>&1; tmux set-option -g @achan-ok \$\?$"
    % (CHANNEL_URL, CHANNEL_TOKEN)
)
# Turns Claude Code's own auto-memory off in the session's folder (.claude/settings.local.json), so the
# project memory lives in Commander. Exactly MEMORY_COMMAND in apps/server/src/direct/service.ts.
MEMORY_COMMAND = r"""f=.claude/settings.local.json; m=1; if [ ! -L .claude ] && [ ! -L "$f" ] && mkdir -p .claude; then if [ ! -s "$f" ]; then printf '{\n  "autoMemoryEnabled": false\n}\n' > "$f" && m=0; elif grep -q '"autoMemoryEnabled": *false' "$f"; then m=0; elif command -v python3 >/dev/null 2>&1; then python3 -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["autoMemoryEnabled"]=False; open(p,"w").write(json.dumps(d,indent=2)+"\n")' "$f" && m=0; fi; if [ $m = 0 ] && x=$(git rev-parse --git-path info/exclude 2>/dev/null); then git check-ignore -q "$f" || echo /.claude/settings.local.json >> "$x"; fi; fi; tmux set-option -g @achan-mem $m"""
# Copies the session's existing Claude Code memory into one tmux buffer for Commander to read.
# Exactly IMPORT_COMMAND in apps/server/src/direct/service.ts.
IMPORT_COMMAND = r'''s=$(pwd -P | sed 's/[^A-Za-z0-9]/-/g'); o=$(mktemp) || exit 1; for f in "$HOME"/.claude*/projects/"$s"*/memory/*.md "$HOME"/.claude*/CLAUDE.md "$HOME"/.claude*/agents/*.md; do if [ -f "$f" ] && [ ! -L "$f" ]; then printf '\n=== %s ===\n' "${f#"$HOME"/}" >> "$o"; head -c 65536 "$f" >> "$o"; fi; done; if [ -s "$o" ]; then head -c 120000 "$o" > "$o.c" && tmux load-buffer -b achan-00000000cafe "$o.c"; r=$?; else r=2; fi; rm -f "$o" "$o.c"; tmux set-option -g @achan-imp $r'''
IMPORT_BUFFER = "achan-00000000cafe"
NATIVE_ID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
CONFIG_SUFFIX = r"\.claude[A-Za-z0-9._-]{0,40}"


def sid_command(name):
    """Finds which Claude Code conversation runs in a session (reads ~/.claude*/sessions/<pid>.json only).
    Exactly sidCommand in apps/server/src/direct/tmux.ts."""
    return "; ".join([
        "t=$(tmux display-message -p -t '=%s:' '#{pane_pid}'); r=none" % name,
        """for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; q=${f##*/}; q=${q%.json}; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do if [ "$q" = "$t" ]; then s=$(sed -n 's/.*"sessionId": *"\\([0-9a-f-]\\{36\\}\\)".*/\\1/p' "$f" | head -n 1); c=${f%/sessions/*}; [ -n "$s" ] && r="$s ${c##*/}"; break 2; fi; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; done""",
        "tmux set-option -t '=%s:' @achan-sid \"$r\"" % name,
    ])


def run_command(resume_id=None, config=".claude", mode="new", move_from=None):
    """Claude Code continuing a conversation (optionally first copying its file from another account
    folder), then a shell; "signin" ends with Claude Code. Exactly runCommand in apps/server/src/direct/tmux.ts."""
    move = ""
    if resume_id:
        claude = "claude --resume %s" % resume_id
        if move_from is not None:
            move = (
                'for f in "$HOME/%(f)s"/projects/*/%(i)s.jsonl; do [ -f "$f" ] || continue; p=${f%%/*}; p=${p##*/}; '
                'mkdir -p "$HOME/%(t)s/projects/$p" && cp -p "$f" "$HOME/%(t)s/projects/$p/"; '
                '[ ! -d "${f%%.jsonl}" ] || cp -Rp "${f%%.jsonl}" "$HOME/%(t)s/projects/$p/"; done; '
            ) % {"f": move_from, "i": resume_id, "t": config}
    else:
        claude = "claude --continue" if mode == "continue" else "claude"
    env = "" if config == ".claude" else 'CLAUDE_CONFIG_DIR="$HOME/%s" ' % config
    tail = "" if mode == "signin" else '; exec "${SHELL:-/bin/sh}"'
    return 'PATH="$HOME/.local/bin:$PATH"; %s%s%s%s' % (move, env, claude, tail)


RUN = re.compile(
    r'^PATH="\$HOME/\.local/bin:\$PATH"; '
    r'(?:for f in "\$HOME/(%(c)s)"/projects/\*/(%(i)s)\.jsonl; do .*? done; )?'
    r'(?:CLAUDE_CONFIG_DIR="\$HOME/(%(c)s)" )?claude(?: --resume (%(i)s)| (--continue))?(; exec "\$\{SHELL:-/bin/sh\}")?$'
    % {"c": CONFIG_SUFFIX, "i": NATIVE_ID}
)


def run_ok(cmd, signin=None):
    """Only the exact start line Commander builds for a native session. signin: the account folder a
    sign-in session may use (its line ends with Claude Code, no shell)."""
    m = RUN.match(cmd)
    if not m:
        return False
    move_from, move_id, config, resume_id, cont, tail = m.groups()
    config = config or ".claude"
    if signin is not None:
        return config == signin and not resume_id and not cont and not move_from and cmd == run_command(config=config, mode="signin")
    if not tail:
        return False
    if resume_id:
        if move_from is not None and (move_id != resume_id or move_from == config):
            return False
        return cmd == run_command(resume_id, config, move_from=move_from)
    return not move_from and cmd == run_command(config=config, mode="continue" if cont else "new")


ACCOUNTS_BUFFER = "achan-00000000acc0"
# Lists the Claude account folders of the container user (name, signed in or not, email). Never reads
# the sign-in itself. Exactly ACCOUNTS_COMMAND in apps/server/src/direct/tmux.ts.
ACCOUNTS_COMMAND = 'o=$(mktemp) || exit 1; echo accounts > "$o"; for d in "$HOME"/.claude "$HOME"/.claude-*; do if [ -d "$d" ] && [ ! -L "$d" ]; then s=${d##*/}; j="$d/.claude.json"; [ "$s" = .claude ] && j="$HOME/.claude.json"; e=$(sed -n \'s/.*"emailAddress": *"\\([^" ]*\\)".*/\\1/p\' "$j" 2>/dev/null | head -n 1); c=0; [ -f "$d/.credentials.json" ] && c=1; echo "$s $c ${e:--}" >> "$o"; fi; done; tmux load-buffer -b achan-00000000acc0 "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-acc $r'


TERM = "xterm-256color"
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"}


def read_config(path):
    st = os.stat(path)
    if st.st_uid != 0 or st.st_mode & 0o022:
        raise SystemExit("config must be owned by root and not writable by others")
    cfg = {"account": None, "docker": "/usr/bin/docker", "containers": {}, "channels": set()}
    with open(path) as f:
        for raw in f:
            line = raw.split("#", 1)[0].split()
            if not line:
                continue
            if line[0] == "account" and len(line) == 2:
                cfg["account"] = line[1]
            elif line[0] == "docker" and len(line) == 2 and line[1].startswith("/"):
                cfg["docker"] = line[1]
            elif line[0] == "channel" and len(line) == 2 and re.match("^%s$" % CHANNEL_URL, line[1]):
                cfg["channels"].add(line[1])
            elif line[0] == "container" and len(line) in (2, 3) and CONTAINER.match(line[1]):
                cfg["containers"].setdefault(line[1], set()).add(line[2] if len(line) == 3 else "*")
    return cfg


def target(t, colon):
    """tmux -t value as Commander builds it: "=name" (attach) or "=name:" (a pane)."""
    if not t.startswith("="):
        return False
    name = t[1:]
    if colon:
        if not name.endswith(":"):
            return False
        name = name[:-1]
    return bool(NAME.match(name))


def tmux_command(args, channels=frozenset()):
    """The tmux subcommand when args is one of the command lines Commander builds, else None."""
    a = list(args)
    if a[:1] == ["-u"]:
        a = a[1:]  # UTF-8 client: docker exec passes no LANG, so tmux would turn tabs and Unicode into "_"
    if a[:1] == ["-L"]:
        if len(a) < 2 or not NAME.match(a[1]):
            return None
        a = a[2:]
    if not a:
        return None
    cmd, rest = a[0], a[1:]
    ok = False
    if cmd == "list-sessions":
        ok = rest == ["-F", LIST_FORMAT]
    elif cmd == "attach-session":
        r = rest[1:] if rest[:1] == ["-r"] else rest
        ok = len(r) == 2 and r[0] == "-t" and target(r[1], False)
    elif cmd == "set-buffer":
        # "--" so the text is never read as options; a trailing ";" would end the tmux command.
        ok = len(rest) == 4 and rest[0] == "-b" and bool(BUFFER.match(rest[1])) and rest[2] == "--" and len(rest[3]) <= 70000 and not rest[3].endswith(";")
    elif cmd == "paste-buffer":
        ok = len(rest) == 6 and rest[:3] == ["-p", "-d", "-b"] and bool(BUFFER.match(rest[3])) and rest[4] == "-t" and target(rest[5], True)
    elif cmd == "send-keys":
        ok = len(rest) == 3 and rest[0] == "-t" and target(rest[1], True) and rest[2] == "Enter"
    elif cmd == "delete-buffer":
        ok = len(rest) == 2 and rest[0] == "-b" and bool(BUFFER.match(rest[1]))
    elif cmd == "capture-pane":
        # Read-only preview of the last lines of a session.
        ok = len(rest) == 6 and rest[:3] == ["-p", "-J", "-t"] and target(rest[3], True) and rest[4] == "-S" and bool(re.match(r"^-([1-9][0-9]?|1[0-9][0-9]|200)$", rest[5]))
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-import"]:
        # Copy the session's existing memory into Commander's buffer: only this exact, fixed line.
        ok = len(rest) == 8 and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and rest[5] == "-t" and target(rest[6], True) and rest[7] == IMPORT_COMMAND
    elif cmd == "show-buffer":
        ok = rest in (["-b", IMPORT_BUFFER], ["-b", ACCOUNTS_BUFFER])
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-memory"]:
        # Auto-memory off in the session's folder: only this exact, fixed line, never free text.
        ok = len(rest) == 8 and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and rest[5] == "-t" and target(rest[6], True) and rest[7] == MEMORY_COMMAND
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-sid"]:
        # Which conversation runs in the session: only this exact, fixed line for that same session.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] == sid_command(rest[4][1:-1])
    elif cmd == "respawn-pane":
        # Restart (owner's Restart button): the session's pane runs Claude Code again, continuing its conversation.
        ok = len(rest) == 6 and rest[:2] == ["-k", "-t"] and target(rest[2], True) and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and run_ok(rest[5])
    elif cmd == "new-session":
        # Start a stopped session again (owner's Start button), under its own name and folder.
        signin = rest[2][len("signin-"):] if len(rest) == 6 and rest[2].startswith("signin-") else None
        if signin is not None and not re.match(r"^[a-z0-9]{1,20}$", signin):
            return None
        ok = (
            len(rest) == 6 and rest[:2] == ["-d", "-s"] and bool(NAME.match(rest[2])) and rest[3] == "-c" and bool(WORKDIR.match(rest[4]))
            and run_ok(rest[5], None if signin is None else ".claude-" + signin)
        )
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-accounts"]:
        # Which Claude accounts are signed in there: only this exact, fixed line.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] == ACCOUNTS_COMMAND
    elif cmd == "new-window":
        # Connect the session's Claude Code to the agent channel (local scope, in the session's own
        # folder): only this exact line, rebuilt from the validated URL and token, never free text.
        m = CONNECT.match(rest[7]) if len(rest) == 8 else None
        ok = (
            bool(m)
            and rest[:3] == ["-d", "-n", "achan-connect"]
            and rest[3] == "-c" and bool(WORKDIR.match(rest[4]))
            and rest[5] == "-t" and target(rest[6], True)
            and m.group(2) in channels  # only Commander's own address, from the root-owned config
            and rest[7] == connect_command(m.group(2), m.group(3), m.group(1) or ".claude")
        )
    elif cmd == "show-options" and rest[:2] == ["-v", "-t"]:
        ok = len(rest) == 4 and target(rest[2], True) and rest[3] == "@achan-sid"
    elif cmd == "set-option" and rest[:2] == ["-u", "-t"]:
        ok = len(rest) == 4 and target(rest[2], True) and rest[3] == "@achan-sid"
    elif cmd == "show-options":
        ok = rest in (["-gv", "@achan-ok"], ["-gv", "@achan-mem"], ["-gv", "@achan-imp"], ["-gv", "@achan-acc"])
    elif cmd == "set-option":
        ok = rest in (["-gu", "@achan-ok"], ["-gu", "@achan-mem"], ["-gu", "@achan-imp"], ["-gu", "@achan-acc"])
    return cmd if ok else None


class Conn(object):
    def __init__(self, sock):
        self.sock = sock
        self.buf = b""
        self.frames = []

    def send(self, kind, payload=b""):
        if isinstance(payload, str):
            payload = payload.encode("utf-8", "replace")
        self.sock.sendall(kind.encode() + struct.pack(">I", len(payload)) + payload)

    def feed(self):
        """Reads once; returns the complete frames received, or None when the client is gone."""
        data = self.sock.recv(65536)
        if not data:
            return None
        self.buf += data
        out = []
        while len(self.buf) >= 5:
            n = struct.unpack(">I", self.buf[1:5])[0]
            if n > MAX_FRAME:
                raise ValueError("frame too large")
            if len(self.buf) < 5 + n:
                break
            out.append((self.buf[:1].decode("ascii", "replace"), self.buf[5:5 + n]))
            self.buf = self.buf[5 + n:]
        return out

    def header(self):
        while not self.frames:
            got = self.feed()
            if got is None:
                return None
            self.frames.extend(got)
        kind, body = self.frames.pop(0)
        return json.loads(body.decode("utf-8")) if kind == "H" else None


def set_size(fd, rows, cols):
    rows = max(2, min(int(rows), 500))
    cols = max(10, min(int(cols), 1000))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def run_tty(conn, argv, rows, cols):
    pid, master = pty.fork()
    if pid == 0:
        env = dict(ENV)
        env["TERM"] = TERM
        try:
            os.execve(argv[0], argv, env)
        finally:
            os._exit(127)
    set_size(master, rows, cols)

    def apply(frames):
        for kind, body in frames:
            if kind == "I":
                os.write(master, body)
            elif kind == "R":
                parts = body.split()
                if len(parts) == 2:
                    set_size(master, parts[0], parts[1])
            elif kind == "C":
                os.kill(pid, signal.SIGHUP)

    try:
        apply(conn.frames)
        conn.frames = []
        while True:
            r, _, _ = select.select([conn.sock, master], [], [], 1.0)
            if master in r:
                try:
                    data = os.read(master, 65536)
                except OSError as e:
                    if e.errno != errno.EIO:
                        raise
                    data = b""
                if not data:
                    break
                conn.send("O", data)
            if conn.sock in r:
                frames = conn.feed()
                if frames is None:
                    break  # the client went away: detach (tmux keeps the session)
                apply(frames)
    finally:
        try:
            os.kill(pid, signal.SIGHUP)
        except OSError:
            pass
        status = 0
        for _ in range(50):  # up to 5 s, then SIGKILL
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                break
            select.select([], [], [], 0.1)
        else:
            os.kill(pid, signal.SIGKILL)
            _, status = os.waitpid(pid, 0)
    return os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)


def run_plain(conn, argv):
    p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=ENV)
    p.stdin.close()  # Commander's commands for this path read nothing
    streams = {p.stdout.fileno(): "O", p.stderr.fileno(): "E"}
    while streams:
        r, _, _ = select.select(list(streams) + [conn.sock], [], [], 30.0)
        if not r:
            p.kill()
            break
        if conn.sock in r and conn.feed() is None:
            p.kill()
            break
        for fd in [x for x in r if x in streams]:
            data = os.read(fd, 65536)
            if data:
                conn.send(streams[fd], data)
            else:
                del streams[fd]
    return p.wait()


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("usage: docker-helper.py CONFIG\n")
        return 2
    cfg = read_config(sys.argv[1])
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM, 0, fileno=0)
    conn = Conn(sock)
    # Only the Commander account may use it (the socket file is also 0660, group = that account).
    _, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    try:
        allowed = pwd.getpwnam(cfg["account"]).pw_uid if cfg["account"] else None
    except KeyError:
        allowed = None
    if allowed is None or uid != allowed:
        conn.send("F", "this helper serves only the Commander account")
        return 1
    sock.settimeout(10)  # a connection that never sends its request does not linger
    try:
        h = conn.header()
    except (ValueError, UnicodeDecodeError, socket.timeout):
        h = None
    sock.settimeout(None)
    if not isinstance(h, dict):
        conn.send("F", "bad request")
        return 1
    container, user, tty, args = h.get("container"), h.get("user"), bool(h.get("tty")), h.get("args")
    users = cfg["containers"].get(container) if isinstance(container, str) else None
    if not users:
        conn.send("F", "container %s is not allowed: as root, run deploy/account/docker-access.sh %s" % (container, container))
        return 1
    if user is not None and (not isinstance(user, str) or not USER.match(user)):
        conn.send("F", "invalid user")
        return 1
    if "*" not in users and (user or "") not in users:
        conn.send("F", "user %s is not allowed in %s" % (user or "(default)", container))
        return 1
    cmd = tmux_command(args, cfg["channels"]) if isinstance(args, list) and all(isinstance(a, str) for a in args) else None
    if cmd is None or tty != (cmd == "attach-session"):
        conn.send("F", "only Commander's own tmux commands are allowed")
        return 1
    argv = [cfg["docker"], "exec"] + (["-it"] if tty else []) + (["-u", user] if user else []) + (["-e", "TERM=" + TERM] if tty else []) + [container, "tmux"] + args
    try:
        rows, cols = int(h.get("rows", 24)), int(h.get("cols", 80))
    except (TypeError, ValueError):
        conn.send("F", "bad size")
        return 1
    # Audit line in the journal: what ran, never message text or tokens.
    sys.stderr.write("uid=%d container=%s user=%s tmux %s\n" % (uid, container, user or "-", cmd))
    sys.stderr.flush()
    code = run_tty(conn, argv, rows, cols) if tty else run_plain(conn, argv)
    try:
        conn.send("X", str(code))
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (BrokenPipeError, ConnectionResetError):
        sys.exit(0)
