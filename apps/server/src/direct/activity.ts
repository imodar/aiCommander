import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

/*
 * The live agent tree: what every Claude Code session and each of its subagents is doing right now,
 * read passively from Claude Code's own transcript files (<config>/projects/<key>/<session>.jsonl and
 * <session>/subagents/agent-<id>.jsonl with its agent-<id>.meta.json). Nothing is installed in a
 * session and nothing is typed: no hooks, no prompts, no model call. A file Commander cannot read
 * shows as "unknown", never as idle.
 */

export interface ToolCall {
  name: string;
  /** The tool's first telling input (description, command, file, pattern), shortened. */
  detail: string | null;
}

/** One step of the plan a session keeps (TodoWrite list, or the TaskCreate/TaskUpdate tasks). */
export interface PlanItem {
  id: string;
  text: string;
  /** Present-tense form Claude Code shows while the step runs. */
  active: string | null;
  status: "pending" | "in_progress" | "completed";
}

/** Tokens a session used, read from its transcript (each message counted once). */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Tokens in the context window at the last reply (input + cache read + cache write). */
  context: number | null;
}

export interface AgentNode {
  /** session: a Claude Code process; subagent: a Task/Agent run inside it. */
  kind: "session" | "subagent";
  id: string;
  /** tmux session name for a session; the agent type for a subagent. */
  name: string;
  /** What it is working on: the session's title, or the subagent's task description. */
  title: string | null;
  /** The last request it was given, shortened. */
  lastPrompt: string | null;
  /** The to-do item marked in progress, when the session keeps a to-do list. */
  currentStep: string | null;
  lastTool: ToolCall | null;
  model: string | null;
  /** The session's to-do list / tasks, in order (empty when it keeps none). */
  plan: PlanItem[];
  usage: Usage | null;
  /** Seconds since its transcript last changed (null = unknown). */
  idleSeconds: number | null;
  state: "working" | "idle" | "done" | "unknown";
  children: AgentNode[];
}

export interface SessionActivity {
  /** tmux session the process runs in on that source; null = not in a tmux session there. */
  tmuxSession: string | null;
  config: string;
  sessionId: string;
  node: AgentNode;
}

const WORKING_SECONDS = 45;
const SUB_STALE_SECONDS = 20 * 60;

/** A JSON string body (between the quotes) back to text; tolerant of a cut at the end. */
function unjson(s: string): string {
  try {
    return JSON.parse(`"${s}"`) as string;
  } catch {
    return s.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}
const STR = String.raw`"((?:[^"\\]|\\.)*)`;
const short = (s: string | null | undefined, n: number): string | null => {
  if (!s) return null;
  const t = s.replace(/\s+/g, " ").trim();
  return t ? (t.length > n ? `${t.slice(0, n - 1)}…` : t) : null;
};

/** Wrappers Claude Code puts in user lines that are not the person's words. */
function cleanPrompt(text: string): string | null {
  const t = text
    .replace(/<command-(?:name|message|args)>[\s\S]*?<\/command-(?:name|message|args)>/g, " ")
    .replace(/<local-command-std(?:out|err)>[\s\S]*?<\/local-command-std(?:out|err)>/g, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ")
    .trim();
  if (!t || t.startsWith("Caveat:") || t.startsWith("[Request interrupted")) return null;
  return t;
}

export interface LineSummary {
  title: string | null;
  customTitle: string | null;
  lastPrompt: string | null;
  currentStep: string | null;
  lastTool: ToolCall | null;
  model: string | null;
  /** The last assistant line ended its turn (stop_reason end_turn) with nothing after it. */
  ended: boolean;
  /** tool_use ids whose result arrived. */
  results: Set<string>;
  todos: PlanItem[] | null;
  tasks: Map<string, PlanItem>;
  /** TaskCreate calls waiting for their result (which carries the task number), by tool_use id. */
  creates: Map<string, PlanItem>;
  createdBy: Set<string>;
  usage: Usage | null;
  lastMsg: { id: string; v: [number, number, number, number] } | null;
}

export function emptySummary(): LineSummary {
  return { title: null, customTitle: null, lastPrompt: null, currentStep: null, lastTool: null, model: null, ended: false, results: new Set(), todos: null, tasks: new Map(), creates: new Map(), createdBy: new Set(), usage: null, lastMsg: null };
}

/** A summary carried over to the next incremental fold (its maps copied, not shared). */
export function copySummary(s: LineSummary): LineSummary {
  return { ...s, results: new Set(s.results), todos: s.todos ? s.todos.map((t) => ({ ...t })) : null, tasks: new Map([...s.tasks].map(([k, v]) => [k, { ...v }])), creates: new Map(s.creates), createdBy: new Set(s.createdBy), usage: s.usage ? { ...s.usage } : null };
}

const STATUS = (s: string | undefined): PlanItem["status"] | null => (s === "pending" || s === "in_progress" || s === "completed" ? s : null);

/** The plan a summary holds now: the tasks when the session uses them, else its to-do list. */
export function planOf(s: LineSummary): PlanItem[] {
  if (s.tasks.size) return [...s.tasks.values()].sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id)).slice(0, 60);
  return (s.todos ?? []).slice(0, 60);
}

