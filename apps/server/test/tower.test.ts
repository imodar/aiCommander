import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import type { Project } from "@aicommander/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { GitHubClient } from "../src/github/client";
import type { LaneView } from "../src/direct/glm-lane";
import { classifyEvidence, deriveTaskState, frontMatter, isTaskPath, parseDeadline, parseGateLine, parseModules, parseTask, taskFromBranch, taskFromTitle } from "../src/tower/planning";
import { checkSummary, durations, pullState, reviewSummary, transition } from "../src/tower/pulls";
import { activityOf, TowerService, type TowerDeps } from "../src/tower/service";
import { createProject, login, servicePrincipal, startServer, type TestServer } from "./helpers";

describe("tower planning parsers", () => {
  it("reads task front matter with trailing comments and lists", () => {
    const fm = frontMatter(["---", "id: P2-P03-BODY", "status: todo  # waits only for docs/modules/p03/SPEC.md Accepted", 'title: "Web preview: ListRow host page"', "depends_on: [P2-A, P2-B]", "deps2:", "  - X-1", "  - X-2 # c", "---", "# Body"].join("\n"));
    expect(fm.get("status")).toMatchObject({ value: "todo", comment: "waits only for docs/modules/p03/SPEC.md Accepted" });
    expect(fm.get("title")?.value).toBe("Web preview: ListRow host page");
    expect(fm.get("depends_on")?.list).toEqual(["P2-A", "P2-B"]);
    expect(fm.get("deps2")?.list).toEqual(["X-1", "X-2"]);
  });

  it("parses a task file, its phase, and a module named only in its id", () => {
    const t = parseTask(".plan/phase-2-risk-slices/tasks/P2-P03-BODY.md", "---\nid: P2-P03-BODY\nstatus: ready\nagent: backend-dev\nlane: glm\ncoder: glm\ndepends_on: []\n---\n# Body title\n", new Set(["p03"]));
    expect(t).toMatchObject({ id: "P2-P03-BODY", phase: "phase-2-risk-slices", module: "p03", status: "ready", lane: "glm", coder: "glm", title: "Body title", dependsOn: [] });
    expect(parseTask("x/tasks/bad id.md", "---\nid: ../etc\n---\n", new Set())).toBeNull();
  });

  it("matches task folders, module lists, deadlines, titles and branches", () => {
    expect(isTaskPath(".plan/phase-2-x/tasks/P2-A.md", [".plan/*/tasks"])).toBe(true);
    expect(isTaskPath(".plan/phase-2-x/tasks/sub/P2-A.md", [".plan/*/tasks"])).toBe(false);
    expect(isTaskPath(".plan/phase-2-x/PHASE.md", [".plan/*/tasks"])).toBe(false);
    expect(parseModules('const MODULES = [\n  ["c01","platform"], // C01 Tenant\n  ["p03","core"], // P03 News\n  ["o03","operations"], // O03 Odoo Link\n];')).toEqual([
      { code: "c01", layer: "platform", name: "Tenant" },
      { code: "p03", layer: "core", name: "News" },
      { code: "o03", layer: "operations", name: "Odoo Link" },
    ]);
    expect(parseDeadline("| 12-week deadline | 3 January 2027 |")).toBe("2027-01-03");
    expect(parseDeadline("Deadline: 2027-02-01")).toBe("2027-02-01");
    expect(parseDeadline("no date here")).toBeNull();
    expect(taskFromTitle("[P2-ADR-042-REV3] ADR-042 revision 3")).toBe("P2-ADR-042-REV3");
    expect(taskFromTitle('Revert "[P2-X] y"')).toBe("P2-X");
    expect(taskFromTitle("no task")).toBeNull();
    const ids = new Set(["P2-WCU-2", "P2-NAV28-WEB-SHOWCASE"]);
    expect(taskFromBranch("task/P2-NAV28-WEB-SHOWCASE", ids)).toBe("P2-NAV28-WEB-SHOWCASE");
    expect(taskFromBranch("task/P2-WCU-2-WEB-DEFAULT-ZONE-NAME", ids)).toBe("P2-WCU-2");
    expect(taskFromBranch("governance/x", ids)).toBeNull();
  });

  it("classifies evidence reports by the project's naming rules", () => {
    const ids = new Set(["P2-SPEC-ACCEPT-P03-P07", "P1-MERGE-TRAIN", "P2-C03-G6"]);
    expect(classifyEvidence(".doc/reviews/2026-12-01-P2-SPEC-ACCEPT-P03-P07-6402a66c-673-code-review.md", ids, "o/r", "main")).toMatchObject({ kind: "spec-review", date: "2026-12-01", taskId: "P2-SPEC-ACCEPT-P03-P07", sha: "6402a66c", pr: 673 });
    expect(classifyEvidence(".doc/reviews/2026-11-26-P1-MERGE-TRAIN-debate-604-37116eb2.md", ids, "o/r", "main")).toMatchObject({ kind: "debate", taskId: "P1-MERGE-TRAIN", pr: 604, sha: "37116eb2" });
    expect(classifyEvidence(".doc/reviews/2026-11-28-P2-C03-G6-security-67d11421-655-code-review.md", ids, "o/r", "task/INT-PHASE-2")).toMatchObject({ kind: "security-review", taskId: "P2-C03-G6", pr: 655, url: "https://github.com/o/r/blob/task/INT-PHASE-2/.doc/reviews/2026-11-28-P2-C03-G6-security-67d11421-655-code-review.md" });
    expect(parseGateLine("text\nREVIEW-GATE: reviewed=0123456789abcdef0123456789abcdef01234567 pr=673 task=P2-X verdict=PASS p0=0 p1=0 findings=3\n")).toEqual({ reviewed: "0123456789abcdef0123456789abcdef01234567", pr: 673, task: "P2-X", verdict: "PASS", p0: 0, p1: 0 });
    expect(parseGateLine("no gate")).toBeNull();
  });

  const base = { id: "T", title: "T", path: "x", phase: null, module: null, workPackage: null, statusComment: null, agent: null, lane: null, coder: null, branch: null, dependsOn: [] };
  const none = { pulls: [], branchMerged: null, branchPushed: false, rounds: [], depsWaiting: [] };

  it("derives a task's column from the strongest evidence, and reports contradictions", () => {
    const merged = deriveTaskState({ ...base, status: "todo" }, { ...none, pulls: [{ number: 610, state: "merged", mergedAt: "2026-12-01T00:00:00Z", baseRef: "main", blockers: [], gateDescription: null }] });
    expect(merged).toMatchObject({ state: "merged", confidence: "verified" });
    expect(merged.conflict).toContain('says "todo"');
    expect(deriveTaskState({ ...base, status: "todo" }, { ...none, pulls: [{ number: 1, state: "ci-running", mergedAt: null, baseRef: "main", blockers: [], gateDescription: null }] })).toMatchObject({ state: "ci-running", confidence: "verified" });
    const gate = deriveTaskState({ ...base, status: "in-review" }, { ...none, pulls: [{ number: 2, state: "gate-failed", mergedAt: null, baseRef: "main", blockers: [], gateDescription: "debate-review required" }] });
    expect(gate).toMatchObject({ state: "blocked", blockReason: "debate-review required" });
    expect(deriveTaskState({ ...base, status: "todo" }, { ...none, branchMerged: { into: "task/INT-PHASE-2" }, branchPushed: true })).toMatchObject({ state: "merged", source: "its branch is merged into task/INT-PHASE-2" });
    expect(deriveTaskState({ ...base, status: "todo" }, { ...none, rounds: [{ id: "T-r1", state: "working", branch: "task/T", outcome: null }] })).toMatchObject({ state: "building", confidence: "inferred" });
    expect(deriveTaskState({ ...base, status: "todo" }, { ...none, branchPushed: true })).toMatchObject({ state: "integration-pending" });
    const ready = deriveTaskState({ ...base, status: "ready" }, { ...none, depsWaiting: ["A"] });
    expect(ready).toMatchObject({ state: "blocked", blockReason: "waits on A" });
    expect(deriveTaskState({ ...base, status: "ready" }, none)).toMatchObject({ state: "ready", confidence: "reported" });
    expect(deriveTaskState({ ...base, status: "todo", statusComment: "waits only for docs/modules/p03/SPEC.md Accepted" }, none)).toMatchObject({ state: "spec-required" });
    expect(deriveTaskState({ ...base, status: null }, none)).toMatchObject({ state: "unknown", confidence: "unknown" });
    // Never "accepted" from any evidence available today.
    expect(deriveTaskState({ ...base, status: "done" }, none).state).not.toBe("accepted");
  });
});

