import { createHash, createHmac } from "node:crypto";
import { z } from "zod";

/*
 * Where native terminal sessions live. Commander never runs a free-form command line here:
 * every argv is built from these validated fields.
 *
 * - "commander": Commander's own tmux server (socket "aicommander"), running as Commander's
 *   user. Claude Code sessions Commander starts for a project live there.
 * - "local": an existing tmux server on this machine, as Commander's user (optional socket name).
 * - "docker": an existing tmux server inside a container, reached with `docker exec`
 *   (optionally `sudo -n docker`, for a sudoers rule that allows exactly these commands).
 */

export const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const USER = /^([a-z_][a-z0-9_-]{0,31}|[0-9]{1,10})$/;

export const TmuxSource = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  label: z.string().min(1).max(80),
  kind: z.enum(["local", "docker"]),
  /** docker only: container name or id. */
  container: z.string().regex(CONTAINER).optional(),
  /** docker only: the user that owns the tmux server inside the container. */
  user: z.string().regex(USER).optional(),
  /** tmux -L socket name; absent = tmux's default socket. */
  socket: z.string().regex(NAME).optional(),
  /** docker only: run `sudo -n <docker>` (a sudoers rule allows exactly these commands). */
  sudo: z.boolean().optional(),
  /**
   * docker only: go through Commander's root docker helper (deploy/account/docker-access.sh)
   * instead of sudo. For installs whose systemd unit has NoNewPrivileges, where sudo cannot run.
   */
  helper: z.boolean().optional(),
  /** Project this source belongs to; absent = shown in every project. */
  projectId: z.string().max(80).optional(),
});
export type TmuxSource = z.infer<typeof TmuxSource>;

export const COMMANDER_SOURCE_ID = "commander";
export const COMMANDER_SOCKET = "aicommander";

export interface TmuxBinaries {
  tmux: string;
  docker: string;
  /** argv prefix that reaches the root docker helper: [python, docker-client.py, socket]. */
  helper?: string[];
}

/** tmux list-sessions format: fields cannot contain a tab (tmux replaces control characters). */
export const LIST_FORMAT = ["#{session_name}", "#{session_attached}", "#{session_created}", "#{pane_current_command}", "#{pane_current_path}"].join("\t");

type Source = Pick<TmuxSource, "kind" | "container" | "user" | "socket" | "sudo" | "helper">;

/** argv that runs `tmux <args>` in that source. `tty` adds docker's -it (attach needs a terminal). */
export function tmuxArgv(src: Source, bin: TmuxBinaries, args: string[], tty = false): string[] {
  const sock = src.socket ? ["-L", src.socket] : [];
  if (src.kind === "local") return [bin.tmux, ...sock, ...args];
  if (!src.container) throw new Error("a docker source needs a container");
  if (src.helper) {
    if (!bin.helper) throw new Error("the docker helper is not configured");
    return [...bin.helper, ...(tty ? ["-t"] : []), ...(src.user ? ["-u", src.user] : []), src.container, "tmux", "-u", ...sock, ...args];
  }
  return [
    ...(src.sudo ? ["sudo", "-n"] : []),
    bin.docker,
    "exec",
    ...(tty ? ["-it"] : []),
    ...(src.user ? ["-u", src.user] : []),
    ...(tty ? ["-e", "TERM=xterm-256color"] : []),
    src.container,
    // docker exec passes no LANG: without -u, tmux in the container takes the client for
    // non-UTF-8 and prints "_" for the tabs in list-sessions (and for Claude Code's symbols).
    "tmux",
    "-u",
    ...sock,
    ...args,
  ];
}

export function attachArgv(src: Source, bin: TmuxBinaries, session: string, readOnly: boolean): string[] {
  if (!NAME.test(session)) throw new Error("invalid tmux session name");
  // "=" = exact name match, never a prefix of another session.
  return tmuxArgv(src, bin, ["attach-session", ...(readOnly ? ["-r"] : []), "-t", `=${session}`], true);
}