function stepOf(s: LineSummary): string | null {
  const doing = planOf(s).find((t) => t.status === "in_progress");
  return doing ? short(doing.active ?? doing.text, 140) : null;
}

const num = (line: string, key: string): number => {
  const all = [...line.matchAll(new RegExp(`"${key}":([0-9]{1,12})`, "g"))];
  return all.length ? Number(all.at(-1)![1]) : 0;
};

function addUsage(into: LineSummary, line: string): void {
  if (!line.includes('"usage":')) return;
  const id = /"id":"(msg_[A-Za-z0-9_]{1,80})"/.exec(line)?.[1];
  if (!id) return;
  const v: [number, number, number, number] = [num(line, "input_tokens"), num(line, "output_tokens"), num(line, "cache_read_input_tokens"), num(line, "cache_creation_input_tokens")];
  const u = into.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, context: null };
  // Claude Code writes one line per content block of a message, each with the message's usage: count it once.
  if (into.lastMsg?.id === id) {
    const p = into.lastMsg.v;
    u.input -= p[0];
    u.output -= p[1];
    u.cacheRead -= p[2];
    u.cacheWrite -= p[3];
  }
  u.input += v[0];
  u.output += v[1];
  u.cacheRead += v[2];
  u.cacheWrite += v[3];
  u.context = v[0] + v[2] + v[3];
  into.usage = u;
  into.lastMsg = { id, v };
}

/** TaskCreate / TaskUpdate / TodoWrite calls in an assistant line. */
function addPlanCalls(into: LineSummary, line: string): void {
  for (const m of line.matchAll(/"type":"tool_use","id":"([^"]{1,80})","name":"(TodoWrite|TaskCreate|TaskUpdate)","input":/g)) {
    const input = line.slice(m.index + m[0].length, m.index + m[0].length + 8000);
    const [, useId, name] = m;
    if (name === "TodoWrite") {
      const items = [...input.matchAll(new RegExp(`\\{"content":${STR}","status":"(\\w+)"(?:,"activeForm":${STR}")?`, "g"))];
      into.todos = items.map((t, i) => ({ id: String(i + 1), text: short(unjson(t[1]!), 200) ?? "", active: t[3] ? short(unjson(t[3]), 200) : null, status: STATUS(t[2]) ?? "pending" })).filter((t) => t.text);
    } else if (name === "TaskCreate") {
      if (into.createdBy.has(useId!) || into.creates.has(useId!)) continue;
      const subject = new RegExp(`"subject":${STR}`).exec(input);
      if (!subject) continue;
      const active = new RegExp(`"activeForm":${STR}`).exec(input);
      into.creates.set(useId!, { id: "", text: short(unjson(subject[1]!), 200) ?? "", active: active ? short(unjson(active[1]!), 200) : null, status: "pending" });
      if (into.creates.size > 100) into.creates.delete(into.creates.keys().next().value!);
    } else {
      const id = /"taskId":"?([0-9A-Za-z_-]{1,40})"?/.exec(input)?.[1];
      const t = id ? into.tasks.get(id) : undefined;
      if (!id || !t) continue;
      const st = /"status":"([a-z_]{1,20})"/.exec(input)?.[1];
      if (st === "deleted") into.tasks.delete(id);
      else if (STATUS(st)) t.status = STATUS(st)!;
      const subject = new RegExp(`"subject":${STR}`).exec(input);
      if (subject) t.text = short(unjson(subject[1]!), 200) ?? t.text;
      const active = new RegExp(`"activeForm":${STR}`).exec(input);
      if (active) t.active = short(unjson(active[1]!), 200);
    }
  }
}

