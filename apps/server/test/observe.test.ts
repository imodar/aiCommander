import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Project } from "@aicommander/contracts";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommsContext } from "../src/app";
import type { MessageView, ProjectControl, SubmitInput } from "../src/comms/dispatcher";
import type { AgentIdentity } from "../src/comms/identity";
import type { LaneRound, LaneView } from "../src/direct/glm-lane";
import type { LiveSession } from "../src/direct/service";
import {
  type ActEnv,
  type AgentObs,
  DEFAULT_THRESHOLDS,
  type Finding,
  IncidentBook,
  type ProjectInput,
  type RuleResult,
  incidentId,
  limitLine,
  ruleAccountLimit,
  ruleBlockedPrompt,
  ruleGlmIdle,
  ruleHostPressure,
  ruleLostHeartbeat,
  ruleMessageQueued,
  rulePrGate,
  ruleResultWaiting,
  ruleRuntimeDown,
} from "../src/observe/incidents";
import { OBSERVER_SENDER, Observer } from "../src/observe/observer";
import { createProject, login, startServer, type TestServer } from "./helpers";

const T0 = Date.parse("2026-12-02T10:00:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const t = DEFAULT_THRESHOLDS;
const fixture = (name: string) => readFileSync(path.join(__dirname, "fixtures", "panes", `${name}.txt`), "utf8").split("\n");

const agent = (o: Partial<AgentObs> = {}): AgentObs => ({
  key: "lab/orch",
  agentId: "ag_0000000000000001",
  name: "orch",
  binding: "active",
  presence: "running",
  pane: "claude-idle",
  paneReason: "Claude Code is ready for input",
  paneSource: "tmux screen of lab/orch",
  paneConfidence: "inferred",
  paneSince: iso(T0),
  paneAt: iso(T0),
  lines: [],
  unread: 0,
  openRequests: 0,
  ...o,
});
let msgN = 0;
const msg = (o: Partial<MessageView> = {}): MessageView => ({
  id: `cm_${String(++msgN).padStart(26, "0")}`,
  projectId: "prj_1",
  from: { kind: "agent", id: "ag_0000000000000002", name: "tl" },
  authority: "peer-request",
  to: { agentId: "ag_0000000000000001", name: "orch" },
  kind: "message",
  status: "queued",
  submittedAt: iso(T0),
  replies: [],
  wakes: 0,
  priority: "normal",
  correlationId: "cm_x",
  acks: { transport: iso(T0), agent: null, execution: null, completion: null },
  notices: 0,
  ...o,
});
const round = (o: Partial<LaneRound> = {}): LaneRound => ({ id: "r-001", state: "queued", summary: "Port the router", role: "backend-dev", branch: "task/P2-1", requestedAt: iso(T0), startedAt: null, updatedAt: null, commits: [], uncommitted: null, log: null, outcome: null, outcomeAt: null, ...o });
const lane = (o: Partial<LaneView> = {}): LaneView => ({
  name: "glm-coder",
  heartbeatAt: iso(T0),
  alive: true,
  paused: null,
  parallel: 4,
  dailyCap: 40,
  startedToday: 1,
  rounds: [],
  logFix: null,
  observedAt: iso(T0),
  evidence: { heartbeat: "mtime of /AI/glm/main/.git/FETCH_HEAD", rounds: "request files" },
  ...o,
});
const input = (o: Partial<ProjectInput> = {}): ProjectInput => ({ projectId: "prj_1", now: T0, agents: [], messages: [], lane: null, tlActivityAt: null, github: null, ...o });

describe("incident rules (deterministic, fake clock)", () => {
  it("messages unread too long: the owner decides, unless the receiver is only busy; owner-held messages are not incidents", () => {
    const later = T0 + t.queueMs + MIN;
    const stuck = msg({ waitReason: "not delivered: Claude Code is waiting on a permission prompt" });
    let r = ruleMessageQueued(input({ now: later, messages: [stuck] }), t);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ rule: "message-queued", subject: "agent:ag_0000000000000001", responsibleActor: "owner", allowedNextAction: "owner_decision" });
    expect(r.findings[0]!.evidence[1]!.value).toContain("permission prompt");
    // Young but woken the maximum number of times without a read.
    r = ruleMessageQueued(input({ now: T0 + MIN, messages: [msg({ wakes: 3, status: "woken" })] }), t);
    expect(r.findings).toHaveLength(1);
    // Busy receiver: told at the end of its turn; nothing for anyone to do.
    r = ruleMessageQueued(input({ now: later, messages: [msg({ waitReason: "the receiver is working; it is told when the turn ends" })] }), t);
    expect(r.findings[0]).toMatchObject({ responsibleActor: "orch", allowedNextAction: "none" });
    // Held by the owner's own HOLD: not a bottleneck.
    r = ruleMessageQueued(input({ now: later, messages: [msg({ waitReason: "the project is under HOLD" })] }), t);
    expect(r.findings).toEqual([]);
    // Read: clear, with evidence.
    r = ruleMessageQueued(input({ now: later, messages: [msg({ status: "received", receivedAt: iso(T0 + MIN) })] }), t);
    expect(r.findings).toEqual([]);
    expect(r.clear[0]!.subject).toBe("agent:ag_0000000000000001");
  });

  it("a permission prompt or dialog held past the threshold is the owner's decision; unknown screens are neither blocked nor clear", () => {
    const blocked = agent({ pane: "claude-permission", paneReason: "Claude Code is waiting on a permission prompt" });
    expect(ruleBlockedPrompt(input({ now: T0 + t.promptMs - MIN, agents: [blocked] }), t).findings).toEqual([]);
    const r = ruleBlockedPrompt(input({ now: T0 + t.promptMs + MIN, agents: [blocked, agent({ key: "lab/tl", name: "tl", pane: "claude-dialog" })] }), t);
    expect(r.findings.map((f) => [f.subject, f.responsibleActor, f.allowedNextAction])).toEqual([
      ["agent:lab/orch", "owner", "owner_decision"],
      ["agent:lab/tl", "owner", "owner_decision"],
    ]);
    expect(r.findings[0]!.evidence[0]!.confidence).toBe("inferred");
    const u = ruleBlockedPrompt(input({ now: T0 + t.promptMs + MIN, agents: [agent({ pane: "unknown" })] }), t);
    expect(u.findings).toEqual([]);
    expect(u.clear).toEqual([]);
  });

  it("dropped to a shell or gone with work waiting: owner-authorized restart", () => {
    const later = T0 + t.downMs + MIN;
    let r = ruleRuntimeDown(input({ now: later, agents: [agent({ pane: "shell", paneConfidence: "verified", unread: 2 })] }), t);
    expect(r.findings[0]).toMatchObject({ rule: "runtime-down", responsibleActor: "owner", allowedNextAction: "owner_decision", state: "shell" });
    r = ruleRuntimeDown(input({ now: later, agents: [agent({ pane: "dead", presence: "missing", openRequests: 1 })] }), t);
    expect(r.findings[0]!.state).toBe("dead");
    // No work waiting: not an incident.
    r = ruleRuntimeDown(input({ now: later, agents: [agent({ pane: "shell" })] }), t);
    expect(r.findings).toEqual([]);
    expect(r.clear).toHaveLength(1);
    // Unreadable is not "down": left to the heartbeat rule.
    r = ruleRuntimeDown(input({ now: later, agents: [agent({ pane: "unknown", presence: "unreadable", unread: 3 })] }), t);
    expect(r.findings).toEqual([]);
    expect(r.clear).toEqual([]);
  });

  it("GLM lane idle with requests waiting: tl is notified; paused, capped, busy or unknown-heartbeat lanes are not judged idle", () => {
    const later = T0 + t.glmIdleMs + MIN;
    const waiting = lane({ rounds: [round(), round({ id: "r-002", requestedAt: iso(T0 + MIN) })] });
    let r = ruleGlmIdle(input({ now: later, lane: waiting }), t);
    expect(r.findings[0]).toMatchObject({ rule: "glm-idle-with-work", subject: "lane:glm-coder", responsibleActor: "tl", allowedNextAction: "notify_responsible_agent", state: "r-001" });
    expect(r.findings[0]!.notice).toContain("Commander does not start GLM work");
    expect(r.coverage).toMatch(/^partial: .*backlog/);
    for (const l of [lane({ rounds: [round()], paused: "the STOP file exists" }), lane({ rounds: [round()], startedToday: 40 }), lane({ rounds: [round(), round({ id: "r-003", state: "working" })] })]) {
      r = ruleGlmIdle(input({ now: later, lane: l }), t);
      expect(r.findings).toEqual([]);
      expect(r.clear).toHaveLength(1);
    }
    r = ruleGlmIdle(input({ now: later, lane: lane({ rounds: [round()], alive: null }) }), t);
    expect(r.findings).toEqual([]);
    expect(r.clear).toEqual([]);
    expect(ruleGlmIdle(input({ now: later }), t).coverage).toMatch(/^not observable: /);
  });

  it("finished results nobody processed: GLM outcomes after tl's last activity, replied requests with no action state", () => {
    const outAt = T0 + 10 * MIN;
    const answered = lane({ rounds: [round({ state: "answered", outcomeAt: iso(outAt), startedAt: iso(T0) })] });
    let r = ruleResultWaiting(input({ now: outAt + t.resultMs + MIN, lane: answered, tlActivityAt: iso(T0) }), t);
    expect(r.findings[0]).toMatchObject({ subject: "lane:glm-outcomes", responsibleActor: "tl", allowedNextAction: "notify_responsible_agent" });
    // tl active after the outcome: clear. tl activity unknown: not judged.
    r = ruleResultWaiting(input({ now: outAt + t.resultMs + MIN, lane: answered, tlActivityAt: iso(outAt + MIN) }), t);
    expect(r.findings).toEqual([]);
    expect(r.clear).toHaveLength(1);
    r = ruleResultWaiting(input({ now: outAt + t.resultMs + MIN, lane: answered, tlActivityAt: null }), t);
    expect(r.findings).toEqual([]);
    expect(r.coverage).toMatch(/not observed/);
    const req = msg({ kind: "request", action: "merge PR 12", status: "replied", repliedAt: iso(T0), receivedAt: iso(T0) });
    r = ruleResultWaiting(input({ now: T0 + t.resultMs + MIN, messages: [req] }), t);
    expect(r.findings[0]).toMatchObject({ subject: `message:${req.id}`, responsibleActor: "orch", allowedNextAction: "notify_responsible_agent" });
    expect(r.findings[0]!.notice).toContain("update_action");
    r = ruleResultWaiting(input({ now: T0 + t.resultMs + MIN, messages: [{ ...req, actionState: "accepted" }] }), t);
    expect(r.findings).toEqual([]);
  });

  it("PR gate: never inferred from green CI; reported as not observable", () => {
    expect(rulePrGate(input({ github: { observedAt: iso(T0), pulls: 3 } }))).toMatchObject({ findings: [], clear: [], coverage: expect.stringMatching(/^not observable: .*branch protection/) });
    expect(rulePrGate(input()).coverage).toMatch(/^not observable: no GitHub client/);
  });

  it("lost heartbeat: an active binding unreadable past the threshold with open requests", () => {
    const later = T0 + t.heartbeatMs + MIN;
    let r = ruleLostHeartbeat(input({ now: later, agents: [agent({ pane: "unknown", presence: "unreadable", openRequests: 1 })] }), t);
    expect(r.findings[0]).toMatchObject({ rule: "lost-heartbeat", responsibleActor: "owner", state: "unreadable" });
    r = ruleLostHeartbeat(input({ now: later, agents: [agent({ pane: "unknown", presence: "unreadable", openRequests: 0 })] }), t);
    expect(r.findings).toEqual([]);
    r = ruleLostHeartbeat(input({ now: later, agents: [agent({ pane: "unknown", presence: "unreadable", openRequests: 1, binding: "stopped" })] }), t);
    expect(r.findings).toEqual([]);
    // The GLM lane's own heartbeat (FETCH_HEAD) lost with a round at work.
    r = ruleLostHeartbeat(input({ now: later, lane: lane({ alive: false, rounds: [round({ state: "working" })] }) }), t);
    expect(r.findings[0]).toMatchObject({ subject: "lane:glm-coder", evidence: [expect.objectContaining({ confidence: "inferred" })] });
  });

  it("host pressure from the host bridge; stale metrics neither raise nor clear", () => {
    const s = { id: "main", displayName: "Main", observedAt: iso(T0), freshness: "live" as const, disk: [{ mountPoint: "/", usedPercent: 95 }], memoryUsedPercent: 40, load1: 1, cores: 4 };
    let r = ruleHostPressure([s], t, T0);
    expect(r.findings.map((f) => f.subject)).toEqual(["host:main:disk:/"]);
    expect(r.clear.map((c) => c.subject)).toEqual(["host:main:memory", "host:main:load"]);
    r = ruleHostPressure([{ ...s, freshness: "stale" }], t, T0);
    expect(r.findings).toEqual([]);
    expect(r.clear).toEqual([]);
    expect(r.coverage).toMatch(/stale/);
    // Unknown values (null) are not 0 %.
    r = ruleHostPressure([{ ...s, disk: [{ mountPoint: "/", usedPercent: null }], memoryUsedPercent: null, load1: null }], t, T0);
    expect(r.findings).toEqual([]);
    expect(r.clear).toEqual([]);
    expect(ruleHostPressure(null, t, T0).coverage).toMatch(/^not observable: /);
  });

  it("account exhaustion only from Claude Code's own usage-limit or sign-in message, quoted; a network error is not quota", () => {
    expect(limitLine(["", "  ⎿  Claude usage limit reached. Your limit will reset at 3pm (Europe/Berlin).", "> "])).toEqual({ kind: "usage-limit", line: "⎿  Claude usage limit reached. Your limit will reset at 3pm (Europe/Berlin)." });
    expect(limitLine(["5-hour limit reached ∙ resets 3pm"])?.kind).toBe("usage-limit");
    expect(limitLine(["API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"OAuth token has expired.\"}}"])?.kind).toBe("auth");
    for (const l of ["API Error: Connection error.", "TypeError: fetch failed", "API Error: 529 Overloaded", "Request timed out", "ECONNRESET"]) expect(limitLine([l])).toBeNull();
    const r = ruleAccountLimit(input({ agents: [agent({ lines: ["Claude usage limit reached. Your limit will reset at 3pm"] }), agent({ key: "lab/tl", name: "tl", lines: ["API Error: Connection error."] })] }));
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ subject: "agent:lab/orch", responsibleActor: "owner", allowedNextAction: "owner_decision", evidence: [expect.objectContaining({ confidence: "inferred", value: '"Claude usage limit reached. Your limit will reset at 3pm"' })] });
    expect(r.clear.map((c) => c.subject)).toEqual(["agent:lab/tl"]);
  });
});