export function listArgv(src: Source, bin: TmuxBinaries): string[] {
  return tmuxArgv(src, bin, ["list-sessions", "-F", LIST_FORMAT]);
}

export interface TmuxSession {
  name: string;
  attachedClients: number;
  createdAt: string | null;
  /** What runs in the session's active pane (claude, node, bash, ...). */
  command: string;
  path: string;
  /** The active pane looks like Claude Code. */
  claude: boolean;
}

/**
 * The tab separators as tmux printed them. A tmux that does not treat the client as UTF-8 (docker
 * exec passes no LANG; some versions ignore -u for -F output) prints them as "_" or escapes them as
 * "\\011". The name, the two numbers and the absolute path keep the fields apart.
 */
function tabbed(line: string): string {
  if (line.includes("\t")) return line;
  if (line.includes("\\011")) return line.split("\\011").join("\t");
  const m = /^(.+?)_(\d+)_(\d{9,})_(.*?)_(\/.*)$/.exec(line);
  return m ? [m[1], m[2], m[3], m[4], m[5]].join("\t") : line;
}

export function parseList(stdout: string): TmuxSession[] {
  const out: TmuxSession[] = [];
  for (const raw of stdout.split("\n")) {
    if (!raw.trim()) continue;
    const line = tabbed(raw);
    const [name = "", attached = "0", created = "", command = "", ...rest] = line.split("\t");
    if (!NAME.test(name)) continue;
    const secs = Number(created);
    out.push({
      name,
      attachedClients: Number(attached) || 0,
      createdAt: Number.isFinite(secs) && secs > 0 ? new Date(secs * 1000).toISOString() : null,
      command: command.slice(0, 64),
      path: rest.join("\t").slice(0, 500),
      claude: /claude/i.test(command),
    });
  }
  return out;
}

/** tmux's answer when the server or socket does not exist: no sessions, not an error. */
export function noServer(stderr: string): boolean {
  return /no server running|error connecting to|No such file or directory|no sessions/i.test(stderr);
}

/**
 * The sudoers lines a docker source with sudo needs: exactly `docker exec` into that container
 * for tmux, nothing else. Shown to the owner to install as root.
 */
export function sudoersFor(account: string, src: Source, docker: string): string | null {
  if (src.kind !== "docker" || !src.sudo || src.helper || !src.container) return null;
  const u = src.user ? ` -u ${src.user}` : "";
  return [
    `${account} ALL=(root) NOPASSWD: ${docker} exec${u} ${src.container} tmux *`,
    `${account} ALL=(root) NOPASSWD: ${docker} exec -it${u} -e TERM=xterm-256color ${src.container} tmux *`,
  ].join("\n");
}

/** The one root command that allows a docker source through the helper (shown to the owner). */
export function helperSetupFor(src: Source, script: string): string | null {
  if (src.kind !== "docker" || !src.helper || !src.container) return null;
  return `bash ${script} ${src.container}${src.user ? ` ${src.user}` : ""}`;
}

/** POSIX shell single-quoting. */
export function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/*
 * Start or restart a native Claude Code session (one Commander did not start, such as orch or tl
 * in a container) on the owner's request. Two fixed shell lines, identical in
 * deploy/account/docker-helper.py, which accepts nothing else for these commands.
 */

/** A Claude Code session id, and the config folder under $HOME where it was found (".claude" or ".claude-x"). */
export const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CONFIG_SUFFIX = /^\.claude[A-Za-z0-9._-]{0,40}$/;
export const SID_OPTION = "@achan-sid";

/**
 * Run in a hidden window of the session's own tmux server: finds the Claude Code process in the
 * session's active pane (the pane's process or one of its children) through Claude Code's own
 * ~/.claude*\/sessions/<pid>.json, and stores "<session id> <config folder>" (or "none") in the
 * session's @achan-sid option. Reads only those small files; never types into the session.
 */
