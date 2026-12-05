import type { EvidenceKind, EvidenceRef, TaskBoardState, TowerConfidence, TowerPullState } from "@aicommander/contracts";

/*
 * Pure readers of a project's planning files and evidence names (no I/O, for tests). Everything here
 * treats repository text as untrusted data: it is parsed with bounded regular expressions and never
 * executed, never turned into a path outside the files it came from, and never into a command.
 */

export interface ParsedTask {
  id: string;
  title: string;
  path: string;
  phase: string | null;
  module: string | null;
  workPackage: string | null;
  status: string | null;
  statusComment: string | null;
  agent: string | null;
  lane: string | null;
  coder: string | null;
  branch: string | null;
  dependsOn: string[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** "key: value" lines of a YAML front matter block (the subset task files use), with "# comment" split off. */
export function frontMatter(text: string): Map<string, { value: string; comment: string | null; list: string[] | null }> {
  const out = new Map<string, { value: string; comment: string | null; list: string[] | null }>();
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]{0,20000}?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return out;
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]{0,40}):[ \t]*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let raw = kv[2]!;
    let comment: string | null = null;
    // A comment starts at " #" outside quotes.
    const q = /^(["'])(.*?)\1(.*)$/.exec(raw);
    if (q) {
      const rest = q[3]!;
      const c = /^\s+#\s?(.*)$/.exec(rest);
      comment = c ? c[1]!.trim().slice(0, 300) : null;
      raw = q[2]!;
    } else {
      const c = /^(.*?)\s+#\s?(.*)$/.exec(raw);
      if (c) {
        raw = c[1]!;
        comment = c[2]!.trim().slice(0, 300);
      }
    }
    raw = raw.trim();
    let list: string[] | null = null;
    const inline = /^\[(.*)\]$/.exec(raw);
    if (inline) list = inline[1]!.split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    else if (raw === "") {
      // A block list on the next lines ("  - item").
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1]!)) {
        i++;
        items.push(lines[i]!.replace(/^\s+-\s+/, "").replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, ""));
      }
      if (items.length) list = items.filter(Boolean);
    }
    out.set(key, { value: raw.slice(0, 500), comment, list: list ? list.slice(0, 50).map((x) => x.slice(0, 120)) : null });
  }
  return out;
}

/** The phase folder of a task path (".plan/phase-2-risk-slices/tasks/X.md" → "phase-2-risk-slices"). */
export function phaseOf(path: string): string | null {
  const parts = path.split("/");
  const t = parts.lastIndexOf("tasks");
  return t > 0 ? parts[t - 1]!.slice(0, 80) : null;
}

/** Whether a repository path is a task file under one of the configured task folders ("*" = one folder level). */
export function isTaskPath(path: string, taskDirs: string[]): boolean {
  if (!path.endsWith(".md")) return false;
  const dir = path.slice(0, path.lastIndexOf("/"));
  return taskDirs.some((d) => {
    const re = new RegExp(`^${d.split("/").map((seg) => (seg === "*" ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`);
    return re.test(dir);
  });
}

export function parseTask(path: string, text: string, moduleCodes: Set<string>): ParsedTask | null {
  const fm = frontMatter(text);
  const file = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, "");
  const id = fm.get("id")?.value || file;
  if (!ID_RE.test(id)) return null;
  const heading = /^#\s+(.{1,300})$/m.exec(text)?.[1]?.trim() ?? null;
  const v = (k: string) => {
    const x = fm.get(k)?.value;
    return x ? x.slice(0, 200) : null;
  };
  const deps = fm.get("depends_on") ?? fm.get("depends-on") ?? fm.get("dependencies");
  let module = v("module")?.toLowerCase() ?? null;
  if (!module) module = moduleFromId(id, moduleCodes);
  return {
    id,
    title: (v("title") ?? heading ?? id).slice(0, 300),
    path,
    phase: phaseOf(path),
    module,
    workPackage: v("wp") ?? v("work_package"),
    status: v("status")?.toLowerCase() ?? null,
    statusComment: fm.get("status")?.comment ?? null,
    agent: v("agent"),
    lane: v("lane"),
    coder: v("coder"),
    branch: v("branch"),
    dependsOn: (deps?.list ?? (deps?.value ? deps.value.split(/[ ,]+/) : [])).filter((d) => ID_RE.test(d)).slice(0, 50),
  };
}