describe("incident book: notify once, bounded attempts, controls, unknown is never healthy", () => {
  let root: string;
  let store: CommanderStore;
  let clock: number;
  let control: ProjectControl;
  let paused: boolean;
  let submits: Array<{ to: string; key: string }>;
  let owner: string[];
  let agents: string[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "observe-"));
    store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
    clock = T0;
    control = "none";
    paused = false;
    submits = [];
    owner = [];
    agents = ["tl", "orch"];
  });
  afterEach(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const env = (): ActEnv => ({
    now: clock,
    control,
    paused,
    hasAgent: (n) => agents.includes(n),
    submit: async (_i, to, _text, key) => {
      const duplicate = submits.some((s) => s.key === key);
      submits.push({ to, key });
      return { messageId: "cm_00000000000000000000000001", duplicate };
    },
    notifyOwner: (i) => owner.push(`${i.id}:${i.stateHash}`),
  });
  const finding = (o: Partial<Finding> = {}): Finding => ({
    rule: "glm-idle-with-work",
    subject: "lane:glm-coder",
    scope: "lane",
    title: "GLM lane idle",
    impact: "requests wait",
    responsibleActor: "tl",
    allowedNextAction: "notify_responsible_agent",
    evidence: [{ source: "glm lane files", observedAt: iso(T0), value: "1 queued", confidence: "inferred" }],
    state: "r-001",
    notice: "please look",
    ...o,
  });
  const result = (findings: Finding[], clear: RuleResult["clear"] = [], rule: RuleResult["rule"] = "glm-idle-with-work"): RuleResult => ({ rule, findings, clear });

  it("owner_decision incidents notify the owner once per unchanged state, and again when the state changes", async () => {
    const book = await IncidentBook.load(store.files);
    const f = finding({ rule: "blocked-prompt", subject: "agent:lab/orch", responsibleActor: "owner", allowedNextAction: "owner_decision", state: "claude-permission" });
    for (let i = 0; i < 4; i++) {
      await book.step("prj_1", [result([f], [], "blocked-prompt")], env());
      clock += MIN;
    }
    expect(owner).toHaveLength(1);
    expect(submits).toEqual([]);
    await book.step("prj_1", [result([{ ...f, state: "claude-dialog" }], [], "blocked-prompt")], env());
    expect(owner).toHaveLength(2);
    const open = book.list("prj_1").open;
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ id: incidentId("blocked-prompt", "prj_1", "agent:lab/orch"), firstSeen: iso(T0), status: "open" });
  });

  it("notifies the responsible agent with a stable key per incident and attempt, within cooldown and a bounded number of attempts, then escalates to the owner", async () => {
    const book = await IncidentBook.load(store.files, { maxAttempts: 2, cooldownMs: 10 * MIN });
    await book.step("prj_1", [result([finding()])], env());
    expect(submits).toHaveLength(1);
    expect(submits[0]!.to).toBe("tl");
    expect(submits[0]!.key).toMatch(/^obs-[0-9a-f]{20}-[0-9a-z]+-1$/);
    clock += 5 * MIN; // within cooldown
    await book.step("prj_1", [result([finding()])], env());
    expect(submits).toHaveLength(1);
    clock += 6 * MIN;
    await book.step("prj_1", [result([finding()])], env());
    expect(submits.map((s) => s.key.slice(-2))).toEqual(["-1", "-2"]);
    expect(owner).toEqual([]);
    clock += 11 * MIN; // attempts used up and cooled down: the owner decides now
    await book.step("prj_1", [result([finding()])], env());
    expect(submits).toHaveLength(2);
    const inc = book.list("prj_1").open[0]!;
    expect(inc).toMatchObject({ escalated: true, attempts: [expect.objectContaining({ n: 1, result: "submitted" }), expect.objectContaining({ n: 2 })] });
    expect(owner).toHaveLength(1);
    clock += 60 * MIN;
    await book.step("prj_1", [result([finding()])], env());
    expect(submits).toHaveLength(2);
    expect(owner).toHaveLength(1);
  });

  it("the owner's Retry starts the reminders again with new keys; Dismiss hides it until its state changes", async () => {
    const book = await IncidentBook.load(store.files, { maxAttempts: 1, cooldownMs: 10 * MIN });
    await book.step("prj_1", [result([finding()])], env());
    clock += 11 * MIN;
    await book.step("prj_1", [result([finding()])], env());
    const id = book.list("prj_1").open[0]!.id;
    expect(book.get(id)).toMatchObject({ escalated: true });
    await book.retry(id, clock);
    await book.step("prj_1", [result([finding()])], env());
    expect(submits).toHaveLength(2);
    expect(submits[1]!.key).not.toBe(submits[0]!.key);
    expect(book.get(id)).toMatchObject({ escalated: false, attempts: [expect.objectContaining({ n: 1, result: "submitted" })] });

    await book.dismiss(id, clock);
    expect(book.list("prj_1").open).toEqual([]);
    clock += 11 * MIN;
    await book.step("prj_1", [result([finding()])], env());
    expect(book.list("prj_1").open).toEqual([]);
    expect(submits).toHaveLength(2); // a dismissed one is not chased
    await book.step("prj_1", [result([finding({ state: "r-002" })])], env());
    expect(book.list("prj_1").open).toHaveLength(1); // a new state shows again
  });

  it("under STOP no agent is notified; under HOLD only the owner; while AI actions are paused no agent either", async () => {
    for (const [c, p] of [["stop", false], ["hold", false], ["none", true]] as const) {
      const book = await IncidentBook.load(store.files);
      control = c;
      paused = p;
      owner = [];
      await book.step(`prj_${c}`, [result([finding()])], env());
      expect(submits).toEqual([]);
      expect(owner).toHaveLength(1);
      expect(book.list(`prj_${c}`).open[0]!.suppressed).toMatch(c === "stop" ? /STOP/ : c === "hold" ? /HOLD/ : /paused/);
    }
    // Back to normal: the agent is told, the suppression is lifted.
    control = "none";
    paused = false;
    const book = await IncidentBook.load(store.files);
    await book.step("prj_hold", [result([finding()])], env());
    expect(submits).toHaveLength(1);
    expect(book.list("prj_hold").open[0]!.suppressed).toBeNull();
  });

  it("a responsible agent that does not exist cannot be told: the owner decides", async () => {
    agents = [];
    const book = await IncidentBook.load(store.files);
    await book.step("prj_1", [result([finding()])], env());
    expect(submits).toEqual([]);
    expect(book.list("prj_1").open[0]).toMatchObject({ allowedNextAction: "owner_decision", impact: expect.stringContaining("no agent called tl") });
    expect(owner).toHaveLength(1);
  });

  it("resolves only on positive evidence; an unevaluated subject stays open, and expires as unknown (not healthy)", async () => {
    const book = await IncidentBook.load(store.files, { unseenMs: 60 * MIN });
    await book.step("prj_1", [result([finding()])], env());
    // Not evaluated (neither found nor clear): still open.
    clock += 30 * MIN;
    await book.step("prj_1", [result([])], env());
    expect(book.list("prj_1").open).toHaveLength(1);
    clock += 31 * MIN;
    await book.step("prj_1", [result([])], env());
    const gone = book.list("prj_1").resolved[0]!;
    expect(gone.resolution).toMatchObject({ kind: "unobservable" });
    expect(book.recoveriesOf("prj_1")).toEqual([]);
    // Back, then cleared with evidence: a new episode, resolved, its recovery time recorded.
    await book.step("prj_1", [result([finding()])], env());
    expect(book.list("prj_1").open[0]!.firstSeen).toBe(iso(clock));
    clock += 7 * MIN;
    const ev = [{ source: "glm lane files", observedAt: iso(clock), value: "1 round at work", confidence: "inferred" as const }];
    await book.step("prj_1", [result([], [{ subject: "lane:glm-coder", evidence: ev }])], env());
    const done = book.list("prj_1").resolved[0]!;
    expect(done).toMatchObject({ status: "resolved", resolvedAt: iso(clock), resolution: { kind: "cleared", evidence: ev } });
    expect(book.recoveriesOf("prj_1")).toEqual([expect.objectContaining({ rule: "glm-idle-with-work", ms: 7 * MIN })]);
    // Persisted and reloaded.
    const again = await IncidentBook.load(store.files);
    expect(again.list("prj_1").resolved[0]!.id).toBe(done.id);
  });

  it("keeps open incidents always and resolved ones bounded by count and age", async () => {
    const book = await IncidentBook.load(store.files, { maxResolved: 3, retainMs: 24 * 60 * MIN });
    const subjects = Array.from({ length: 6 }, (_, i) => `agent:lab/s${i}`);
    const fs = subjects.map((subject) => finding({ rule: "blocked-prompt", subject, responsibleActor: "owner", allowedNextAction: "owner_decision" }));
    await book.step("prj_1", [result(fs, [], "blocked-prompt")], env());
    clock += MIN;
    const ev = [{ source: "tmux", observedAt: iso(clock), value: "idle", confidence: "inferred" as const }];
    await book.step("prj_1", [result(fs.slice(5), subjects.slice(0, 5).map((subject) => ({ subject, evidence: ev })), "blocked-prompt")], env());
    expect(book.list("prj_1").open).toHaveLength(1);
    expect(book.list("prj_1").resolved).toHaveLength(3);
    clock += 25 * 60 * MIN;
    await book.step("prj_1", [result(fs.slice(5), [], "blocked-prompt")], env());
    expect(book.list("prj_1").resolved).toHaveLength(0);
    expect(book.list("prj_1").open).toHaveLength(1);
  });
});