export function sidCommand(name: string): string {
  if (!NAME.test(name)) throw new Error("invalid session name");
  return [
    `t=$(tmux display-message -p -t '=${name}:' '#{pane_pid}'); r=none`,
    `for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; q=\${f##*/}; q=\${q%.json}; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do if [ "$q" = "$t" ]; then s=$(sed -n 's/.*"sessionId": *"\\([0-9a-f-]\\{36\\}\\)".*/\\1/p' "$f" | head -n 1); c=\${f%/sessions/*}; [ -n "$s" ] && r="$s \${c##*/}"; break 2; fi; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; done`,
    `tmux set-option -t '=${name}:' ${SID_OPTION} "$r"`,
  ].join("; ");
}

/**
 * Environment variables that choose an authentication route or provider by themselves. A Claude account
 * is selected by its config folder alone, so every start line removes these: an inherited API key,
 * token, gateway or cloud provider cannot silently replace the account the owner picked.
 */
export const AUTH_ENV_SCRUB = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

/** `env` arguments that select exactly one account folder (".claude" = the default sign-in, ~/.claude.json). */
export function accountEnv(config: string): string {
  if (!CONFIG_SUFFIX.test(config)) throw new Error("invalid account folder");
  return `env ${AUTH_ENV_SCRUB.map((v) => `-u ${v}`).join(" ")} ${config === ".claude" ? "-u CLAUDE_CONFIG_DIR" : `CLAUDE_CONFIG_DIR="$HOME/${config}"`}`;
}

/**
 * Launch flags Commander may carry over from a running session to its restart (approved launch
 * profile). Anything else on the old command line makes Commander refuse to restart it rather than
 * drop or guess a setting. Values are plain tokens (no quotes, no shell characters).
 */
const TOOLS = /^[A-Za-z0-9_*():.,/ @-]{1,2000}$/;
const MODEL = /^[A-Za-z0-9._[\]-]{1,80}$/;
export const LAUNCH_FLAGS: Record<string, RegExp | null> = {
  "--model": MODEL,
  "--fallback-model": MODEL,
  "--effort": /^(low|medium|high|xhigh|max)$/,
  "--permission-mode": /^(default|acceptEdits|plan|auto|dontAsk|bypassPermissions|manual)$/,
  "--allowedTools": TOOLS,
  "--allowed-tools": TOOLS,
  "--disallowedTools": TOOLS,
  "--disallowed-tools": TOOLS,
  "--add-dir": /^\/[A-Za-z0-9._/@+-]{0,500}$/,
  "--dangerously-skip-permissions": null,
  /** The agent definition the session runs as (.claude/agents/<name>.md), for example tl's "team-lead". */
  "--agent": /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  /** The session's display name (shown in its input box border). "-n" is read as this. */
  "--name": /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/,
};
/** Short forms read as their long flag (the relaunch line always uses the long one). */
const SHORT_FLAGS: Record<string, string> = { "-n": "--name" };
export type LaunchFlag = [flag: string, value?: string];

export function validFlags(flags: LaunchFlag[]): boolean {
  return flags.length <= 20 && flags.every(([f, v]) => f in LAUNCH_FLAGS && (LAUNCH_FLAGS[f] === null ? v === undefined : v !== undefined && LAUNCH_FLAGS[f]!.test(v)));
}

/**
 * Reads a running Claude Code command line (argv, one per line) into launch flags. Conversation
 * selectors (--resume, --continue, --session-id) are dropped: the restart names the conversation itself.
 * Returns the unknown flags instead when there are any.
 */