/** A module code named inside a task id ("P2-P03-BODY" → "p03"), only when that module exists. */
export function moduleFromId(id: string, moduleCodes: Set<string>): string | null {
  for (const part of id.toLowerCase().split("-")) if (moduleCodes.has(part)) return part;
  return null;
}

export interface ParsedModule {
  code: string;
  layer: string | null;
  name: string;
}

/** Module entries like `["c01","platform"], // C01 Tenant` (a JS/TS array file), else Markdown table rows `| C01 | Tenant |`. */
export function parseModules(text: string): ParsedModule[] {
  const out: ParsedModule[] = [];
  const seen = new Set<string>();
  const js = /\[\s*["']([A-Za-z]\d{2})["']\s*,\s*["']([A-Za-z_-]{1,30})["']\s*\]\s*,?\s*(?:\/\/\s*[A-Za-z]\d{2}\s+([^\n]{1,80}))?/g;
  for (const m of text.matchAll(js)) {
    const code = m[1]!.toLowerCase();
    if (seen.has(code)) continue;
    seen.add(code);
    out.push({ code, layer: m[2]!, name: (m[3] ?? m[1]!.toUpperCase()).trim() });
    if (out.length >= 200) break;
  }
  return out;
}

/** The delivery deadline a roadmap states ("deadline | 3 January 2027", "Deadline: 2027-01-03"). */
export function parseDeadline(text: string): string | null {
  const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const iso = /deadline[^\n|:]{0,40}[|:]\s*\**\s*(\d{4}-\d{2}-\d{2})/i.exec(text);
  if (iso) return iso[1]!;
  const long = /deadline[^\n|:]{0,40}[|:]\s*\**\s*(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})/i.exec(text);
  if (long) {
    const mi = months.findIndex((m) => m.startsWith(long[2]!.toLowerCase().slice(0, 3)));
    if (mi >= 0) return `${long[3]}-${String(mi + 1).padStart(2, "0")}-${String(Number(long[1])).padStart(2, "0")}`;
  }
  return null;
}

/** The task id a PR title names ("[P2-X] text", "Revert \"[P2-X] text\""). */
export function taskFromTitle(title: string): string | null {
  const m = /^(?:Revert ")?\[([A-Za-z0-9][A-Za-z0-9._-]{0,99})\] /.exec(title);
  return m ? m[1]! : null;
}

/** The task a branch belongs to: "task/<id>" exactly, or "task/<id>-<slug>" for the longest known id. */
export function taskFromBranch(branch: string, ids: Set<string>): string | null {
  const m = /^task\/(.+)$/.exec(branch);
  if (!m) return null;
  if (ids.has(m[1]!)) return m[1]!;
  let best: string | null = null;
  const parts = m[1]!.split("-");
  for (let i = parts.length - 1; i > 0; i--) {
    const cand = parts.slice(0, i).join("-");
    if (ids.has(cand)) {
      best = cand;
      break;
    }
  }
  return best;
}

/** Evidence a file name describes: kind, date, task, PR and short sha (from the project's naming rules). */
export function classifyEvidence(path: string, ids: Set<string>, repo: string, ref: string): EvidenceRef {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const lower = name.toLowerCase();
  const dir = path.toLowerCase();
  const kind: EvidenceKind = /security/.test(lower)
    ? "security-review"
    : /debate/.test(lower)
      ? "debate"
      : /spec-review|spec-accept/.test(lower)
        ? "spec-review"
        : /architect/.test(lower)
          ? "architect-review"
          : /code-review|standards|review/.test(lower) && /review/.test(dir)
            ? "code-review"
            : /handback/.test(lower)
              ? "handback"
              : /order/.test(dir) || /owner-order/.test(lower)
                ? "order"
                : /decision/.test(dir)
                  ? "decision"
                  : /briefing/.test(dir)
                    ? "briefing"
                    : /report/.test(dir)
                      ? "report"
                      : /review/.test(dir)
                        ? "code-review"
                        : "other";
  const date = /^(\d{4}-\d{2}-\d{2})/.exec(name)?.[1] ?? null;
  let taskId: string | null = null;
  // The longest known task id inside the name.
  const stem = name.replace(/\.md$/i, "");
  const tokens = stem.split("-");
  for (let i = 0; i < tokens.length && !taskId; i++) {
    for (let j = tokens.length; j > i; j--) {
      const cand = tokens.slice(i, j).join("-");
      if (ids.has(cand)) {
        taskId = cand;
        break;
      }
    }
  }
  const shaPr = /-([0-9a-f]{8})-(\d{1,5})-/.exec(stem) ?? null;
  const prSha = /-(\d{1,5})-([0-9a-f]{8})(?:-|$)/.exec(stem) ?? null;
  const sha = shaPr?.[1] ?? prSha?.[2] ?? null;
  const pr = shaPr ? Number(shaPr[2]) : prSha ? Number(prSha[1]) : null;
  return { path, kind, date, taskId, pr, sha, url: `https://github.com/${repo}/blob/${encodeURIComponent(ref).replace(/%2F/g, "/")}/${path.split("/").map(encodeURIComponent).join("/")}` };
}

/** "REVIEW-GATE: reviewed=<sha> pr=<n> task=<id> verdict=PASS p0=0 p1=0 ..." (the last one in a report). */
export function parseGateLine(text: string): { reviewed: string | null; pr: number | null; task: string | null; verdict: string | null; p0: number | null; p1: number | null } | null {
  const lines = [...text.matchAll(/^REVIEW-GATE:[ \t]+(.{1,400})$/gm)];
  const last = lines.at(-1)?.[1];
  if (!last) return null;
  const f = (k: string) => new RegExp(`(?:^|\\s)${k}=([^\\s]{1,100})`).exec(last)?.[1] ?? null;
  const n = (k: string) => {
    const x = f(k);
    return x !== null && /^\d{1,6}$/.test(x) ? Number(x) : null;
  };
  const reviewed = f("reviewed");
  return { reviewed: reviewed && /^[0-9a-f]{7,40}$/.test(reviewed) ? reviewed : null, pr: n("pr"), task: f("task"), verdict: f("verdict"), p0: n("p0"), p1: n("p1") };
}

// ---- task state from evidence ------------------------------------------------------------------

export interface PullLite {
  number: number;
  state: TowerPullState;
  mergedAt: string | null;
  baseRef: string;
  blockers: string[];
  gateDescription: string | null;
}

export interface RoundLite {
  id: string;
  state: "queued" | "working" | "answered";
  branch: string | null;
  outcome: string | null;
}

export interface Derived {
  state: TaskBoardState;
  source: string;
  confidence: TowerConfidence;
  conflict: string | null;
  blockReason: string | null;
}

const OPEN_PULL_TO_BOARD: Record<TowerPullState, TaskBoardState> = {
  draft: "building",
  "ci-running": "ci-running",
  "ci-failed": "changes-required",
  "changes-requested": "changes-required",
  "review-pending": "review-pending",
  "gate-failed": "blocked",
  conflict: "changes-required",
  "merge-blocked": "blocked",
  "merge-ready": "merge-ready",
  merged: "merged",
  closed: "unknown",
  unknown: "unknown",
};

/**
 * The board column of one task from the strongest evidence: a merged PR or a branch merged into the plan
 * ref (verified), an open PR's state (verified), a live GLM round on its branch (inferred), then what the
 * task file says (reported). Never "accepted": that needs an acceptance record no source provides yet.
 */
export function deriveTaskState(
  t: ParsedTask,
  ev: { pulls: PullLite[]; branchMerged: { into: string } | null; branchPushed: boolean; rounds: RoundLite[]; depsWaiting: string[] },
): Derived {
  const declared = t.status;
  const merged = ev.pulls.filter((p) => p.state === "merged").sort((a, b) => (b.mergedAt ?? "").localeCompare(a.mergedAt ?? ""))[0];
  const conflictIf = (state: TaskBoardState, why: string) => {
    if (!declared) return null;
    const done = state === "merged";
    if (done && declared !== "done") return `the task file says "${declared}" but ${why}`;
    if (!done && declared === "done") return `the task file says "done" but ${why}`;
    return null;
  };
  if (merged) {
    const why = `PR #${merged.number} merged into ${merged.baseRef}`;
    return { state: "merged", source: why, confidence: "verified", conflict: conflictIf("merged", why), blockReason: null };
  }
  const open = ev.pulls.filter((p) => p.state !== "merged" && p.state !== "closed").sort((a, b) => b.number - a.number)[0];
  if (open) {
    const state = OPEN_PULL_TO_BOARD[open.state];
    const why = `PR #${open.number} is open (${open.state})`;
    const reason = state === "blocked" ? (open.gateDescription ?? open.blockers[0] ?? "the PR cannot merge yet") : null;
    return { state, source: why, confidence: "verified", conflict: conflictIf(state, why), blockReason: reason };
  }
  if (ev.branchMerged) {
    const why = `its branch is merged into ${ev.branchMerged.into}`;
    return { state: "merged", source: why, confidence: "verified", conflict: conflictIf("merged", why), blockReason: null };
  }
  const working = ev.rounds.find((r) => r.state === "working");
  if (working) return { state: "building", source: `GLM round ${working.id} is working on it`, confidence: "inferred", conflict: declared === "done" ? `the task file says "done" but GLM round ${working.id} is working on it` : null, blockReason: null };
  const queued = ev.rounds.find((r) => r.state === "queued");
  if (queued) return { state: "assigned", source: `GLM request ${queued.id} waits for the lane`, confidence: "inferred", conflict: null, blockReason: null };
  if (ev.branchPushed && declared !== "done") {
    return { state: "integration-pending", source: "its branch is pushed, with no PR and not merged into the plan ref", confidence: "inferred", conflict: null, blockReason: null };
  }
  const comment = t.statusComment;
  switch (declared) {
    case "done":
      return { state: "merged", source: `the task file says "done"${comment ? ` (${comment})` : ""}; no merged PR found`, confidence: "reported", conflict: null, blockReason: null };
    case "in-review":
      return { state: "review-pending", source: 'the task file says "in-review"', confidence: "reported", conflict: 'the task file says "in-review" but no open PR names it', blockReason: null };
    case "in-progress":
      return { state: "building", source: 'the task file says "in-progress"', confidence: "reported", conflict: null, blockReason: null };
    case "blocked":
      return { state: "blocked", source: 'the task file says "blocked"', confidence: "reported", conflict: null, blockReason: comment ?? "the task file gives no reason" };
    case "ready":
      if (ev.depsWaiting.length) return { state: "blocked", source: 'the task file says "ready"', confidence: "inferred", conflict: `the task file says "ready" but ${ev.depsWaiting.length} dependenc${ev.depsWaiting.length === 1 ? "y is" : "ies are"} not merged`, blockReason: `waits on ${ev.depsWaiting.slice(0, 5).join(", ")}` };
      return { state: "ready", source: 'the task file says "ready"', confidence: "reported", conflict: null, blockReason: null };
    case "todo":
      if (comment && /\bspec\b|spec\.md/i.test(comment)) return { state: "spec-required", source: `the task file says "todo" (${comment})`, confidence: "reported", conflict: null, blockReason: comment };
      return { state: "backlog", source: 'the task file says "todo"', confidence: "reported", conflict: null, blockReason: null };
    default:
      return { state: "unknown", source: declared ? `the task file says "${declared}" (not a known status)` : "the task file states no status", confidence: "unknown", conflict: null, blockReason: null };
  }
}

/** Whether a board state counts as delivered for dependencies and throughput. */
export const isDelivered = (s: TaskBoardState) => s === "merged" || s === "accepted";