describe("observer loop over fakes: worker view, incidents, notices through the dispatcher", () => {
  let root: string;
  let store: CommanderStore;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "observe-loop-"));
    store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
  });
  afterEach(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  it("observes sessions and the GLM lane, raises and resolves incidents, and never treats an unreadable screen as healthy", async () => {
    let clock = T0;
    let control: ProjectControl = "none";
    const project = { id: "prj_1", name: "plus", status: "active" } as unknown as Project;
    const session = (o: Partial<LiveSession>): LiveSession => ({ source: "lab", sourceLabel: "lane1", sourceKind: "local", name: "orch", title: "orch", claude: true, command: "claude", path: "/srv/app", running: true, state: "unknown", attachedClients: 0, createdAt: iso(T0 - 60 * MIN), preview: fixture("claude-permission"), ...o });
    const sessions: LiveSession[] = [session({}), session({ name: "tl", title: "tl", preview: fixture("claude-idle") })];
    const laneView = lane({ rounds: [round({ requestedAt: iso(T0 - 30 * MIN) })] });
    const tl: AgentIdentity = {
      agentId: "ag_00000000000000aa",
      projectId: "prj_1",
      name: "tl",
      origin: "native",
      source: "lab",
      session: "tl",
      host: { kind: "local" },
      binding: { generation: 1, state: "active", nativeSessionId: null, account: ".claude-b", launchProfile: null, since: iso(T0), verifiedAt: null, evidence: "test" },
      channelMemberId: "am_0000000000000001",
      createdAt: iso(T0),
    };
    const submitted: SubmitInput[] = [];
    const comms = {
      dispatcher: {
        list: () => [] as MessageView[],
        get: () => null,
        lastVerdict: new Map(),
        submit: async (i: SubmitInput) => {
          submitted.push(i);
          return { message: { id: "cm_00000000000000000000000009" }, duplicate: false };
        },
      },
      agents: { list: () => [tl], byName: (_p: string, n: string) => (n === "tl" ? tl : null) },
      controls: { state: () => control },
      refreshAgents: async () => undefined,
    } as unknown as CommsContext;
    const ownerNotices: string[] = [];
    const book = await IncidentBook.load(store.files);
    const observer = new Observer({
      store: { listProjects: async () => [project] } as never,
      direct: { live: async () => ({ sources: [], sessions, paused: false, fix: null }), glmLane: async () => laneView },
      comms: () => comms,
      infra: () => null,
      definitions: async () => [{ name: "reviewer", subagent: "reviewer", path: ".claude/agents/reviewer.md", description: "reviews", declaredModel: "sonnet" }],
      book,
      paused: () => false,
      notifyOwner: (_pid, i) => ownerNotices.push(i.rule),
      intervalMs: 30_000,
      now: () => clock,
    });

    await observer.tick();
    // The lane has waited 30 minutes with no round at work: tl is told, through the dispatcher, as Commander.
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ projectId: "prj_1", from: OBSERVER_SENDER, to: "tl", kind: "message", idempotencyKey: expect.stringMatching(/^obs-/) });
    // orch's prompt was only just seen: no incident yet.
    expect(book.list("prj_1").open.map((i) => i.rule)).toEqual(["glm-idle-with-work"]);

    clock += t.promptMs + MIN;
    await observer.tick();
    expect(book.list("prj_1").open.map((i) => i.rule).sort()).toEqual(["blocked-prompt", "glm-idle-with-work"]);
    expect(ownerNotices).toEqual(["blocked-prompt"]);
    clock += MIN;
    await observer.tick();
    expect(ownerNotices).toEqual(["blocked-prompt"]); // once per unchanged state
    expect(submitted).toHaveLength(1); // cooldown

    // The worker view: what actually runs, with its wait and who can end it; definitions apart.
    const view = await observer.agentsView(project);
    const orch = view.agents.find((a) => a.name === "orch")!;
    expect(orch).toMatchObject({ kind: "session", runtime: "claude-code", state: "claude-permission", waitReason: "waiting on a permission prompt", responsible: "owner", model: null, branch: null, startedAt: iso(T0 - 60 * MIN) });
    expect(orch.lastHeartbeatAt).toBe(iso(clock));
    expect(view.agents.find((a) => a.name === "tl")).toMatchObject({ agentId: "ag_00000000000000aa", account: ".claude-b", channel: "connected", unread: 0 });
    expect(view.agents.find((a) => a.kind === "service")).toMatchObject({ name: "glm-coder", state: "alive", lastHeartbeatAt: iso(T0) });
    expect(view.definitions).toEqual([expect.objectContaining({ name: "reviewer", kind: "definition", running: false })]);
    expect(view.agents.some((a) => a.name === "reviewer")).toBe(false);

    // The screen can no longer be read: unknown, so the incident stays open.
    sessions[0] = session({ preview: null });
    clock += MIN;
    await observer.tick();
    expect(book.list("prj_1").open.map((i) => i.rule)).toContain("blocked-prompt");
    // Seen idle again: resolved with that evidence.
    sessions[0] = session({ preview: fixture("claude-idle") });
    clock += MIN;
    await observer.tick();
    const resolved = book.list("prj_1").resolved.find((i) => i.rule === "blocked-prompt")!;
    expect(resolved.resolution).toMatchObject({ kind: "cleared", evidence: [expect.objectContaining({ value: expect.stringContaining("ready for input") })] });

    // Under STOP the next attempt is not made.
    control = "stop";
    clock += 60 * MIN;
    await observer.tick();
    expect(submitted).toHaveLength(1);

    const inc = observer.incidentsView("prj_1");
    expect(inc.coverage.find((c) => c.rule === "pr-gate-waiting")!.note).toMatch(/^not observable: /);
    expect(inc.host.coverage?.note).toMatch(/^not observable: no host bridge/);
    const metrics = await observer.metricsView(project);
    expect(metrics.recovery.count).toBe(1);
    expect(metrics.ciWait).toBeNull();
    expect(metrics.notObservable.join("\n")).toMatch(/review wait/);
  });
});