export function parseLaunchArgv(argv: string[]): { flags: LaunchFlag[] } | { unknown: string[] } {
  const out: LaunchFlag[] = [];
  const unknown: string[] = [];
  let i = argv.findIndex((a) => /(^|\/)claude$|cli\.js$|claude-code/.test(a));
  i = i < 0 ? 1 : i + 1;
  for (; i < argv.length; i++) {
    let a = argv[i]!;
    let v: string | undefined;
    const eq = /^(--[A-Za-z-]+)=(.*)$/.exec(a);
    if (eq) [a, v] = [eq[1]!, eq[2]!];
    a = SHORT_FLAGS[a] ?? a;
    if (a === "--resume" || a === "-r" || a === "--session-id") {
      if (v === undefined && argv[i + 1] && !argv[i + 1]!.startsWith("-")) i++;
      continue;
    }
    if (a === "--continue" || a === "-c") continue;
    // Commander's own hooks setting (exactly what nativeHooksSettings builds) is not a launch flag to carry: the
    // start adds it again when the session's hooks are on. Any other --settings is unknown.
    if (a === "--settings") {
      const val = v ?? argv[i + 1];
      if (val !== undefined && isOwnHooksSettings(val)) {
        if (v === undefined) i++;
        continue;
      }
    }
    if (!(a in LAUNCH_FLAGS)) {
      // Only flag names are reported: a value (a prompt, a JSON setting, a key) never goes into a reason.
      if (a.startsWith("-")) unknown.push(a.replace(/=.*$/, "").slice(0, 40));
      continue;
    }
    if (LAUNCH_FLAGS[a] === null) out.push([a]);
    else {
      if (v === undefined) v = argv[++i];
      if (v === undefined || !LAUNCH_FLAGS[a]!.test(v)) unknown.push(`${a} (value not allowed)`);
      else out.push([a, v]);
    }
  }
  return unknown.length ? { unknown } : { flags: out };
}

/**
 * What runs in the session's pane: Claude Code continuing that conversation (--resume ID), or the
 * folder's latest one (--continue), or a new one, under one account folder in $HOME (".claude" is the
 * default sign-in, ".claude-x" another), with the approved launch flags. `exec`: when Claude Code exits
 * the pane ends with it, so no shell is ever left where a message could be typed. "signin" (a session
 * to sign an account in once) is the same, without a conversation.
 */
/**
 * Commander's lifecycle hooks for a native session (the owner turns them on per session): the runtime
 * reports its turns and tool calls to Commander, which can tell a busy session about waiting messages after
 * any tool call (PostToolUse) and refuse tool calls while the owner's STOP is set (PreToolUse). The
 * settings carry no secret: the header takes the session's hook token (hookToken, valid only for the hooks)
 * from COMMANDER_CHANNEL_TOKEN, which the start line reads from a 0600 file written when the session was connected.
 */
export const HOOK_TOKEN_ENV = "COMMANDER_CHANNEL_TOKEN";
export const NATIVE_HOOK_EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Notification", "SubagentStart", "SubagentStop", "PermissionRequest"] as const;
const HOOKS_URL = /^https?:\/\/[A-Za-z0-9.[\]:-]+(:[0-9]{1,5})?\/agent-channel\/hooks$/;
/*
 * A command hook, not an http hook. Claude Code sends an http hook through its sandbox's network proxy when the
 * project runs in its sandbox, and that proxy refuses a name that resolves to the machine's own address (Commander
 * on the same host) whatever allowedDomains says. A command hook runs outside the sandbox: curl posts the event to
 * Commander directly (no proxy) and prints Commander's answer, which Claude Code reads as the hook's output. Any
 * failure exits 1 (a non-blocking hook error, never exit 2, which would block the tool or the prompt).
 */
const hookCommand = (url: string) => `curl -sf --noproxy "*" --max-time 9 -X POST -H "content-type: application/json" -H "Authorization: Bearer $${HOOK_TOKEN_ENV}" --data-binary @- ${url} || exit 1`;
const settingsWith = (hook: Record<string, unknown>) =>
  JSON.stringify({ hooks: Object.fromEntries(NATIVE_HOOK_EVENTS.map((e) => [e, [e === "PreToolUse" || e === "PostToolUse" ? { matcher: "*", hooks: [hook] } : { hooks: [hook] }]])) });
