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
send-keys Enter or one answer key/delete-buffer (achan-* buffers), capture-pane [-e] -p -J (last 1-200 lines),
new-window -c DIR with the exact agent-channel connect line or the exact auto-memory-off line,
show-options -gv / set-option -gu @achan-ok and @achan-mem; for the owner's Start and Restart
buttons: a hidden achan-sid window with the exact session-id line, show-options -v / set-option -u
@achan-sid on that session, and respawn-pane -k / new-session -d with the exact Claude Code start line.
  helper -> client: O stdout, E stderr, X exit code (ASCII), F refusal message
"""
import errno
import hashlib
import hmac
import base64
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


def hook_token(token):
    """Exactly hookToken in apps/server/src/direct/tmux.ts: valid only for Commander's hooks, never as the channel token."""
    key = hashlib.sha256(token.encode()).hexdigest().encode()
    mac = hmac.new(key, b"aicommander-hook-v1", hashlib.sha256).digest()
    return "achk_" + base64.urlsafe_b64encode(mac).decode().rstrip("=")


def connect_command(token, config, name):
    """The one shell line Commander may run in a session's container for its Agent Channel: remove any shared
    "commander" setting from the folder's local scope, and write the session's own 0600 token file in its account
    folder (read by its --mcp-config and its hooks). Exactly installChannel in apps/server/src/direct/service.ts."""
    return (
        'PATH="$HOME/.local/bin:$PATH"; '  # docker exec has docker's default PATH; the native installer puts claude in ~/.local/bin
        + ("" if config == ".claude" else 'export CLAUDE_CONFIG_DIR="$HOME/%s"; ' % config)
        + "claude mcp remove --scope local commander >/dev/null 2>&1; "
        + "(umask 077; mkdir -p \"$HOME/%s\" && printf '%%s' '%s' > \"%s\") 2>/dev/null; tmux set-option -g @achan-ok $?" % (config, token, token_file_path(config, name))
    )


def token_file_path(config, name):
    """Exactly tokenFile in apps/server/src/direct/tmux.ts."""
    return "$HOME/%s/commander-channel-%s.token" % (config, name)


CONNECT = re.compile(
    r"^PATH=\"\$HOME/\.local/bin:\$PATH\"; (?:export CLAUDE_CONFIG_DIR=\"\$HOME/(\.claude[A-Za-z0-9._-]{0,40})\"; )?claude mcp remove --scope local commander >/dev/null 2>&1; \(umask 077; mkdir -p \"\$HOME/[^\"]*\" && printf '%%s' '(%s)' > \"\$HOME/[^\"]*/commander-channel-([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.token\"\) 2>/dev/null; tmux set-option -g @achan-ok \$\?$"
    % CHANNEL_TOKEN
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


AUTH_ENV_SCRUB = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]


def account_env(config):
    """env arguments selecting exactly one account folder. Exactly accountEnv in apps/server/src/direct/tmux.ts."""
    return "env %s %s" % (" ".join("-u " + v for v in AUTH_ENV_SCRUB), "-u CLAUDE_CONFIG_DIR" if config == ".claude" else 'CLAUDE_CONFIG_DIR="$HOME/%s"' % config)


TOOLS = r"^[A-Za-z0-9_*():.,/ @-]{1,2000}$"
MODEL = r"^[A-Za-z0-9._\[\]-]{1,80}$"
# Launch flags a restart may carry over (approved launch profile). Exactly LAUNCH_FLAGS in tmux.ts.
LAUNCH_FLAGS = {
    "--model": MODEL,
    "--fallback-model": MODEL,
    "--effort": r"^(low|medium|high|xhigh|max)$",
    "--permission-mode": r"^(default|acceptEdits|plan|auto|dontAsk|bypassPermissions|manual)$",
    "--allowedTools": TOOLS,
    "--allowed-tools": TOOLS,
    "--disallowedTools": TOOLS,
    "--disallowed-tools": TOOLS,
    "--add-dir": r"^/[A-Za-z0-9._/@+-]{0,500}$",
    "--dangerously-skip-permissions": None,
    "--agent": r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$",
    "--name": r"^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$",
}


