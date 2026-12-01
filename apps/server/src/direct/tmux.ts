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
 * What runs in the session's pane: Claude Code continuing that conversation (--resume ID), or the
 * folder's latest one (--continue), or a new one, under a config folder in $HOME (one per Claude
 * account: ".claude" is the default sign-in, ".claude-x" another). `moveFrom`: the conversation's file
 * is first copied from that config folder (switching the session to another account; only the
 * conversation, never sign-in data). A shell follows, so the session stays open after Claude Code
 * exits; "signin" (a session to sign an account in once) ends with Claude Code.
 */
export function runCommand(resume: { id: string; config: string; moveFrom?: string } | "continue" | "new" | "signin", config = ".claude"): string {
  let claude: string;
  let move = "";
  if (typeof resume === "object") {
    if (!NATIVE_ID.test(resume.id) || !CONFIG_SUFFIX.test(resume.config)) throw new Error("invalid session id");
    config = resume.config;
    claude = `claude --resume ${resume.id}`;
    if (resume.moveFrom !== undefined) {
      if (!CONFIG_SUFFIX.test(resume.moveFrom) || resume.moveFrom === config) throw new Error("invalid account folder");
      move = `for f in "$HOME/${resume.moveFrom}"/projects/*/${resume.id}.jsonl; do [ -f "$f" ] || continue; p=\${f%/*}; p=\${p##*/}; mkdir -p "$HOME/${config}/projects/$p" && cp -p "$f" "$HOME/${config}/projects/$p/"; [ ! -d "\${f%.jsonl}" ] || cp -Rp "\${f%.jsonl}" "$HOME/${config}/projects/$p/"; done; `;
    }
  } else claude = resume === "continue" ? "claude --continue" : "claude";
  if (!CONFIG_SUFFIX.test(config)) throw new Error("invalid account folder");
  const env = config === ".claude" ? "" : `CLAUDE_CONFIG_DIR="$HOME/${config}" `;
  // A window started from docker exec gets docker's default PATH: Claude Code's native installer uses ~/.local/bin.
  return `PATH="$HOME/.local/bin:$PATH"; ${move}${env}${claude}${resume === "signin" ? "" : `; exec "\${SHELL:-/bin/sh}"`}`;
}

/** The Claude accounts signed in for the container user: a config folder each (".claude", ".claude-x"). */
export const ACCOUNTS_BUFFER = "achan-00000000acc0";
export const ACCOUNTS_COMMAND = "o=$(mktemp) || exit 1; echo accounts > \"$o\"; for d in \"$HOME\"/.claude \"$HOME\"/.claude-*; do if [ -d \"$d\" ] && [ ! -L \"$d\" ]; then s=${d##*/}; j=\"$d/.claude.json\"; [ \"$s\" = .claude ] && j=\"$HOME/.claude.json\"; e=$(sed -n 's/.*\"emailAddress\": *\"\\([^\" ]*\\)\".*/\\1/p' \"$j\" 2>/dev/null | head -n 1); c=0; [ -f \"$d/.credentials.json\" ] && c=1; echo \"$s $c ${e:--}\" >> \"$o\"; fi; done; tmux load-buffer -b achan-00000000acc0 \"$o\"; r=$?; rm -f \"$o\"; tmux set-option -g @achan-acc $r";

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