export function nativeHooksSettings(url: string): string {
  if (!HOOKS_URL.test(url)) throw new Error("invalid hooks address");
  return settingsWith({ type: "command", command: hookCommand(url), timeout: 10 });
}
/** The earlier http form, still recognized on a running session's command line so that it can be restarted. */
export function httpHooksSettings(url: string): string {
  return settingsWith({ type: "http", url, headers: { Authorization: `Bearer $${HOOK_TOKEN_ENV}` }, allowedEnvVars: [HOOK_TOKEN_ENV], timeout: 10 });
}
const COMMAND_URL = / (https?:\/\/[A-Za-z0-9.[\]:-]+(?::[0-9]{1,5})?\/agent-channel\/hooks) \|\| exit 1$/;
/** The hooks address in one of Commander's hooks settings (either form), or null. */
export function hooksUrlOf(value: string): string | null {
  try {
    const h = (JSON.parse(value) as { hooks?: { SessionStart?: Array<{ hooks?: Array<{ url?: unknown; command?: unknown }> }> } }).hooks?.SessionStart?.[0]?.hooks?.[0];
    if (typeof h?.url === "string") return h.url;
    return (typeof h?.command === "string" ? COMMAND_URL.exec(h.command)?.[1] : null) ?? null;
  } catch {
    return null;
  }
}
/** Whether a --settings value is exactly Commander's hooks setting (either form) for one of its hooks addresses. */
export function isOwnHooksSettings(value: string): boolean {
  const url = hooksUrlOf(value);
  return url !== null && HOOKS_URL.test(url) && (nativeHooksSettings(url) === value || httpHooksSettings(url) === value);
}
/** The 0600 file in the account folder that holds a session's hook token (read by the start line). */
/*
 * The token Commander's hooks send is not the channel token: it is derived one way from it (HMAC keyed by the
 * channel token's SHA-256) and is accepted only by /agent-channel/hooks. The hooks need it in the runtime's
 * environment and in a 0600 file, where a command the agent runs can read it; with it, such a command can only
 * report lifecycle events of that same session, never read the inbox, send, reply or act as the agent.
 */
export const HOOK_TOKEN = /^achk_[A-Za-z0-9_-]{43}$/;
export function hookTokenFromHash(channelTokenSha256: string): string {
  return `achk_${createHmac("sha256", channelTokenSha256).update("aicommander-hook-v1").digest("base64url")}`;
}
export function hookToken(channelToken: string): string {
  return hookTokenFromHash(createHash("sha256").update(channelToken).digest("hex"));
}

export function tokenFile(config: string, name: string): string {
  if (!CONFIG_SUFFIX.test(config) || !NAME.test(name)) throw new Error("invalid token file");
  return `$HOME/${config}/commander-channel-${name}.token`;
}

export function runCommand(resume: { id: string; config: string } | "continue" | "new" | "signin", config = ".claude", flags: LaunchFlag[] = [], hooks?: { url: string; name: string }): string {
  let claude = "claude";
  if (typeof resume === "object") {
    if (!NATIVE_ID.test(resume.id) || !CONFIG_SUFFIX.test(resume.config)) throw new Error("invalid session id");
    config = resume.config;
    claude = `claude --resume ${resume.id}`;
  } else if (resume === "continue") claude = "claude --continue";
  if (!validFlags(flags) || (resume === "signin" && flags.length)) throw new Error("launch flags not allowed");
  const extra = flags.map(([f, v]) => (v === undefined ? ` ${f}` : ` ${f} '${v}'`)).join("");
  if (hooks && resume === "signin") throw new Error("a sign-in session has no hooks");
  // The token goes from its file into the environment, never onto a command line.
  const token = hooks ? `export ${HOOK_TOKEN_ENV}="$(cat "${tokenFile(config, hooks.name)}" 2>/dev/null)"; ` : "";
  const settings = hooks ? ` --settings '${nativeHooksSettings(hooks.url)}'` : "";
  // A window started from docker exec gets docker's default PATH: Claude Code's native installer uses ~/.local/bin.
  return `PATH="$HOME/.local/bin:$PATH"; ${token}exec ${accountEnv(config)} ${claude}${extra}${settings}`;
}

