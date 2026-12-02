import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { githubRepoFromUrl } from "../github/bindings";

/*
 * The GLM coder lane (plusINTRANET ADR-039): a service in its own container, not a tmux session.
 * The Team Lead writes request files into the work folder's .doc/requests/code; the service in the
 * lane container picks each one up, clones the repository into <base>/wt/<id>, runs a GLM Claude
 * Code round with one role (backend-dev, frontend-dev, ...) and writes <id>.outcome next to the
 * request. Commander reads only what its own account can already read: the request folder, the
 * clones, the lane's trusted main checkout and its scripts. Never the runner folder's secrets; the
 * per-round logs only if root made that folder passable (its log folder is world-readable).
 */

export interface LaneRound {
  id: string;
  state: "queued" | "working" | "answered";
  summary: string;
  role: string | null;
  branch: string | null;
  requestedAt: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  /** Commits of the round so far (newest first), and files changed but not committed. */
  commits: string[];
  uncommitted: number | null;
  log: string[] | null;
  outcome: string | null;
  /** When the <id>.outcome file was written (its mtime: inferred), null while there is none. */
  outcomeAt: string | null;
}

export interface LaneView {
  name: string;
  /** Service heartbeat: the trusted main checkout is fetched every few minutes while it runs. */
  heartbeatAt: string | null;
  alive: boolean | null;
  paused: string | null;
  parallel: number | null;
  dailyCap: number | null;
  startedToday: number;
  rounds: LaneRound[];
  /** Root command that lets Commander read the per-round logs, when it cannot yet. */
  logFix: string | null;
  /** When these files were read, and what each time comes from (all file mtimes: inferred, not reported by the lane). */
  observedAt: string;
  evidence: { heartbeat: string; rounds: string };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ALIVE_MS = 15 * 60_000;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-c", "safe.directory=*", "-C", cwd, ...args], { timeout: 4000, maxBuffer: 256 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

const iso = (ms: number | undefined | null) => (ms ? new Date(ms).toISOString() : null);
const mtime = (p: string) => stat(p).then((s) => s.mtimeMs).catch(() => null);
const readText = (p: string, max = 16_384) => readFile(p, "utf8").then((t) => t.slice(-max)).catch(() => null);
const readHead = (p: string, max = 16_384) => readFile(p, "utf8").then((t) => t.slice(0, max)).catch(() => null);

/** "key: value" lines (YAML front matter or plain) from a request file. Pure, for tests. */
export function requestFields(text: string): { summary: string; role: string | null; branch: string | null } {
  const field = (k: string) => new RegExp(`^\\s*${k}\\s*[:=]\\s*["']?([^"'\\n]+?)["']?\\s*$`, "im").exec(text)?.[1]?.trim() ?? null;
  const title = field("title") ?? field("summary") ?? field("task");
  const firstLine = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find((l) => l && l !== "---" && !/^[A-Za-z_-]+\s*[:=]/.test(l));
  return { summary: (title ?? firstLine ?? "").slice(0, 200), role: field("role") ?? field("agent"), branch: field("branch") };
}

/** lanes.glm_coder.enabled from .plan/config.yaml (null when it says nothing). Pure, for tests. */
export function laneEnabled(yaml: string): boolean | null {
  const m = /^([ \t]*)glm_coder:[ \t]*\n((?:\1[ \t]+.*(?:\n|$))*)/m.exec(yaml);
  const v = m ? /^[ \t]+enabled:[ \t]*(\S+)/m.exec(m[2]!)?.[1] : undefined;
  return v === undefined ? null : v === "true";
}

/** A lane default as its scripts set it (": ${GLM_X:=v}" or "GLM_X=v"). Pure, for tests. */
export function scriptSetting(text: string, name: string): string | null {
  const m = new RegExp(`\\$\\{${name}:=([^}]*)\\}|^[ \\t]*${name}=([^\\s#]*)`, "m").exec(text);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

/** The GLM lane serving a work folder's repository on this machine, if there is one. */
export async function readGlmLane(base: string, workdir: string, now = Date.now()): Promise<LaneView | null> {
  if ((await mtime(path.join(base, "bin", "glm-coder-serve.sh"))) === null) return null;
  const requests = path.join(workdir, ".doc", "requests", "code");
  if ((await mtime(requests)) === null) return null;
  // Only the lane of this repository: its trusted checkout and the work folder share an origin.
  const [laneOrigin, ownOrigin] = await Promise.all([git(path.join(base, "main"), ["config", "--get", "remote.origin.url"]), git(workdir, ["config", "--get", "remote.origin.url"])]);
  const a = laneOrigin ? githubRepoFromUrl(laneOrigin) : null;
  const b = ownOrigin ? githubRepoFromUrl(ownOrigin) : null;
  if (a && b && a.toLowerCase() !== b.toLowerCase()) return null;

  const scripts = `${(await readHead(path.join(base, "bin", "glm-coder-env.sh"))) ?? ""}\n${(await readHead(path.join(base, "bin", "glm-coder-common.sh"), 64_000)) ?? ""}`;
  const num = (n: string) => {
    const v = Number(scriptSetting(scripts, n));
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const heartbeat = await mtime(path.join(base, "main", ".git", "FETCH_HEAD"));
  const stop = (await mtime(path.join(base, "STOP"))) !== null;
  const enabled = laneEnabled((await readHead(path.join(base, "main", ".plan", "config.yaml"), 64_000)) ?? "");
  const logDir = path.join(base, "runner", "log");
  const logsReadable = await stat(logDir).then(
    () => true,
    () => false,
  );

  const names = await readdir(requests).catch(() => [] as string[]);
  const ids = names.filter((n) => ID.test(n) && !/\.(outcome|lock|tmp)$|~$/.test(n));
  const outcomes = new Set(names.filter((n) => n.endsWith(".outcome")).map((n) => n.slice(0, -".outcome".length)));
  const today = new Date(now).toISOString().slice(0, 10);
  let startedToday = 0;
  const rounds = await Promise.all(
    ids.map(async (id): Promise<LaneRound> => {
      const file = path.join(requests, id);
      const wt = path.join(base, "wt", id);
      const [text, reqAt, wtStat, outAt] = await Promise.all([readHead(file), mtime(file), stat(wt).catch(() => null), outcomes.has(id) ? mtime(`${file}.outcome`) : Promise.resolve(null)]);
      const f = requestFields(text ?? "");
      const state: LaneRound["state"] = outcomes.has(id) ? "answered" : wtStat ? "working" : "queued";
      const born = wtStat ? wtStat.birthtimeMs || wtStat.ctimeMs : null;
      if (born && new Date(born).toISOString().slice(0, 10) === today) startedToday++;
      let commits: string[] = [];
      let uncommitted: number | null = null;
      let branch = f.branch;
      let updated = outAt ?? wtStat?.mtimeMs ?? null;
      if (wtStat && state === "working") {
        const [log, status, head, last] = await Promise.all([
          git(wt, ["log", "--format=%s", "-5", "HEAD", "--not", "--remotes=origin"]),
          git(wt, ["status", "--porcelain"]),
          git(wt, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
          git(wt, ["log", "-1", "--format=%ct"]),
        ]);
        commits = (log ?? "").split("\n").filter(Boolean).map((s) => s.slice(0, 160));
        uncommitted = status === null ? null : status.split("\n").filter(Boolean).length;
        branch = head?.trim() || branch;
        const ct = Number(last?.trim()) * 1000;
        if (ct > (updated ?? 0)) updated = ct;
      }
      const tail = logsReadable && state !== "queued" ? await readText(path.join(logDir, `${id}.log`), 8_000) : null;
      const outcome = outAt !== null ? await readHead(`${file}.outcome`, 4000) : null;
      return {
        id,
        state,
        summary: f.summary || id,
        role: f.role,
        branch: branch ?? null,
        requestedAt: iso(reqAt),
        startedAt: iso(born),
        updatedAt: iso(updated),
        commits,
        uncommitted,
        log: tail === null ? null : tail.replace(/\r/g, "").split("\n").map((l) => l.trimEnd().slice(0, 240)).filter(Boolean).slice(-6),
        outcome: outcome === null ? null : outcome.trim().split("\n").filter(Boolean).slice(0, 3).join(" ").slice(0, 300),
        outcomeAt: iso(outAt),
      };
    }),
  );
  const order = { working: 0, queued: 1, answered: 2 } as const;
  rounds.sort((x, y) => order[x.state] - order[y.state] || (y.updatedAt ?? y.requestedAt ?? "").localeCompare(x.updatedAt ?? x.requestedAt ?? ""));
  return {
    name: "glm-coder",
    heartbeatAt: iso(heartbeat),
    alive: heartbeat === null ? null : now - heartbeat < ALIVE_MS,
    paused: stop ? `the STOP file ${path.join(base, "STOP")} exists` : enabled === false ? "lanes.glm_coder.enabled is not true in .plan/config.yaml on main" : null,
    parallel: num("GLM_MAX_PARALLEL"),
    dailyCap: num("GLM_DAILY_CAP"),
    startedToday,
    rounds: [...rounds.filter((r) => r.state !== "answered"), ...rounds.filter((r) => r.state === "answered").slice(0, 5)],
    logFix: logsReadable ? null : `setfacl -m u:${process.env.USER || "modarai"}:x ${path.join(base, "runner")}`,
    observedAt: new Date(now).toISOString(),
    evidence: {
      heartbeat: `mtime of ${path.join(base, "main", ".git", "FETCH_HEAD")} (the service fetches main every few minutes)`,
      rounds: `request files in ${requests}, clones in ${path.join(base, "wt")}, <id>.outcome files (mtimes)`,
    },
  };
}

export interface LaneScreen {
  /** "serve" (the service's own log) or a round's request id. */
  target: string;
  /** The log's last lines, when Commander may read the lane's log folder. */
  log: string[] | null;
  logAt: string | null;
  /** What the round has done so far, from its clone (always readable). */
  activity: string[];
  logFix: string | null;
}

/** A read-only "screen" of the lane: its service log, or one round's log and clone activity. */
export async function readLaneScreen(base: string, target: string, lines = 400): Promise<LaneScreen | null> {
  if (target !== "serve" && !ID.test(target)) return null;
  const logDir = path.join(base, "runner", "log");
  const file = path.join(logDir, target === "serve" ? "serve.log" : `${target}.log`);
  const readable = await stat(logDir).then(
    () => true,
    () => false,
  );
  const text = readable ? await readText(file, 256_000) : null;
  const log = text === null ? null : text.replace(/\r/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").map((l) => l.trimEnd().slice(0, 400)).slice(-lines);
  while (log && log.length && !log[log.length - 1]) log.pop();
  let activity: string[] = [];
  if (target !== "serve") {
    const wt = path.join(base, "wt", target);
    const [commits, status] = await Promise.all([
      git(wt, ["log", "--format=%h %ad  %s", "--date=format:%H:%M", "-30", "HEAD", "--not", "--remotes=origin"]),
      git(wt, ["status", "--short"]),
    ]);
    activity = [
      ...(commits ? commits.split("\n").filter(Boolean).map((l) => `commit ${l}`) : []),
      ...(status ? status.split("\n").filter(Boolean).slice(0, 50).map((l) => `changing ${l.trim()}`) : []),
    ];
  }
  return { target, log, logAt: iso(text === null ? null : await mtime(file)), activity, logFix: readable ? null : `setfacl -m u:${process.env.USER || "modarai"}:x ${path.join(base, "runner")}` };
}