describe("tower agent activity", () => {
  it("classes the observer's states", () => {
    expect(["claude-busy", "working", "alive"].map(activityOf)).toEqual(["active", "active", "active"]);
    expect(["claude-permission", "claude-dialog", "paused"].map(activityOf)).toEqual(["waiting", "waiting", "waiting"]);
    expect(["claude-idle", "shell"].map(activityOf)).toEqual(["idle", "idle"]);
    expect(["dead", "heartbeat-lost"].map(activityOf)).toEqual(["down", "down"]);
    expect(activityOf("something new")).toBe("unknown");
  });
});

describe("tower pull derivations", () => {
  const facts = { state: "open" as const, merged: false, draft: false, checks: null, gate: null, reviews: null, mergeableState: null };
  it("orders a PR's state by what holds it", () => {
    expect(pullState({ ...facts, merged: true }).state).toBe("merged");
    expect(pullState({ ...facts, draft: true }).state).toBe("draft");
    expect(pullState({ ...facts, mergeableState: "dirty" }).state).toBe("conflict");
    expect(pullState({ ...facts, checks: { total: 2, passed: 1, failed: 1, pending: 0, failing: ["ci"], running: [] } }).state).toBe("ci-failed");
    expect(pullState({ ...facts, checks: { total: 2, passed: 1, failed: 0, pending: 1, failing: [], running: ["ci"] } }).state).toBe("ci-running");
    const g = pullState({ ...facts, gate: { state: "failure", description: "no complete run covers the head" }, reviews: { approved: ["o"], changesRequested: [] }, mergeableState: "blocked" });
    expect(g.state).toBe("gate-failed");
    expect(g.blockers).toContain("gate: no complete run covers the head");
    expect(pullState({ ...facts, reviews: { approved: [], changesRequested: [] }, mergeableState: "clean" }).state).toBe("review-pending");
    expect(pullState({ ...facts, reviews: { approved: ["o"], changesRequested: [] }, mergeableState: "clean" }).state).toBe("merge-ready");
    expect(pullState({ ...facts, reviews: { approved: ["o"], changesRequested: [] }, mergeableState: "blocked" }).state).toBe("merge-blocked");
    expect(pullState(facts).state).toBe("unknown");
  });

  it("counts time per state only since watching, and summarizes checks and reviews", () => {
    let h = transition([], "ci-running", "2026-12-01T00:00:00.000Z");
    h = transition(h, "ci-running", "2026-12-01T00:05:00.000Z");
    h = transition(h, "review-pending", "2026-12-01T00:10:00.000Z");
    expect(h).toHaveLength(2);
    const d = durations(h, Date.parse("2026-12-01T01:10:00.000Z"));
    expect(d).toEqual([
      { state: "ci-running", category: "execution", ms: 600_000, open: false },
      { state: "review-pending", category: "waiting-review", ms: 3_600_000, open: true },
    ]);
    expect(checkSummary([{ name: "ci", status: "completed", conclusion: "success" }, { name: "lint", status: "in_progress", conclusion: null }, { name: "review-gate", status: "completed", conclusion: "failure" }], ["review-gate"])).toEqual({ total: 2, passed: 1, failed: 0, pending: 1, failing: [], running: ["lint"] });
    expect(reviewSummary([{ author: "a", state: "CHANGES_REQUESTED", at: "1" }, { author: "a", state: "APPROVED", at: "2" }, { author: "b", state: "COMMENTED", at: "3" }])).toEqual({ approved: ["a"], changesRequested: [], commented: ["b"] });
  });
});