/** Whether one process (the old Claude Code) still runs: 1 alive, 0 gone. Read-only. */
export function aliveCommand(pid: number): string {
  if (!Number.isInteger(pid) || pid < 2 || pid > 99_999_999) throw new Error("invalid pid");
  return `if [ -d /proc/${pid} ] && tr '\\000' ' ' < /proc/${pid}/cmdline 2>/dev/null | grep -q claude; then r=1; else r=0; fi; tmux set-option -g @achan-alive $r`;
}

/**
 * The Agent Channel setting of one account folder for the session's folder (run with -c <folder>): the
 * SHA-256 of the token stored there (never the token), and Claude Code's own health check of the
 * "commander" server, which connects to Commander with exactly that setting. Read-only.
 */
export const MCPCK_BUFFER = "achan-00000000a0c4";
export function mcpCheckCommand(config: string): string {
  const env = accountEnv(config);
  return [
    `PATH="$HOME/.local/bin:$PATH"; o=$(mktemp) || exit 1; echo mcpcheck > "$o"`,
    `k=$(${env} claude mcp get commander 2>/dev/null | sed -n 's/.*Authorization: Bearer \\(acht_[A-Za-z0-9_-]\\{43\\}\\).*/\\1/p' | head -n 1)`,
    `[ -n "$k" ] && printf '%s' "$k" | sha256sum | cut -c1-64 | sed 's/^/token /' >> "$o"; k=`,
    `${env} claude mcp list 2>/dev/null | grep '^commander: ' | head -n 1 | cut -c1-300 >> "$o"`,
    `tmux load-buffer -b ${MCPCK_BUFFER} "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-mcpck $r`,
  ].join("; ");
}

/** Parses mcpCheckCommand's buffer. */
export function parseMcpCheck(text: string): { tokenHash: string | null; connected: boolean | null; line: string | null } {
  const lines = text.split("\n");
  if (lines[0] !== "mcpcheck") return { tokenHash: null, connected: null, line: null };
  const tok = lines.find((l) => /^token [0-9a-f]{64}$/.test(l));
  const status = lines.find((l) => l.startsWith("commander: ")) ?? null;
  return {
    tokenHash: tok ? tok.slice(6) : null,
    connected: status === null ? null : /Connected/.test(status) && !/Failed|Needs/i.test(status),
    line: status ? status.replace(/acht_[A-Za-z0-9_-]+/g, "acht_…").slice(0, 300) : null,
  };
}

/** Parks a session's pane (the old runtime is ended; nothing runs that could act or be typed into). */
export const PARK_COMMAND = "exec sleep 86400";

/** Native authentication status of one account folder, under the same scrubbed environment a start uses. */
export const AUTH_BUFFER = "achan-00000000a017";
export function authCommand(config: string): string {
  return `PATH="$HOME/.local/bin:$PATH"; o=$(mktemp) || exit 1; ${accountEnv(config)} claude auth status --json > "$o" 2>/dev/null; tmux load-buffer -b ${AUTH_BUFFER} "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-auth $r`;
}

/**
 * The Claude Code process in any pane of a session (not only the active one): its conversation id,
 * config folder and pid, plus its command line, into a buffer. r=2: no Claude Code process was found.
 */
