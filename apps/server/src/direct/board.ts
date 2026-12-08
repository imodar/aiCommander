import type { AgentNode, PlanItem } from "./activity";
import type { WaitingItem } from "./service";

/*
 * The project board: one kanban built from what already exists, read-only. Claude Code's own plan (its
 * to-do list or tasks, from the transcripts), the work folder's worktrees and branches (git), the
 * repository's pull requests and issues (GitHub), the observer's open problems and the sessions that
 * wait on the owner. Nothing here dispatches work or writes anywhere: it is a view.
 */

export type BoardColumn = "todo" | "doing" | "needs" | "review" | "done";
export const BOARD_COLUMNS: BoardColumn[] = ["todo", "doing", "needs", "review", "done"];

export interface BoardCard {
  id: string;
  kind: "step" | "worktree" | "branch" | "pr" | "issue" | "problem" | "waiting";
  column: BoardColumn;
  title: string;
  /** Who works on it: a session or agent name. */
  who: string | null;
  /** Short facts shown under the title ("3 ahead of main", "draft", ...). */
  meta: string[];
  /** Longer text for the details panel. */
  detail: string | null;
  url: string | null;
  at: string | null;
}

export interface Worktree {
  path: string;
  branch: string | null;
  head: string;
  ahead: number | null;
  behind: number | null;
  dirty: number | null;
  subject: string | null;
  at: string | null;
}

export interface BranchInfo {
  name: string;
  at: string | null;
  subject: string;
  ahead: number | null;
}

export interface PullInfo {
  number: number;
  title: string;
  branch: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  url: string;
  author: string | null;
  at: string | null;
}

export interface IssueInfo {
  number: number;
  title: string;
  url: string;
  labels: string[];
  at: string | null;
}

export interface ProblemInfo {
  id: string;
  title: string;
  impact: string;
  responsible: string;
  at: string | null;
}

export interface BoardInput {
  now: number;
  base: string | null;
  sessions: Array<{ name: string; node: AgentNode }>;
  worktrees: Worktree[];
  branches: BranchInfo[];
  pulls: PullInfo[];
  issues: IssueInfo[];
  problems: ProblemInfo[];
  waiting: WaitingItem[];
}

const DAY = 86_400_000;

function stepColumn(s: PlanItem["status"]): BoardColumn {
  return s === "completed" ? "done" : s === "in_progress" ? "doing" : "todo";
}

/** All plan steps of a session and its subagents, with who keeps them. */
function steps(name: string, node: AgentNode, out: Array<{ who: string; item: PlanItem; node: AgentNode }>, depth = 0): void {
  for (const item of node.plan) out.push({ who: depth ? `${name} › ${node.name}` : name, item, node });
  if (depth < 3) for (const c of node.children) steps(name, c, out, depth + 1);
}