// ---- the service, with a fake GitHub ----------------------------------------------------------

const sha = (c: string) => c.repeat(40).slice(0, 40);
const T0 = Date.parse("2026-12-05T10:00:00.000Z");

function fakeGitHub(state: { prs: Array<Record<string, unknown>>; checksPending: boolean; calls: string[] }) {
  const files: Record<string, string> = {
    ".plan/phase-2-x/tasks/P2-A.md": "---\nid: P2-A\ntitle: Build A\nstatus: todo\nlane: glm\ncoder: glm\ndepends_on: []\n---\n# A\n<script>alert(1)</script>\n",
    ".plan/phase-2-x/tasks/P2-B.md": "---\nid: P2-B\ntitle: Build B\nstatus: ready\nlane: glm\ndepends_on: [P2-A]\n---\n",
    ".plan/phase-2-x/tasks/P2-C.md": "---\nid: P2-C\ntitle: Build C\nstatus: todo\nmodule: p03\ndepends_on: []\n---\n",
    ".plan/phase-2-x/tasks/P2-D.md": "---\nid: P2-D\ntitle: Build D\nstatus: todo\ndepends_on: []\n---\n",
    ".plan/phase-2-x/tasks/P2-E.md": "---\nid: P2-E\ntitle: Build E\nstatus: ready\nlane: glm\ndepends_on: []\n---\n",
    ".plan/phase-2-x/tasks/P2-F.md": "---\nid: P2-F\ntitle: Build F\nstatus: ready\nlane: glm\ndepends_on: []\n---\n",
    "scripts/boundaries/modules.mjs": '[\n["c01","platform"], // C01 Tenant\n["p03","core"], // P03 News\n]',
    ".plan/ROADMAP.md": "| 12-week deadline | 3 January 2027 |",
    ".doc/reviews/2026-12-01-P2-C-6402a66c-12-code-review.md": "Review\nREVIEW-GATE: reviewed=cccccccccccccccccccccccccccccccccccccccc pr=12 task=P2-C verdict=PASS p0=0 p1=0 findings=0\n",
    "src/secret.md": "not evidence",
  };
  const shaOf = (p: string) => createHash("sha1").update(p).digest("hex");
  const blobs = new Map(Object.entries(files).map(([p, t]) => [shaOf(p), t]));
  const client = {
    repo: async () => ({ defaultBranch: "main" }),
    tower: {
      pulls: async (_r: string, st: "open" | "closed", page: number) => {
        state.calls.push(`pulls:${st}:${page}`);
        return page > 1 ? [] : state.prs.filter((p) => p.state === st);
      },
      pull: async (_r: string, n: number) => {
        state.calls.push(`pull:${n}`);
        return { ...state.prs.find((p) => p.number === n), mergeable: true, mergeable_state: "blocked", requested_reviewers: [{ login: "rev" }] };
      },
      reviews: async () => [{ user: { login: "imodar" }, state: "APPROVED", submitted_at: "2026-12-05T09:00:00Z", commit_id: sha("a") }],
      checks: async (_r: string, s: string) => {
        state.calls.push(`checks:${s.slice(0, 4)}`);
        return {
          sha: s,
          summary: { state: "pending", total: 2, failing: [], pending: [] },
          checks: [
            { name: "ci", kind: "check-run", status: state.checksPending ? "in_progress" : "completed", conclusion: state.checksPending ? null : "success", url: null },
            { name: "review-gate", kind: "status", status: "completed", conclusion: "failure", url: null },
          ],
          descriptions: { "review-gate": "debate-review required and no complete run covers the head" },
        };
      },
      commit: async () => ({ sha: sha("f"), tree: sha("e") }),
      tree: async () => ({ truncated: false, entries: Object.keys(files).map((p) => ({ path: p, sha: shaOf(p), type: "blob", size: 1 })) }),
      blob: async (_r: string, s: string) => {
        state.calls.push(`blob`);
        return { text: blobs.get(s) ?? "", truncated: false };
      },
      branches: async () => [
        { name: "task/P2-A", sha: sha("a") },
        { name: "task/P2-D", sha: sha("d") },
      ],
      compare: async (_r: string, _b: string, head: string) => (head === "task/P2-D" ? "behind" : "ahead"),
      rate: () => null,
    },
  };
  return client as unknown as GitHubClient;
}