/** Results of TaskCreate calls ("Task #3 created ...") in a user line: the task gets its number. */
function addPlanResults(into: LineSummary, line: string): void {
  if (!into.creates.size || !line.includes("created")) return;
  const ids = [...line.matchAll(/"tool_use_id":"([^"]{1,80})"/g)];
  ids.forEach((m, i) => {
    const c = into.creates.get(m[1]!);
    if (!c) return;
    const end = ids[i + 1]?.index ?? line.length;
    const n = /Task #([0-9]{1,6}) created/.exec(line.slice(m.index, end))?.[1];
    if (!n) return;
    into.creates.delete(m[1]!);
    into.createdBy.add(m[1]!);
    if (!into.tasks.has(n)) into.tasks.set(n, { ...c, id: n });
  });
}

function toolDetail(input: string): string | null {
  for (const k of ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt", "skill"]) {
    const m = new RegExp(`"${k}":${STR}`).exec(input);
    if (m) return short(unjson(m[1]!), 120);
  }
  return null;
}

/**
 * Folds transcript lines (oldest first) into what they say about the agent now. Lines may be cut
 * (the reader keeps only their start), so fields are found with patterns, not by parsing whole lines.
 */
export function foldLines(lines: Iterable<string>, into: LineSummary = emptySummary()): LineSummary {
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    // Key order inside a line is not relied on (a cut line may have lost its top-level "type"): title
    // lines are small and carry their own key; conversation lines are told apart by the message role.
    const type = line.length < 2000 && /^\{"type":"(ai-title|custom-title|summary)"/.test(line)
      ? /^\{"type":"([a-z-]+)"/.exec(line)![1]
      : /"type":"ai-title"/.test(line) && line.includes('"aiTitle":')
        ? "ai-title"
        : /"type":"custom-title"/.test(line) && line.includes('"customTitle":')
          ? "custom-title"
          : /"role":"(user|assistant)"/.exec(line)?.[1];
    if (type === "ai-title") {
      const m = new RegExp(`"aiTitle":${STR}`).exec(line);
      if (m) into.title = short(unjson(m[1]!), 120);
      continue;
    }
    if (type === "custom-title") {
      const m = new RegExp(`"customTitle":${STR}`).exec(line);
      if (m) into.customTitle = short(unjson(m[1]!), 120);
      continue;
    }
    if (type === "summary") {
      const m = new RegExp(`"summary":${STR}`).exec(line);
      if (m && !into.title) into.title = short(unjson(m[1]!), 120);
      continue;
    }
    if (type === "user") {
      for (const r of line.matchAll(/"tool_use_id":"([^"]{1,80})"/g)) into.results.add(r[1]!);
      addPlanResults(into, line);
      if (line.includes('"tool_result"') || line.includes('"isMeta":true') || line.includes('"isCompactSummary":true')) continue;
      const m = new RegExp(`"role":"user","content":${STR}`).exec(line) ?? new RegExp(`"type":"text","text":${STR}`).exec(line);
      const p = m ? cleanPrompt(unjson(m[1]!)) : null;
      if (p) {
        into.lastPrompt = short(p, 200);
        into.ended = false;
      }
      continue;
    }
    if (type === "assistant") {
      const model = /"model":"([^"]{1,80})"/.exec(line)?.[1];
      if (model && model !== "<synthetic>") into.model = model;
      const uses = [...line.matchAll(/"type":"tool_use","id":"([^"]{1,80})","name":"([^"]{1,80})","input":/g)];
      const last = uses.at(-1);
      if (last) {
        const input = line.slice(last.index + last[0].length, last.index + last[0].length + 4000);
        into.lastTool = { name: last[2]!, detail: toolDetail(input) };
      }
      addPlanCalls(into, line);
      into.currentStep = stepOf(into);
      addUsage(into, line);
      into.ended = /"stop_reason":"end_turn"/.test(line);
    }
  }
  return into;
}