def valid_flags(flags):
    if len(flags) > 20:
        return False
    for f in flags:
        if f[0] not in LAUNCH_FLAGS:
            return False
        rule = LAUNCH_FLAGS[f[0]]
        if rule is None:
            if len(f) != 1:
                return False
        elif len(f) != 2 or not re.match(rule, f[1]):
            return False
    return True


HOOK_TOKEN_ENV = "COMMANDER_CHANNEL_TOKEN"
NATIVE_HOOK_EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Notification", "SubagentStart", "SubagentStop", "PermissionRequest"]


def bearer_from(path):
    return '$(cat "%s" 2>/dev/null)' % path


def channel_mcp_config(url, config, name):
    """Exactly channelMcpConfig in apps/server/src/direct/tmux.ts: the session's own "commander" server, its
    bearer read from its token file by Claude Code's headersHelper (no secret on the line)."""
    helper = 'printf "{\\"Authorization\\":\\"Bearer %s\\"}" "' + bearer_from(token_file_path(config, name)) + '"'
    return json.dumps({"mcpServers": {"commander": {"type": "http", "url": url, "headersHelper": helper}}}, separators=(",", ":"))


def native_hooks_settings(url, config, name):
    """Exactly nativeHooksSettings in apps/server/src/direct/tmux.ts: a command hook (outside Claude Code's sandbox)
    posting the event to Commander, the bearer read from the session's token file; no secret."""
    command = 'curl -sf --noproxy "*" --max-time 9 -X POST -H "content-type: application/json" -H "Authorization: Bearer ' + bearer_from(token_file_path(config, name)) + '" --data-binary @- ' + url + " || exit 1"
    hook = {"type": "command", "command": command, "timeout": 10}
    return json.dumps({"hooks": {e: [{"matcher": "*", "hooks": [hook]} if e in ("PreToolUse", "PostToolUse") else {"hooks": [hook]}] for e in NATIVE_HOOK_EVENTS}}, separators=(",", ":"))


def run_command(resume_id=None, config=".claude", mode="new", flags=(), hooks=None, channel=None):
    """Claude Code continuing a conversation under one account folder, with the approved flags; exec, so no
    shell is left when it exits; channel=(url, name): the session's own Agent Channel setting; hooks=(url, name):
    Commander's lifecycle hooks. Exactly runCommand in apps/server/src/direct/tmux.ts."""
    claude = "claude --resume %s" % resume_id if resume_id else ("claude --continue" if mode == "continue" else "claude")
    extra = "".join(" %s" % f[0] if len(f) == 1 else " %s '%s'" % (f[0], f[1]) for f in flags)
    mcp = "" if channel is None else " --mcp-config '%s'" % channel_mcp_config(channel[0], config, channel[1])
    settings = "" if hooks is None else " --settings '%s'" % native_hooks_settings(hooks[0], config, hooks[1])
    return 'PATH="$HOME/.local/bin:$PATH"; exec %s CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 %s%s%s%s' % (account_env(config), claude, extra, mcp, settings)


RUN = re.compile(
    r'^PATH="\$HOME/\.local/bin:\$PATH"; exec env (?:-u [A-Z_]+ )+(?:-u CLAUDE_CONFIG_DIR|CLAUDE_CONFIG_DIR="\$HOME/(%(c)s)") CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 claude(?: --resume (%(i)s)| (--continue))?((?: --[A-Za-z-]+(?: \'[^\']*\')?)*)$'
    % {"c": CONFIG_SUFFIX, "i": NATIVE_ID}
)
FLAG = re.compile(r" (--[A-Za-z-]+)(?: '([^']*)')?")


HOOK_COMMAND_URL = re.compile(r" (https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?/agent-channel/hooks) \|\| exit 1$")
SETTINGS_TAIL = re.compile(r"^(.*) --settings '(\{[^']*\})'$")
MCP_TAIL = re.compile(r"^(.*) --mcp-config '(\{[^']*\})'$")