const pr = (n: number, title: string, head: string, extra: Record<string, unknown> = {}) => ({
  number: n,
  title,
  html_url: `https://github.com/o/r/pull/${n}`,
  user: { login: "modar-bot" },
  draft: false,
  state: "open",
  head: { ref: head, sha: sha("a") },
  base: { ref: "main" },
  created_at: "2026-12-04T00:00:00Z",
  updated_at: "2026-12-05T09:00:00Z",
  merged_at: null,
  closed_at: null,
  labels: [{ name: "path:normal" }],
  ...extra,
});

describe("TowerService", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  const project = { id: "prj_01M926FFNRN59AMJY1MYHB5ZR9", slug: "plus", name: "plus", status: "active" } as unknown as Project;
  const lane: LaneView = { name: "GLM coder lane", heartbeatAt: new Date(T0).toISOString(), alive: true, paused: null, parallel: 20, dailyCap: null, startedToday: 1, rounds: [], logFix: null, observedAt: new Date(T0).toISOString(), evidence: { heartbeat: "x", rounds: "y" } };

  async function make(store: CommanderStore, gh: GitHubClient, clock: { t: number }, changed: string[] = []) {
    const deps: TowerDeps = {
      files: store.files,
      github: async () => ({ repo: "o/r", client: gh }),
      agents: async () => ({ observedAt: new Date(clock.t).toISOString(), freshness: "live", agents: [{ key: "s:orch", kind: "session", agentId: "ag_1", name: "orch", role: "orchestrator", parent: null, runtime: "claude-code", model: null, account: ".claude-second", task: null, branch: null, pr: null, startedAt: null, lastHeartbeatAt: new Date(clock.t).toISOString(), lastActivityAt: null, state: "working", waitReason: null, unread: 0, openRequests: 0, communication: "verified: ok" }] }),
      lifecycle: (id) => (id === "ag_1" ? { lastEvent: "SubagentStart", lastEventAt: new Date(clock.t).toISOString(), subagentsRunning: ["sub-1", "sub-2"], subagentsDone: 3, waitingSince: null, waitingFor: null, sessionStartedAt: null, sessionEndedAt: null } : null),
      lane: async () => lane,
      incidents: () => ({ open: [{ id: "inc_1", rule: "glm-idle-with-work", title: "GLM idle with work", impact: "send work", responsibleActor: "tl", allowedNextAction: "notify_responsible_agent", escalated: false, firstSeen: new Date(T0).toISOString(), lastSeen: new Date(T0).toISOString(), evidence: [{ source: "lane", value: "0/20" }] }], evaluatedAt: new Date(clock.t).toISOString() }),
      changed: (pid) => changed.push(pid),
      now: () => clock.t,
    };
    return new TowerService(deps);
  }

  it("builds the snapshot from evidence, with one collector however many viewers", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tower-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" } as never);
    const clock = { t: T0 };
    const gh = { prs: [pr(11, "[P2-A] Build A", "task/P2-A"), pr(12, "[P2-C] Build C", "task/P2-C", { state: "closed", merged_at: "2026-12-03T00:00:00Z", closed_at: "2026-12-03T00:00:00Z" }), pr(13, "[P2-E] Build E", "task/P2-E-SLUG")], checksPending: true, calls: [] as string[] };
    const tower = await make(store, fakeGitHub(gh), clock);
    try {
      const snaps = await Promise.all([1, 2, 3, 4, 5].map(() => tower.snapshot(project)));
      expect(tower.collectorCount()).toBe(1);
      expect(tower.stats.githubPasses).toBe(1);
      expect(gh.calls.filter((c) => c === "pulls:open:1")).toHaveLength(1);
      const s = snaps[0]!;
      const tasks = Object.fromEntries((await tower.tasks(project)).tasks.map((t) => [t.id, t]));
      expect(tasks["P2-A"]).toMatchObject({ state: "ci-running", stateConfidence: "verified", prs: [11] });
      expect(tasks["P2-C"]).toMatchObject({ state: "merged", module: "p03" });
      expect(tasks["P2-C"]!.conflict).toContain('says "todo"');
      expect(tasks["P2-D"]).toMatchObject({ state: "merged", stateSource: "its branch is merged into main" });
      expect(tasks["P2-B"]).toMatchObject({ state: "blocked", waitingOn: ["P2-A"] });
      expect(tasks["P2-E"]).toMatchObject({ state: "ci-running", prs: [13] });
      // First observation: since when is unknown, not "now".
      expect(tasks["P2-A"]!.stateSince).toBeNull();
      // Unknown is null, never zero.
      expect(s.overview.modules.accepted.value).toBeNull();
      expect(s.overview.modules.total.value).toBe(2);
      expect(s.overview.modules.partial.value).toBe(1);
      expect(s.overview.modules.unknown.value).toBe(1);
      expect(s.overview.deadline).toMatchObject({ value: "2027-01-03", confidence: "reported" });
      expect(s.overview.pulls.open).toBe(2);
      expect(s.overview.agents).toMatchObject({ active: 1, total: 1, subagentsRunning: 2 });
      expect(s.agents[0]!.activity).toBe("active");
      expect(s.overview.tasks.byState).toMatchObject({ merged: 2, blocked: 1, "ci-running": 2, ready: 1, accepted: 0, backlog: 0 });
      expect(s.overview.pulls.blocked).toBe(2); // both open PRs carry the gate blocker
      expect(s.lane!.utilization).toMatchObject({ sampleEveryMs: 60_000, windowEnd: new Date(T0).toISOString() });
      expect(s.agents[0]!.hooks).toMatchObject({ subagentsRunning: ["sub-1", "sub-2"], subagentsDone: 3 });
      expect(s.lane).toMatchObject({ occupied: 0, idle: 20, configured: { value: 20, confidence: "verified" }, rateLimited: { value: null } });
      expect(s.lane!.idleReasons[0]).toBe("1 ready task(s) for this lane were not sent to it");
      expect(s.lane!.readyEligible).toBe(1);
      const p11 = s.pulls.find((p) => p.number === 11)!;
      expect(p11).toMatchObject({ state: "ci-running", task: { id: "P2-A", via: "title" }, gate: { name: "review-gate", state: "failure", description: "debate-review required and no complete run covers the head" }, mergeableState: "blocked" });
      expect(p11.reviews).toMatchObject({ approved: ["imodar"], requested: ["rev"] });
      expect(s.incidents[0]).toMatchObject({ rule: "glm-idle-with-work", needsOwner: false });
      expect(s.sections.github.freshness).toBe("live");
      // No secret-looking strings in what the browser gets.
      expect(JSON.stringify(s)).not.toMatch(/acht_|achk_|Bearer |ghp_|token=/);
    } finally {
      tower.stop();
      await store.close();
    }
  });

  it("keeps PR and task history across a restart, and moves PRs through their states", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tower-"));
    let store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" } as never);
    const clock = { t: T0 };
    const gh = { prs: [pr(11, "[P2-A] Build A", "task/P2-A")], checksPending: true, calls: [] as string[] };
    let tower = await make(store, fakeGitHub(gh), clock);
    await tower.snapshot(project);
    tower.stop();
    await store.close();
    // Restart 30 minutes later; CI finished meanwhile.
    clock.t = T0 + 30 * 60_000;
    gh.checksPending = false;
    gh.prs[0]!.updated_at = "2026-12-05T10:20:00Z";
    store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" } as never);
    tower = await make(store, fakeGitHub(gh), clock);
    try {
      const detail = await tower.pull(project, 11);
      expect(detail.pull.watchedSince).toBe(new Date(T0).toISOString());
      expect(detail.history.map((h) => h.state)).toEqual(["ci-running", "gate-failed"]);
      expect(detail.pull.durations.find((d) => d.state === "ci-running")).toMatchObject({ ms: 30 * 60_000, category: "execution", open: false });
      expect(detail.reviews[0]).toMatchObject({ author: "imodar", onHead: true });
      const t = (await tower.task(project, "P2-A"));
      expect(t.history.map((h) => h.state)).toEqual(["ci-running", "blocked"]);
      expect(t.task.stateSince).toBe(new Date(T0 + 30 * 60_000).toISOString());
      expect(t.body).toContain("<script>"); // raw: the browser renders it sanitized
      expect(t.evidence).toEqual([]);
      const c = await tower.task(project, "P2-C");
      expect(c.evidence.map((e) => e.kind)).toEqual(["code-review"]);
    } finally {
      tower.stop();
      await store.close();
    }
  });

  it("serves only indexed evidence files, never an arbitrary path", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tower-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" } as never);
    const tower = await make(store, fakeGitHub({ prs: [], checksPending: false, calls: [] }), { t: T0 });
    try {
      const f = await tower.evidence(project, ".doc/reviews/2026-12-01-P2-C-6402a66c-12-code-review.md");
      expect(f.gateLine).toMatchObject({ verdict: "PASS", pr: 12, task: "P2-C" });
      await expect(tower.evidence(project, "src/secret.md")).rejects.toMatchObject({ status: 404 });
      await expect(tower.evidence(project, "../../etc/passwd")).rejects.toMatchObject({ status: 400 });
      await expect(tower.task(project, "../x")).rejects.toMatchObject({ status: 400 });
    } finally {
      tower.stop();
      await store.close();
    }
  });

  it("reports unknown, not zero, when GitHub is not bound", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tower-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" } as never);
    const tower = new TowerService({ files: store.files, github: async () => null, agents: async () => null, lifecycle: () => null, lane: async () => null, incidents: () => null, changed: () => undefined, now: () => T0 });
    try {
      const s = await tower.snapshot(project);
      expect(s.overview.pulls.open).toBeNull();
      expect(s.overview.tasks.total).toBeNull();
      expect(s.overview.modules.total.value).toBeNull();
      expect(s.overview.agents.active).toBeNull();
      expect(s.overview.forecast.eta).toBeNull();
      expect(s.sections.github).toMatchObject({ freshness: "unknown", error: "no GitHub repository is bound to this project" });
      expect(s.lane).toBeNull();
    } finally {
      tower.stop();
      await store.close();
    }
  });
});