function stateOf(idle: number | null, ended: boolean): AgentNode["state"] {
  if (idle === null) return "unknown";
  if (ended) return "idle";
  return idle <= WORKING_SECONDS ? "working" : "idle";
}

export interface SubRaw {
  agentId: string;
  /** Path below subagents/ (nested folders kept). */
  rel: string;
  /** Seconds. */
  mtime: number;
  meta: { agentType?: string; description?: string; parentAgentId?: string; toolUseId?: string } | null;
  lines: string[];
}

/** Builds the session node and its subagent tree. `now` and `mtime` in seconds. */
export function buildNode(o: { name: string; sessionId: string; mtime: number | null; now: number; summary: LineSummary; subs: SubRaw[] }): AgentNode {
  const idle = o.mtime === null ? null : Math.max(0, Math.round(o.now - o.mtime));
  const s = o.summary;
  const root: AgentNode = {
    kind: "session",
    id: o.sessionId,
    name: o.name,
    title: s.customTitle ?? s.title ?? s.lastPrompt,
    lastPrompt: s.lastPrompt,
    currentStep: s.currentStep,
    lastTool: s.lastTool,
    model: s.model,
    plan: planOf(s),
    usage: s.usage,
    idleSeconds: idle,
    state: stateOf(idle, s.ended),
    children: [],
  };
  const byId = new Map<string, AgentNode>();
  const parents = new Map<string, string | undefined>();
  for (const sub of o.subs) {
    const f = foldLines(sub.lines);
    const subIdle = Math.max(0, Math.round(o.now - sub.mtime));
    const finished = !!(sub.meta?.toolUseId && s.results.has(sub.meta.toolUseId)) || f.ended;
    // Old ones are left out: finished ones after a while, unfinished ones that stopped long ago.
    if (subIdle > SUB_STALE_SECONDS) continue;
    const node: AgentNode = {
      kind: "subagent",
      id: sub.agentId,
      name: short(sub.meta?.agentType, 60) ?? "subagent",
      title: short(sub.meta?.description, 140) ?? f.lastPrompt,
      lastPrompt: f.lastPrompt,
      currentStep: f.currentStep,
      lastTool: f.lastTool,
      model: f.model,
      plan: planOf(f),
      usage: f.usage,
      idleSeconds: subIdle,
      state: finished ? "done" : subIdle <= WORKING_SECONDS * 2 ? "working" : "idle",
      children: [],
    };
    byId.set(sub.agentId, node);
    parents.set(sub.agentId, sub.meta?.parentAgentId);
  }
  for (const [id, node] of byId) {
    const p = parents.get(id);
    (p && p !== id && byId.has(p) ? byId.get(p)!.children : root.children).push(node);
  }
  const order = (a: AgentNode, b: AgentNode) => (a.state === "done" ? 1 : 0) - (b.state === "done" ? 1 : 0) || (a.idleSeconds ?? 1e9) - (b.idleSeconds ?? 1e9);
  const sortAll = (n: AgentNode) => {
    n.children.sort(order);
    n.children.forEach(sortAll);
  };
  sortAll(root);
  // A session whose subagents are running is working, even if its own file is quiet (it waits on them).
  if (root.state === "idle" && !s.ended && [...byId.values()].some((n) => n.state === "working")) root.state = "working";
  return root;
}

