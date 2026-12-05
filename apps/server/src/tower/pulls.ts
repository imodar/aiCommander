import type { DurationCategory, TowerChecks, TowerPullDuration, TowerPullState } from "@aicommander/contracts";

/* Pure derivations over a pull request's GitHub facts (no I/O, for tests). */

export interface PullFacts {
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  checks: TowerChecks | null;
  gate: { state: string; description: string | null } | null;
  reviews: { approved: string[]; changesRequested: string[] } | null;
  /** GitHub's mergeable_state: clean, blocked, dirty, unstable, behind, draft, has_hooks, unknown. */
  mergeableState: string | null;
}

export function pullState(f: PullFacts): { state: TowerPullState; blockers: string[] } {
  if (f.merged) return { state: "merged", blockers: [] };
  if (f.state === "closed") return { state: "closed", blockers: [] };
  const blockers: string[] = [];
  if (f.draft) blockers.push("draft");
  if (f.mergeableState === "dirty") blockers.push("merge conflict with the base branch");
  if (f.mergeableState === "behind") blockers.push("behind the base branch");
  if (f.checks?.failed) blockers.push(`${f.checks.failed} failing check(s): ${f.checks.failing.slice(0, 5).join(", ")}`);
  if (f.reviews?.changesRequested.length) blockers.push(`changes requested by ${f.reviews.changesRequested.join(", ")}`);
  const gateFailed = f.gate && (f.gate.state === "failure" || f.gate.state === "error");
  if (gateFailed) blockers.push(`gate: ${f.gate!.description ?? f.gate!.state}`);
  if (f.draft) return { state: "draft", blockers };
  if (f.mergeableState === "dirty") return { state: "conflict", blockers };
  if (f.checks?.failed) return { state: "ci-failed", blockers };
  if (f.reviews?.changesRequested.length) return { state: "changes-requested", blockers };
  if (f.checks?.pending) return { state: "ci-running", blockers };
  if (gateFailed) return { state: "gate-failed", blockers };
  if (f.reviews && f.reviews.approved.length === 0) {
    blockers.push("no approving review");
    return { state: "review-pending", blockers };
  }
  if (f.mergeableState === "clean" || f.mergeableState === "has_hooks") return { state: "merge-ready", blockers };
  if (f.mergeableState === "blocked" || f.mergeableState === "unstable" || f.mergeableState === "behind") {
    if (f.mergeableState === "blocked") blockers.push("branch protection requirements are not met");
    if (f.mergeableState === "unstable") blockers.push("a non-required check is not passing");
    return { state: "merge-blocked", blockers };
  }
  return { state: "unknown", blockers };
}

export const CATEGORY: Record<TowerPullState, DurationCategory> = {
  draft: "execution",
  "ci-running": "execution",
  "ci-failed": "waiting-author",
  "changes-requested": "waiting-author",
  conflict: "waiting-author",
  "review-pending": "waiting-review",
  // A gate fails for missing review evidence (or an owner decision): the PR waits on reviewers.
  "gate-failed": "waiting-review",
  "merge-blocked": "waiting-merge",
  "merge-ready": "waiting-merge",
  merged: "unknown",
  closed: "unknown",
  unknown: "unknown",
};

export interface Transition {
  state: TowerPullState;
  at: string;
}

/** Time spent in each state since Commander started watching (time before is unknown and not counted). */
export function durations(history: Transition[], now: number): TowerPullDuration[] {
  const totals = new Map<TowerPullState, { ms: number; open: boolean }>();
  for (let i = 0; i < history.length; i++) {
    const h = history[i]!;
    if (h.state === "merged" || h.state === "closed") continue;
    const end = i + 1 < history.length ? Date.parse(history[i + 1]!.at) : now;
    const ms = Math.max(0, end - Date.parse(h.at));
    const cur = totals.get(h.state) ?? { ms: 0, open: false };
    cur.ms += ms;
    if (i === history.length - 1) cur.open = true;
    totals.set(h.state, cur);
  }
  return [...totals.entries()].map(([state, v]) => ({ state, category: CATEGORY[state], ms: v.ms, open: v.open }));
}

/** Append a transition when the state changed (bounded). */
export function transition(history: Transition[], state: TowerPullState, at: string, max = 60): Transition[] {
  if (history.at(-1)?.state === state) return history;
  const next = [...history, { state, at }];
  return next.length > max ? next.slice(next.length - max) : next;
}

/** A check-run summary of one commit: what passed, failed and still runs. */
export function checkSummary(checks: Array<{ name: string; status: string; conclusion: string | null }>, exclude: string[] = []): TowerChecks {
  const own = checks.filter((c) => !exclude.includes(c.name));
  const failing = own.filter((c) => c.conclusion && ["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"].includes(c.conclusion)).map((c) => c.name);
  const running = own.filter((c) => c.conclusion === null && c.status !== "completed").map((c) => c.name);
  const passed = own.filter((c) => c.conclusion === "success" || c.conclusion === "neutral" || c.conclusion === "skipped").length;
  return { total: own.length, passed, failed: failing.length, pending: running.length, failing: failing.slice(0, 20), running: running.slice(0, 20) };
}

/** Latest review per reviewer (only APPROVED / CHANGES_REQUESTED decide); COMMENTED is listed apart. */
export function reviewSummary(reviews: Array<{ author: string; state: string; at: string | null }>): { approved: string[]; changesRequested: string[]; commented: string[] } {
  const latest = new Map<string, string>();
  const commented = new Set<string>();
  for (const r of [...reviews].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))) {
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") latest.set(r.author, r.state);
    else if (r.state === "COMMENTED") commented.add(r.author);
  }
  return {
    approved: [...latest].filter(([, s]) => s === "APPROVED").map(([a]) => a),
    changesRequested: [...latest].filter(([, s]) => s === "CHANGES_REQUESTED").map(([a]) => a),
    commented: [...commented],
  };
}