describe("tower routes", () => {
  let s: TestServer | null = null;
  afterEach(async () => {
    await s?.close();
    s = null;
  });

  it("are owner only, and validate the settings", async () => {
    s = await startServer({ principals: (t) => [servicePrincipal(t, "svc", { projects: "*", scopes: ["read", "write"] })] });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "plus");
    expect((await s.app.inject({ method: "GET", url: `/api/tower/projects/${p.id}` })).statusCode).toBe(401);
    expect((await s.app.inject({ method: "GET", url: `/api/tower/projects/${p.id}`, headers: { authorization: `Bearer ${s.tokens.svc}` } })).statusCode).toBe(403);
    const snap = await s.app.inject({ method: "GET", url: `/api/tower/projects/${p.id}`, headers: b.headers() });
    expect(snap.statusCode).toBe(200);
    expect(snap.json()).toMatchObject({ projectId: p.id, overview: { pulls: { open: null } } });
    expect((await s.app.inject({ method: "GET", url: `/api/tower/projects/prj_01M926FFNRN59AMJY1MYHB5ZR8`, headers: b.headers() })).statusCode).toBe(404);
    const bad = await s.app.inject({ method: "PUT", url: `/api/tower/projects/${p.id}/settings`, headers: b.headers(), payload: { planRef: "../x" } });
    expect(bad.statusCode).toBe(400);
    const ok = await s.app.inject({ method: "PUT", url: `/api/tower/projects/${p.id}/settings`, headers: b.headers(), payload: { planRef: "task/INT-PHASE-2", deadline: "2027-01-03" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().settings).toMatchObject({ planRef: "task/INT-PHASE-2", deadline: "2027-01-03", gateNames: ["review-gate"] });
    expect((await s.app.inject({ method: "GET", url: `/api/tower/projects/${p.id}/evidence?path=..%2Fx`, headers: b.headers() })).statusCode).toBe(400);
  });
});