def run_ok(cmd, signin=None, channels=frozenset(), name=None):
    """Only the exact start line Commander builds for a native session, rebuilt from its parsed parts.
    signin: the account folder a sign-in session may use (no conversation, no flags). Its channel setting and
    hooks: only for the session the line starts in (name), and only to Commander's own channel address."""
    hooks = channel = None
    head = cmd
    t = SETTINGS_TAIL.match(head)
    if t:
        try:
            m = HOOK_COMMAND_URL.search(json.loads(t.group(2))["hooks"]["Stop"][0]["hooks"][0]["command"])
            url = m.group(1) if m else None
        except Exception:
            return False
        if not isinstance(url, str) or url[: -len("/hooks")] + "/mcp" not in channels or not name:
            return False
        hooks = (url, name)
        head = t.group(1)
    c = MCP_TAIL.match(head)
    if c:
        try:
            url = json.loads(c.group(2))["mcpServers"]["commander"]["url"]
        except Exception:
            return False
        if not isinstance(url, str) or url not in channels or not name:
            return False
        channel = (url, name)
        head = c.group(1)
    m = RUN.match(head)
    if not m:
        return False
    config, resume_id, cont, rest = m.groups()
    config = config or ".claude"
    # findall gives "" for a flag without a value; no allowed flag takes an empty value.
    flags = [(f,) if v == "" else (f, v) for f, v in FLAG.findall(rest or "")]
    if not valid_flags(flags):
        return False
    if signin is not None:
        return config == signin and not resume_id and not cont and not flags and hooks is None and channel is None and cmd == run_command(config=config, mode="signin")
    return cmd == run_command(resume_id, config, "continue" if cont else "new", flags, hooks, channel)


PARK_COMMAND = "exec sleep 86400"
AUTH_BUFFER = "achan-00000000a017"
SNAP_BUFFER = "achan-00000000a090"
XFER_BUFFER = "achan-00000000a0f0"


def auth_command(config):
    """Native sign-in status of one account folder. Exactly authCommand in tmux.ts."""
    return 'PATH="$HOME/.local/bin:$PATH"; o=$(mktemp) || exit 1; %s claude auth status --json > "$o" 2>/dev/null; tmux load-buffer -b %s "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-auth $r' % (account_env(config), AUTH_BUFFER)


def snap_command(name, with_age=True):
    """The Claude Code process of a session: conversation, config folder, (age,) command line. Exactly snapCommand in tmux.ts."""
    age = " $(( $(cut -d. -f1 /proc/uptime) - $(sed 's/.*) //' /proc/$p/stat | cut -d' ' -f20) / $(getconf CLK_TCK 2>/dev/null || echo 100) ))" if with_age else ""
    return "; ".join([
        "t=\" $(tmux list-panes -s -t '=%s' -F '#{pane_pid}' | tr '\\n' ' ')\"; o=$(mktemp) || exit 1; r=2" % name,
        """for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; p=${f##*/}; p=${p%.json}; [ -d /proc/$p ] || continue; q=$p; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do case "$t" in *" $q "*) s=$(sed -n 's/.*"sessionId": *"\\([0-9a-f-]\\{36\\}\\)".*/\\1/p' "$f" | head -n 1); c=${f%/sessions/*}; { echo "sid $s ${c##*/} $p""" + age + """"; tr '\\000' '\\n' < /proc/$p/cmdline | head -c 8000; } > "$o" && r=0; break 2;; esac; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; done""",
        """[ $r = 0 ] && tmux load-buffer -b %s "$o"; rm -f "$o"; tmux set-option -t '=%s:' @achan-snap $r""" % (SNAP_BUFFER, name),
    ])