export const SNAP_BUFFER = "achan-00000000a090";
export function snapCommand(name: string, withAge = true): string {
  if (!NAME.test(name)) throw new Error("invalid session name");
  // withAge: the header also carries the process's age in seconds (from /proc: uptime minus its start time),
  // so Commander can tell whether the runtime's last channel call came from this runtime or an earlier one.
  const age = withAge ? ` $(( $(cut -d. -f1 /proc/uptime) - $(sed 's/.*) //' /proc/$p/stat | cut -d' ' -f20) / $(getconf CLK_TCK 2>/dev/null || echo 100) ))` : "";
  return [
    `t=" $(tmux list-panes -s -t '=${name}' -F '#{pane_pid}' | tr '\\n' ' ')"; o=$(mktemp) || exit 1; r=2`,
    `for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; p=\${f##*/}; p=\${p%.json}; [ -d /proc/$p ] || continue; q=$p; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do case "$t" in *" $q "*) s=$(sed -n 's/.*"sessionId": *"\\([0-9a-f-]\\{36\\}\\)".*/\\1/p' "$f" | head -n 1); c=\${f%/sessions/*}; { echo "sid $s \${c##*/} $p${age}"; tr '\\000' '\\n' < /proc/$p/cmdline | head -c 8000; } > "$o" && r=0; break 2;; esac; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; done`,
    `[ $r = 0 ] && tmux load-buffer -b ${SNAP_BUFFER} "$o"; rm -f "$o"; tmux set-option -t '=${name}:' @achan-snap $r`,
  ].join("; ");
}

/**
 * Copies one conversation from one account folder to another and checks the copy byte for byte: its
 * transcript, its sidecar folder (subagents, tool results), and its file-history and session-env, which
 * --resume uses. The source is never changed. r: 0 copied; 3 no transcript in the source; 4 the target
 * already holds a different continuation of it (refused, nothing overwritten); 1 a copy failed.
 */
export const XFER_BUFFER = "achan-00000000a0f0";
export function xferCommand(id: string, from: string, to: string): string {
  if (!NATIVE_ID.test(id) || !CONFIG_SUFFIX.test(from) || !CONFIG_SUFFIX.test(to) || from === to) throw new Error("invalid transfer");
  return [
    `s="$HOME/${from}"; d="$HOME/${to}"; o=$(mktemp) || exit 1; n=0; r=0; echo "xfer ${id} ${from} ${to}" > "$o"`,
    `for f in "$s"/projects/*/${id}.jsonl; do [ -f "$f" ] || continue; n=$((n+1)); p=\${f%/*}; p=\${p##*/}; t="$d/projects/$p/${id}.jsonl"; if [ -f "$t" ] && ! cmp -s "$f" "$t" && ! head -c "$(wc -c < "$t")" "$f" | cmp -s - "$t"; then r=4; echo "conflict $p" >> "$o"; continue; fi; if mkdir -p "$d/projects/$p" && cp -p "$f" "$t" && cmp -s "$f" "$t"; then echo "copied $p $(wc -c < "$f")" >> "$o"; else r=1; fi; if [ -d "\${f%.jsonl}" ]; then cp -Rp "\${f%.jsonl}" "$d/projects/$p/" || r=1; echo "subagents $(ls "\${f%.jsonl}/subagents" 2>/dev/null | wc -l)" >> "$o"; fi; done`,
    `[ $n = 0 ] && r=3; for x in file-history session-env; do if [ -d "$s/$x/${id}" ]; then mkdir -p "$d/$x" && cp -Rp "$s/$x/${id}" "$d/$x/" && echo "copied $x" >> "$o" || r=1; fi; done`,
    `tmux load-buffer -b ${XFER_BUFFER} "$o"; rm -f "$o"; tmux set-option -g @achan-xfer $r`,
  ].join("; ");
}

/** The Claude accounts signed in for the container user: a config folder each (".claude", ".claude-x"). */
export const ACCOUNTS_BUFFER = "achan-00000000acc0";
export const ACCOUNTS_COMMAND = "o=$(mktemp) || exit 1; echo accounts > \"$o\"; for d in \"$HOME\"/.claude \"$HOME\"/.claude-*; do if [ -d \"$d\" ] && [ ! -L \"$d\" ]; then s=${d##*/}; j=\"$d/.claude.json\"; [ \"$s\" = .claude ] && j=\"$HOME/.claude.json\"; e=$(sed -n 's/.*\"emailAddress\": *\"\\([^\" ]*\\)\".*/\\1/p' \"$j\" 2>/dev/null | head -n 1); c=0; [ -f \"$d/.credentials.json\" ] && c=1; echo \"$s $c ${e:--}\" >> \"$o\"; fi; done; tmux load-buffer -b achan-00000000acc0 \"$o\"; r=$?; rm -f \"$o\"; tmux set-option -g @achan-acc $r";