const hasTmux = (() => {
  try {
    execFileSync("tmux", ["-V"]);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasTmux)("GET /live is read-only; the owner's reconcile connects", () => {
  let s: TestServer | null = null;
  const sock = `aic-observe-${process.pid}`;
  afterEach(async () => {
    await s?.close();
    s = null;
    for (const x of [sock, `${sock}-own`]) {
      try {
        execFileSync("tmux", ["-L", x, "kill-server"], { stdio: "ignore" });
      } catch {
        /* already gone */
      }
    }
  });

  it("no channel member and no command in the session from GET; POST reconcile creates it", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aic-obs-"));
    const bin = path.join(dir, "bin");
    const work = path.join(dir, "work");
    await mkdir(bin);
    await mkdir(work);
    await writeFile(path.join(bin, "claude"), `#!/bin/sh\necho "$PWD|$*" >> ${dir}/calls.txt\nexit 0\n`);
    await chmod(path.join(bin, "claude"), 0o755);
    await writeFile(path.join(bin, "claude-tui"), await readFile("/bin/sleep"));
    await chmod(path.join(bin, "claude-tui"), 0o755);
    execFileSync("tmux", ["-L", sock, "new-session", "-d", "-s", "orch", "-c", work, "-x", "100", "-y", "20", `sh -c 'echo READY; exec ${bin}/claude-tui 600'`], { env: { ...process.env, HOME: dir } });
    process.env.AICOMMANDER_OBSERVE_SECONDS = "0";
    try {
      s = await startServer({ direct: { commanderSocket: `${sock}-own`, binaries: { sessionClaude: path.join(bin, "claude") } } });
    } finally {
      delete process.env.AICOMMANDER_OBSERVE_SECONDS;
    }
    try {
      const b = await login(s.app);
      const p = await createProject(s.app, b, "alpha");
      expect((await s.app.inject({ method: "PUT", url: "/api/direct/sources", headers: b.headers(), payload: { sources: [{ id: "lab", label: "lane1", kind: "local", socket: sock }] } })).statusCode).toBe(200);
      const members = async () => (await s!.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/channel`, headers: b.headers() })).json().members as Array<{ name: string }>;
      for (let i = 0; i < 3; i++) {
        const v = (await s.app.inject({ method: "GET", url: `/api/direct/projects/${p.id}/live`, headers: b.headers() })).json();
        const orch = v.sessions.find((x: { name: string }) => x.name === "orch");
        expect(orch.claude).toBe(true);
        // The loop is off on this server: GET says so, and does nothing.
        expect(orch.channel).toMatchObject({ state: "manual", button: true, reason: expect.stringContaining("AICOMMANDER_OBSERVE_SECONDS=0") });
      }
      await new Promise((r) => setTimeout(r, 300));
      expect(await members()).toEqual([]);
      await expect(readFile(path.join(dir, "calls.txt"), "utf8")).rejects.toThrow();

      // The read views are read-only too.
      const agents = (await s.app.inject({ method: "GET", url: `/api/observe/projects/${p.id}/agents`, headers: b.headers() })).json();
      expect(agents.agents.find((a: { name: string }) => a.name === "orch")).toMatchObject({ kind: "session", runtime: "claude-code", channel: "not connected" });
      const incidents = (await s.app.inject({ method: "GET", url: `/api/observe/projects/${p.id}/incidents`, headers: b.headers() })).json();
      expect(incidents).toMatchObject({ open: [], evaluatedAt: null, coverage: [expect.objectContaining({ note: expect.stringMatching(/^not evaluated yet/) })] });
      expect((await s.app.inject({ method: "GET", url: `/api/observe/projects/${p.id}/metrics`, headers: b.headers() })).json()).toMatchObject({ messageDelivery: { messages: 0, confidence: "verified" }, reviewWait: null });
      expect(await members()).toEqual([]);

      const r = await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel/reconcile`, headers: b.headers() });
      expect(r.statusCode).toBe(200);
      expect(r.json().results).toEqual([{ source: "lab", session: "orch", step: "connect", outcome: "done" }]);
      expect((await members()).map((m) => m.name)).toEqual(["orch"]);
      expect(await readFile(path.join(dir, "calls.txt"), "utf8")).toContain("mcp remove --scope local commander");
      // Owner only.
      expect((await s.app.inject({ method: "POST", url: `/api/direct/projects/${p.id}/channel/reconcile`, headers: { origin: b.headers().origin! } })).statusCode).toBe(401);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