def xfer_command(i, src, dst):
    """Copies one conversation between two account folders and verifies it. Exactly xferCommand in tmux.ts."""
    return "; ".join([
        's="$HOME/%s"; d="$HOME/%s"; o=$(mktemp) || exit 1; n=0; r=0; echo "xfer %s %s %s" > "$o"' % (src, dst, i, src, dst),
        'for f in "$s"/projects/*/%(i)s.jsonl; do [ -f "$f" ] || continue; n=$((n+1)); p=${f%%/*}; p=${p##*/}; t="$d/projects/$p/%(i)s.jsonl"; if [ -f "$t" ] && ! cmp -s "$f" "$t" && ! head -c "$(wc -c < "$t")" "$f" | cmp -s - "$t"; then r=4; echo "conflict $p" >> "$o"; continue; fi; if mkdir -p "$d/projects/$p" && cp -p "$f" "$t" && cmp -s "$f" "$t"; then echo "copied $p $(wc -c < "$f")" >> "$o"; else r=1; fi; if [ -d "${f%%.jsonl}" ]; then cp -Rp "${f%%.jsonl}" "$d/projects/$p/" || r=1; echo "subagents $(ls "${f%%.jsonl}/subagents" 2>/dev/null | wc -l)" >> "$o"; fi; done' % {"i": i},
        '[ $n = 0 ] && r=3; for x in file-history session-env; do if [ -d "$s/$x/%(i)s" ]; then mkdir -p "$d/$x" && cp -Rp "$s/$x/%(i)s" "$d/$x/" && echo "copied $x" >> "$o" || r=1; fi; done' % {"i": i},
        'tmux load-buffer -b %s "$o"; rm -f "$o"; tmux set-option -g @achan-xfer $r' % XFER_BUFFER,
    ])


AUTH_LINE = re.compile(r'^PATH="\$HOME/\.local/bin:\$PATH"; o=\$\(mktemp\) \|\| exit 1; env (?:-u [A-Z_]+ )+(?:-u CLAUDE_CONFIG_DIR|CLAUDE_CONFIG_DIR="\$HOME/(%s)") claude auth status' % CONFIG_SUFFIX)
XFER_LINE = re.compile(r'^s="\$HOME/(%(c)s)"; d="\$HOME/(%(c)s)"; o=\$\(mktemp\) \|\| exit 1; n=0; r=0; echo "xfer [^"]*" > "\$o"; for f in "\$s"/projects/\*/(%(i)s)\.jsonl;' % {"c": CONFIG_SUFFIX, "i": NATIVE_ID})


def alive_command(pid):
    """Whether one process (the old Claude Code) still runs. Exactly aliveCommand in tmux.ts."""
    return "if [ -d /proc/%(p)d ] && tr '\\000' ' ' < /proc/%(p)d/cmdline 2>/dev/null | grep -q claude; then r=1; else r=0; fi; tmux set-option -g @achan-alive $r" % {"p": pid}


MCPCK_BUFFER = "achan-00000000a0c4"


def mcp_check_command(config, name):
    """The Agent Channel setting of one session under one account folder: the SHA-256 of its token file's token
    (never the token). Exactly mcpCheckCommand in apps/server/src/direct/tmux.ts."""
    return "; ".join([
        'o=$(mktemp) || exit 1; echo mcpcheck > "$o"',
        'k=$(cat "%s" 2>/dev/null)' % token_file_path(config, name),
        """case "$k" in acht_*) printf '%s' "$k" | sha256sum | cut -c1-64 | sed 's/^/token /' >> "$o";; esac; k=""",
        'tmux load-buffer -b %s "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-mcpck $r' % MCPCK_BUFFER,
    ])


MCPCK_LINE = re.compile(r'^o=\$\(mktemp\) \|\| exit 1; echo mcpcheck > "\$o"; k=\$\(cat "\$HOME/(%s)/commander-channel-([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.token" 2>/dev/null\)' % CONFIG_SUFFIX)


PROCS_BUFFER = "achan-00000000a0c0"
# Every Claude Code process of the container user with its account folder (read-only). Exactly PROCS_COMMAND in
# apps/server/src/direct/tmux.ts.
PROCS_COMMAND = r'''o=$(mktemp) || exit 1; echo procs > "$o"; P=" $(tmux list-panes -a -F '#{pane_pid}:#{session_name}' 2>/dev/null | tr '\n' ' ')"; for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; p=${f##*/}; p=${p%.json}; [ -d /proc/$p ] || continue; c=${f%/sessions/*}; c=${c##*/}; s=$(sed -n 's/.*"sessionId": *"\([0-9a-f-]\{36\}\)".*/\1/p' "$f" | head -n 1); w=$(readlink /proc/$p/cwd 2>/dev/null); t=-; q=$p; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do for e in $P; do if [ "${e%%:*}" = "$q" ]; then t=${e#*:}; break 2; fi; done; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; echo "proc $c $p ${s:--} $t ${w:--}" >> "$o"; done; tmux load-buffer -b achan-00000000a0c0 "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-procs $r'''