/**
 * Parses what ACTIVITY_COMMAND (tmux.ts) printed in a session's own tmux server:
 * `activity <now>`, then per Claude Code process `@@proc <config> <pid> <session id> <tmux|->`,
 * `@@main <mtime>` and its transcript lines, `@@sub <mtime> <rel path>`, the meta line and its lines.
 */
export function parseActivity(text: string): SessionActivity[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const head = /^activity ([0-9]{1,12})$/.exec(lines[0] ?? "");
  if (!head) return [];
  const now = Number(head[1]);
  const out: SessionActivity[] = [];
  interface Cur {
    config: string;
    sid: string;
    tmux: string | null;
    mtime: number | null;
    usage: Usage | null;
    main: string[];
    subs: SubRaw[];
    sub: SubRaw | null;
    metaNext: boolean;
  }
  let cur: Cur | null = null;
  const flush = () => {
    const c = cur as Cur | null;
    if (!c) return;
    const name = c.tmux ?? `${c.config} ${c.sid.slice(0, 8)}`;
    const summary = foldLines(c.main);
    // The whole transcript's usage (counted in the session's shell) beats what the last lines show.
    if (c.usage) summary.usage = { ...c.usage, context: c.usage.context ?? summary.usage?.context ?? null };
    out.push({ tmuxSession: c.tmux, config: c.config, sessionId: c.sid, node: buildNode({ name, sessionId: c.sid, mtime: c.mtime, now, summary, subs: c.subs }) });
    cur = null;
  };
  for (const l of lines.slice(1)) {
    let m: RegExpExecArray | null;
    if ((m = /^@@proc (\.claude[A-Za-z0-9._-]{0,40}) ([0-9]{1,8}) ([0-9a-f-]{36}) (\S{1,64})$/.exec(l))) {
      flush();
      const sid = m[3]!;
      // The same conversation can be listed twice (a stale pid file): keep the first.
      if (out.some((x) => x.sessionId === sid)) continue;
      cur = { config: m[1]!, sid, tmux: m[4] === "-" ? null : m[4]!, mtime: null, usage: null, main: [], subs: [], sub: null, metaNext: false };
      continue;
    }
    const c = cur as Cur | null;
    if (!c) continue;
    if ((m = /^@@main ([0-9]{1,12})$/.exec(l))) {
      c.mtime = Number(m[1]);
      c.sub = null;
      continue;
    }
    if (!c.sub && (m = /^@@usage ([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,12}) ([0-9]{1,12})$/.exec(l))) {
      const ctx = Number(m[5]);
      c.usage = { input: Number(m[1]), output: Number(m[2]), cacheRead: Number(m[3]), cacheWrite: Number(m[4]), context: ctx > 0 ? ctx : null };
      continue;
    }
    if ((m = /^@@sub ([0-9]{1,12}) ((?:[A-Za-z0-9._-]{1,80}\/){0,4}agent-([A-Za-z0-9._-]{1,80})\.jsonl)$/.exec(l))) {
      c.sub = { agentId: m[3]!, rel: m[2]!, mtime: Number(m[1]), meta: null, lines: [] };
      c.subs.push(c.sub);
      c.metaNext = true;
      continue;
    }
    if (c.sub && c.metaNext) {
      c.metaNext = false;
      try {
        c.sub.meta = l.trim() ? (JSON.parse(l) as SubRaw["meta"]) : null;
      } catch {
        c.sub.meta = null;
      }
      continue;
    }
    (c.sub ? c.sub.lines : c.main).push(l);
  }
  flush();
  return out;
}