/**
 * Every Claude Code process of the container user, with the account folder it runs under. Claude Code
 * registers each running process in <its config folder>/sessions/<pid>.json; a file whose process is gone
 * is skipped. For each: config folder, pid, conversation id, the tmux session it runs in on this tmux
 * server ("-" when none), and its working folder. Read-only.
 */
export const PROCS_BUFFER = "achan-00000000a0c0";
export const PROCS_COMMAND =
  `o=$(mktemp) || exit 1; echo procs > "$o"; P=" $(tmux list-panes -a -F '#{pane_pid}:#{session_name}' 2>/dev/null | tr '\\n' ' ')"; ` +
  `for f in "$HOME"/.claude*/sessions/[0-9]*.json; do [ -f "$f" ] || continue; p=\${f##*/}; p=\${p%.json}; [ -d /proc/$p ] || continue; c=\${f%/sessions/*}; c=\${c##*/}; s=$(sed -n 's/.*"sessionId": *"\\([0-9a-f-]\\{36\\}\\)".*/\\1/p' "$f" | head -n 1); w=$(readlink /proc/$p/cwd 2>/dev/null); t=-; q=$p; n=0; while [ -n "$q" ] && [ "$q" != 0 ] && [ $n -lt 8 ]; do for e in $P; do if [ "\${e%%:*}" = "$q" ]; then t=\${e#*:}; break 2; fi; done; q=$(sed 's/.*) //' /proc/$q/stat 2>/dev/null | cut -d' ' -f2); n=$((n+1)); done; echo "proc $c $p \${s:--} $t \${w:--}" >> "$o"; done; ` +
  `tmux load-buffer -b ${PROCS_BUFFER} "$o"; r=$?; rm -f "$o"; tmux set-option -g @achan-procs $r`;

export interface AccountProcess {
  config: string;
  pid: number;
  sessionId: string | null;
  /** tmux session on that server; null = not in a tmux session there. */
  tmuxSession: string | null;
  cwd: string | null;
}

/** Parses PROCS_COMMAND's buffer. */
export function parseProcs(text: string): AccountProcess[] {
  const out: AccountProcess[] = [];
  for (const line of text.split("\n").slice(1)) {
    const m = /^proc (\S+) (\d{1,8}) (\S+) (\S+) (.*)$/.exec(line.trim());
    if (!m || !CONFIG_SUFFIX.test(m[1]!)) continue;
    out.push({ config: m[1]!, pid: Number(m[2]), sessionId: NATIVE_ID.test(m[3]!) ? m[3]! : null, tmuxSession: m[4] !== "-" ? m[4]!.slice(0, 64) : null, cwd: m[5] && m[5] !== "-" ? m[5].slice(0, 500) : null });
  }
  return out.slice(0, 200);
}

/** A sign-in session's tmux name for the account folder ".claude-<slug>". */
export const SIGNIN_PREFIX = "signin-";
export const ACCOUNT_SLUG = /^[a-z0-9]{1,20}$/;

/** Parses ACCOUNTS_COMMAND's buffer. */
export function parseAccounts(text: string): Array<{ config: string; signedIn: boolean; email: string | null }> {
  const out: Array<{ config: string; signedIn: boolean; email: string | null }> = [];
  for (const line of text.split("\n").slice(1)) {
    const [config = "", c = "", e = ""] = line.trim().split(" ");
    if (!CONFIG_SUFFIX.test(config) || out.some((x) => x.config === config)) continue;
    out.push({ config, signedIn: c === "1", email: e && e !== "-" && /^[^\s@]{1,80}@[^\s@]{1,120}$/.test(e) ? e : null });
  }
  return out;
}