# What every Claude Code process of the container user is doing (live agent tree): reads Claude Code's own
# transcript files, writes nothing there. Exactly ACTIVITY_COMMAND in apps/server/src/direct/tmux.ts.
ACTIVITY_COMMAND = r'''o=$(mktemp) || exit 1; echo "activity $(date +%s)" > "$o"; P=" $(tmux list-panes -a -F '#{pane_pid}:#{session_name}' 2>/dev/null | tr '\n' ' ')"; for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; p=${f##*/}; p=${p%.json}; [ -d /proc/$p ] || continue; d=${f%/sessions/*}; c=${d##*/}; s=$(sed -n 's/.*"sessionId": *"\([0-9a-f-]\{36\}\)".*/\1/p' "$f" | head -n 1); [ -n "$s" ] || continue; t=-; q=$p; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do for e in $P; do if [ "${e%%:*}" = "$q" ]; then t=${e#*:}; break 2; fi; done; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; echo "@@proc $c $p $s $t" >> "$o"; for j in "$d"/projects/*/"$s".jsonl; do [ -f "$j" ] && [ ! -L "$j" ] || continue; echo "@@main $(stat -c %Y "$j")" >> "$o"; grep '"type":"assistant"' "$j" | grep -o -e '"id":"msg_[A-Za-z0-9_]*"' -e '"input_tokens":[0-9]*' -e '"output_tokens":[0-9]*' -e '"cache_read_input_tokens":[0-9]*' -e '"cache_creation_input_tokens":[0-9]*' | awk -F'"' '$2=="id"{c=$4;next} c!=""{t[c,$2]=substr($3,2)+0; u[c]=1; l=c} END{for(x in u){i+=t[x,"input_tokens"];o+=t[x,"output_tokens"];r+=t[x,"cache_read_input_tokens"];w+=t[x,"cache_creation_input_tokens"]} print "@@usage",i+0,o+0,r+0,w+0,t[l,"input_tokens"]+t[l,"cache_read_input_tokens"]+t[l,"cache_creation_input_tokens"]}' >> "$o"; grep -e '"name":"TaskCreate"' -e '"name":"TaskUpdate"' -e 'Task #[0-9]* created' "$j" | tail -n 300 | cut -c1-3000 >> "$o"; grep -e '"type":"ai-title"' -e '"type":"custom-title"' "$j" | tail -n 2 | cut -c1-600 >> "$o"; grep '"role":"user"' "$j" | grep -v -e '"tool_result"' -e '"isMeta":true' | tail -n 1 | cut -c1-3000 >> "$o"; grep '"name":"TodoWrite"' "$j" | tail -n 1 | cut -c1-6000 >> "$o"; tail -n 40 "$j" | cut -c1-3000 >> "$o"; b=${j%.jsonl}/subagents; [ -d "$b" ] && find "$b" -maxdepth 5 -type f -name 'agent-*.jsonl' -mmin -20 2>/dev/null | head -n 30 | while IFS= read -r a; do echo "@@sub $(stat -c %Y "$a") ${a#"$b"/}" >> "$o"; m=${a%.jsonl}.meta.json; [ -f "$m" ] && head -c 3000 "$m" | tr '\n' ' ' >> "$o"; echo >> "$o"; tail -n 15 "$a" | cut -c1-3000 >> "$o"; done; done; done; head -c 700000 "$o" > "$o.c"; tmux load-buffer -b achan-00000000ac71 "$o.c"; r=$?; rm -f "$o" "$o.c"; tmux set-option -g @achan-act $r'''