// ---- Commander's own sessions: the files are on this machine, read directly ----

interface FileState {
  size: number;
  mtimeMs: number;
  summary: LineSummary;
}
const MAX_FIRST_READ = 4 * 1024 * 1024;
const CUT = 3000;

/** Reads a transcript incrementally (only what was appended since the last look) and folds it. */
export class TranscriptReader {
  private files = new Map<string, FileState>();

  private async fold(file: string): Promise<FileState | null> {
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) return null;
    const prev = this.files.get(file);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev;
    const continuing = !!prev && st.size >= prev.size;
    const from = continuing ? prev.size : Math.max(0, st.size - MAX_FIRST_READ);
    const buf = Buffer.alloc(st.size - from);
    const fh = await open(file, "r");
    try {
      await fh.read(buf, 0, buf.length, from);
    } finally {
      await fh.close();
    }
    // Whole lines only: a partial last line waits for the next look; a first read that starts mid-file drops its partial first line.
    const end = buf.lastIndexOf(0x0a);
    let start = 0;
    if (!continuing && from > 0) start = buf.indexOf(0x0a) + 1;
    const usable = end >= start ? buf.subarray(start, end).toString("utf8") : "";
    const summary = continuing ? copySummary(prev.summary) : emptySummary();
    if (usable) foldLines(usable.split("\n").map((x) => x.slice(0, CUT)), summary);
    const next: FileState = { size: end >= 0 ? from + end + 1 : from, mtimeMs: st.mtimeMs, summary };
    this.files.set(file, next);
    if (this.files.size > 200) this.files.delete(this.files.keys().next().value!);
    return next;
  }

  /** The tree of one conversation under a Claude config folder (null when no transcript exists). */
  async session(configDir: string, sessionId: string, name: string): Promise<AgentNode | null> {
    const root = path.join(configDir, "projects");
    const dirs = await readdir(root).catch(() => [] as string[]);
    for (const d of dirs) {
      const file = path.join(root, d, `${sessionId}.jsonl`);
      const main = await this.fold(file);
      if (!main) continue;
      const now = Date.now() / 1000;
      const subs: SubRaw[] = [];
      const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
        if (depth > 4 || subs.length >= 30) return;
        for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (e.isDirectory() && /^[A-Za-z0-9._-]{1,80}$/.test(e.name)) await walk(path.join(dir, e.name), `${rel}${e.name}/`, depth + 1);
          const m = /^agent-([A-Za-z0-9._-]{1,80})\.jsonl$/.exec(e.name);
          if (!m || !e.isFile()) continue;
          const f = path.join(dir, e.name);
          const st = await stat(f).catch(() => null);
          if (!st || now - st.mtimeMs / 1000 > SUB_STALE_SECONDS) continue;
          const meta = await readFile(f.replace(/\.jsonl$/, ".meta.json"), "utf8")
            .then((t) => JSON.parse(t) as SubRaw["meta"])
            .catch(() => null);
          subs.push({ agentId: m[1]!, rel: `${rel}${e.name}`, mtime: st.mtimeMs / 1000, meta, lines: await tailLines(f, 64 * 1024).catch(() => []) });
        }
      };
      await walk(path.join(root, d, sessionId, "subagents"), "", 0);
      return buildNode({ name, sessionId, mtime: main.mtimeMs / 1000, now, summary: main.summary, subs });
    }
    return null;
  }
}

async function tailLines(file: string, bytes: number): Promise<string[]> {
  const st = await stat(file);
  const from = Math.max(0, st.size - bytes);
  const buf = Buffer.alloc(st.size - from);
  const fh = await open(file, "r");
  try {
    await fh.read(buf, 0, buf.length, from);
  } finally {
    await fh.close();
  }
  const lines = buf.toString("utf8").split("\n");
  if (from > 0) lines.shift();
  return lines.map((l) => l.slice(0, CUT));
}