/** The cards of the board, by column. Pure, for tests. */
export function buildBoard(i: BoardInput): BoardCard[] {
  const cards: BoardCard[] = [];
  const base = i.base ?? "main";

  for (const w of i.waiting) {
    cards.push({
      id: `waiting:${w.source}/${w.session}`,
      kind: "waiting",
      column: "needs",
      title: w.question?.split("\n")[0]?.slice(0, 200) || `${w.title} waits for you`,
      who: w.title,
      meta: [w.options.length ? `${w.options.length} options` : "question"],
      detail: w.question,
      url: null,
      at: w.since,
    });
  }

  for (const p of i.problems) {
    cards.push({ id: `problem:${p.id}`, kind: "problem", column: "needs", title: p.title, who: p.responsible, meta: ["problem"], detail: p.impact, url: null, at: p.at });
  }

  // Claude Code's plan: every step of every session. Finished steps only while they are recent work (the last 8 per session).
  for (const s of i.sessions) {
    const all: Array<{ who: string; item: PlanItem; node: AgentNode }> = [];
    steps(s.name, s.node, all);
    const keepDone = new Set(all.filter((x) => x.item.status === "completed").slice(-8));
    for (const x of all) {
      if (x.item.status === "completed" && !keepDone.has(x)) continue;
      const working = x.item.status === "in_progress";
      cards.push({
        id: `step:${s.name}:${x.node.id}:${x.item.id}`,
        kind: "step",
        column: stepColumn(x.item.status),
        title: working ? (x.item.active ?? x.item.text) : x.item.text,
        who: x.who,
        meta: [x.node.model ? x.node.model.replace(/^claude-/, "") : null, working && x.node.lastTool ? `${x.node.lastTool.name}${x.node.lastTool.detail ? `: ${x.node.lastTool.detail}` : ""}` : null]
          .filter((m): m is string => !!m)
          .map((m) => m.slice(0, 120)),
        detail: x.node.title,
        url: null,
        at: null,
      });
    }
  }

  const prByBranch = new Map(i.pulls.map((p) => [p.branch, p]));
  const shown = new Set<string>();

  for (const w of i.worktrees) {
    if (w.branch === base) continue; // the main checkout itself is not work in progress
    if (w.branch) shown.add(w.branch);
    const pr = w.branch ? prByBranch.get(w.branch) : undefined;
    if (pr && pr.state !== "open") continue; // finished: its PR card says so
    const meta = [w.ahead !== null ? `${w.ahead} ahead of ${base}` : null, w.behind ? `${w.behind} behind` : null, w.dirty ? `${w.dirty} uncommitted` : null, pr ? `PR #${pr.number}` : null].filter(
      (m): m is string => !!m,
    );
    cards.push({
      id: `worktree:${w.path}`,
      kind: "worktree",
      column: pr ? "review" : "doing",
      title: w.branch ?? `detached at ${w.head.slice(0, 8)}`,
      who: null,
      meta,
      detail: `${w.path}${w.subject ? `\nlast commit: ${w.subject}` : ""}`,
      url: pr?.url ?? null,
      at: w.at,
    });
  }

  for (const b of i.branches) {
    if (b.name === base || shown.has(b.name)) continue;
    if (prByBranch.has(b.name)) continue; // the PR card stands for it
    if (!b.ahead) continue; // nothing on it that the base lacks
    const recent = b.at ? i.now - Date.parse(b.at) < 2 * DAY : false;
    cards.push({
      id: `branch:${b.name}`,
      kind: "branch",
      column: recent ? "doing" : "review",
      title: b.name,
      who: null,
      meta: [`${b.ahead} ahead of ${base}`, recent ? null : "no PR yet"].filter((m): m is string => !!m),
      detail: b.subject ? `last commit: ${b.subject}` : null,
      url: null,
      at: b.at,
    });
  }

  for (const p of i.pulls) {
    if (p.state === "closed") continue;
    if (p.state === "merged" && (!p.at || i.now - Date.parse(p.at) > 3 * DAY)) continue;
    cards.push({
      id: `pr:${p.number}`,
      kind: "pr",
      column: p.state === "merged" ? "done" : "review",
      title: p.title,
      who: p.author,
      meta: [`#${p.number}`, p.branch, p.draft ? "draft" : null, p.state === "merged" ? "merged" : null].filter((m): m is string => !!m),
      detail: null,
      url: p.url,
      at: p.at,
    });
  }

  for (const it of i.issues) {
    cards.push({ id: `issue:${it.number}`, kind: "issue", column: "todo", title: it.title, who: null, meta: [`#${it.number}`, ...it.labels.slice(0, 3)], detail: null, url: it.url, at: it.at });
  }

  return cards;
}

/** Parses `git worktree list --porcelain`. Pure, for tests. */
export function parseWorktrees(text: string): Array<{ path: string; head: string; branch: string | null }> {
  const out: Array<{ path: string; head: string; branch: string | null }> = [];
  let cur: { path: string; head: string; branch: string | null } | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) out.push(cur);
      cur = { path: line.slice(9).slice(0, 500), head: "", branch: null };
    } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5, 45);
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "").slice(0, 200);
  }
  if (cur) out.push(cur);
  return out.slice(0, 30);
}