ACCOUNTS_BUFFER = "achan-00000000acc0"
# Lists the Claude account folders of the container user (name, signed in or not, email). Never reads
# the sign-in itself. Exactly ACCOUNTS_COMMAND in apps/server/src/direct/tmux.ts.
ACCOUNTS_COMMAND = 'o=$(mktemp) || exit 1; echo accounts > "$o"; for d in "$HOME"/.claude "$HOME"/.claude-*; do if [ -d "$d" ] && [ ! -L "$d" ]; then s=${d##*/}; j="$d/.claude.json"; [ "$s" = .claude ] && j="$HOME/.claude.json"; e=$(sed -n \'s/.*"emailAddress": *"\\([^" ]*\\)".*/\\1/p\' "$j" 2>/dev/null | head -n 1); c=0; [ -f "$d/.credentials.json" ] && c=1; echo "$s $c ${e:--}" >> "$o"; fi; done; tmux load-buffer -b achan-00000000acc0 "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-acc $r'


# Keys the owner's answer to a waiting question may press (never free text: that goes through a paste).
ANSWER_KEYS = ("Enter", "Escape", "Up", "Down", "Tab", "1", "2", "3", "4", "5", "6", "7", "8", "9")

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
        # One named key only: Enter, or an answer to Claude Code's own question (a number, arrows, Tab, Escape).
        ok = len(rest) == 3 and rest[0] == "-t" and target(rest[1], True) and rest[2] in ANSWER_KEYS
    elif cmd == "delete-buffer":
        ok = len(rest) == 2 and rest[0] == "-b" and bool(BUFFER.match(rest[1]))
    elif cmd == "capture-pane":
        # Read-only preview of the last lines of a session; "-e" keeps the text styles, so a dim suggestion
        # in Claude Code's input box is not taken for typed text.
        r = rest[1:] if rest[:1] == ["-e"] else rest
        ok = len(r) == 6 and r[:3] == ["-p", "-J", "-t"] and target(r[3], True) and r[4] == "-S" and bool(re.match(r"^-([1-9][0-9]?|1[0-9][0-9]|200)$", r[5]))
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-import"]:
        # Copy the session's existing memory into Commander's buffer: only this exact, fixed line.
        ok = len(rest) == 8 and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and rest[5] == "-t" and target(rest[6], True) and rest[7] == IMPORT_COMMAND
    elif cmd == "show-buffer":
        ok = rest in (["-b", IMPORT_BUFFER], ["-b", ACCOUNTS_BUFFER], ["-b", AUTH_BUFFER], ["-b", SNAP_BUFFER], ["-b", XFER_BUFFER], ["-b", PROCS_BUFFER], ["-b", MCPCK_BUFFER])
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-memory"]:
        # Auto-memory off in the session's folder: only this exact, fixed line, never free text.
        ok = len(rest) == 8 and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and rest[5] == "-t" and target(rest[6], True) and rest[7] == MEMORY_COMMAND
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-sid"]:
        # Which conversation runs in the session: only this exact, fixed line for that same session.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] == sid_command(rest[4][1:-1])
    elif cmd == "respawn-pane":
        # Restart (owner's Restart button): the session's pane runs Claude Code again, continuing its conversation.
        ok = len(rest) == 6 and rest[:2] == ["-k", "-t"] and target(rest[2], True) and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and (run_ok(rest[5], None, channels, rest[2][1:-1]) or rest[5] == PARK_COMMAND)
    elif cmd == "new-session":
        # Start a stopped session again (owner's Start button), under its own name and folder.
        signin = rest[2][len("signin-"):] if len(rest) == 6 and rest[2].startswith("signin-") else None
        if signin is not None and not re.match(r"^[a-z0-9]{1,20}$", signin):
            return None
        ok = (
            len(rest) == 6 and rest[:2] == ["-d", "-s"] and bool(NAME.match(rest[2])) and rest[3] == "-c" and bool(WORKDIR.match(rest[4]))
            and run_ok(rest[5], None if signin is None else ".claude-" + signin, channels, rest[2])
        )
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-auth"]:
        # Native sign-in status of one account folder (account switch preflight): only this fixed line.
        m = AUTH_LINE.match(rest[5]) if len(rest) == 6 else None
        ok = bool(m) and rest[3] == "-t" and target(rest[4], True) and rest[5] == auth_command(m.group(1) or ".claude")
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-snap"]:
        # The session's own Claude Code process (switch steps): only this fixed line for that same session.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] in (snap_command(rest[4][1:-1]), snap_command(rest[4][1:-1], False))
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-xfer"]:
        # Copy one conversation between two account folders of that user: only this fixed line.
        m = XFER_LINE.match(rest[5]) if len(rest) == 6 else None
        ok = bool(m) and m.group(1) != m.group(2) and rest[3] == "-t" and target(rest[4], True) and rest[5] == xfer_command(m.group(3), m.group(1), m.group(2))
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-alive"]:
        # Is the old Claude Code process gone (account switch): only this fixed line for one pid.
        m = re.match(r"^if \[ -d /proc/([0-9]{1,8}) \]", rest[5]) if len(rest) == 6 else None
        ok = bool(m) and rest[3] == "-t" and target(rest[4], True) and int(m.group(1)) >= 2 and rest[5] == alive_command(int(m.group(1)))
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-mcpck"]:
        # The Agent Channel setting of one account folder, in the session's folder: only this fixed line.
        m = MCPCK_LINE.match(rest[7]) if len(rest) == 8 else None
        ok = bool(m) and rest[3] == "-c" and bool(WORKDIR.match(rest[4])) and rest[5] == "-t" and target(rest[6], True) and rest[7] == mcp_check_command(m.group(1), m.group(2))
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-procs"]:
        # Which Claude Code processes run under which account folder: only this exact, fixed line.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] == PROCS_COMMAND
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-act"]:
        # What the Claude Code processes are doing (live agent tree): only this exact, fixed, read-only line.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] == ACTIVITY_COMMAND
    elif cmd == "new-window" and rest[:3] == ["-d", "-n", "achan-accounts"]:
        # Which Claude accounts are signed in there: only this exact, fixed line.
        ok = len(rest) == 6 and rest[3] == "-t" and target(rest[4], True) and rest[5] == ACCOUNTS_COMMAND
    elif cmd == "new-window":
        # The session's Agent Channel token file (and no shared setting in its folder): only this exact line,
        # rebuilt from the validated token, account folder and session, never free text.
        m = CONNECT.match(rest[7]) if len(rest) == 8 else None
        ok = (
            bool(m)
            and rest[:3] == ["-d", "-n", "achan-connect"]
            and rest[3] == "-c" and bool(WORKDIR.match(rest[4]))
            and rest[5] == "-t" and target(rest[6], True)
            # rebuilt exactly; a token file only for the very session the window is opened in
            and rest[7] == connect_command(m.group(2), m.group(1) or ".claude", m.group(3))
            and rest[6] == "=%s:" % m.group(3)
        )
    elif cmd == "show-options" and rest[:2] == ["-v", "-t"]:
        ok = len(rest) == 4 and target(rest[2], True) and rest[3] in ("@achan-sid", "@achan-snap")
    elif cmd == "set-option" and rest[:2] == ["-u", "-t"]:
        ok = len(rest) == 4 and target(rest[2], True) and rest[3] in ("@achan-sid", "@achan-snap")
    elif cmd == "show-options":
        ok = rest in (["-gv", "@achan-ok"], ["-gv", "@achan-mem"], ["-gv", "@achan-imp"], ["-gv", "@achan-acc"], ["-gv", "@achan-auth"], ["-gv", "@achan-xfer"], ["-gv", "@achan-alive"], ["-gv", "@achan-procs"], ["-gv", "@achan-mcpck"], ["-gv", "@achan-act"])
    elif cmd == "set-option":
        ok = rest in (["-gu", "@achan-ok"], ["-gu", "@achan-mem"], ["-gu", "@achan-imp"], ["-gu", "@achan-acc"], ["-gu", "@achan-auth"], ["-gu", "@achan-xfer"], ["-gu", "@achan-alive"], ["-gu", "@achan-procs"], ["-gu", "@achan-mcpck"], ["-gu", "@achan-act"])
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
