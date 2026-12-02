import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher, type MessageView } from "../src/comms/dispatcher";
import { AgentRegistry } from "../src/comms/identity";
import { CommsJournal } from "../src/comms/journal";
import type { LaneView } from "../src/direct/glm-lane";
import { type AgentObs, DEFAULT_THRESHOLDS, type ProjectInput, ruleActionStalled, ruleCommunicationBroken, ruleMessageQueued, ruleUrgentUnread } from "../src/observe/incidents";
import { glmCapacity, messagingStats } from "../src/observe/observer";
import { applyThresholds, ThresholdStore } from "../src/observe/thresholds";
import { createProject, login, startServer, type TestServer } from "./helpers";

const T0 = Date.parse("2026-12-02T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const msg = (o: Partial<MessageView> = {}): MessageView => ({
  id: "cm_00000000000000000000000001",
  projectId: "prj_1",
  from: { kind: "agent", id: "ag_orch", name: "orch" },
  authority: "peer-request",
  to: { agentId: "ag_tl", name: "tl" },
  kind: "request",
  action: "resume the GLM lane",
  status: "woken",
  submittedAt: iso(T0),
  replies: [],
  wakes: 1,
  priority: "normal",
  correlationId: "cm_00000000000000000000000001",
  acks: { transport: iso(T0), agent: null, execution: null, completion: null },
  notices: 0,
  ...o,
});
const input = (o: Partial<ProjectInput>): ProjectInput => ({ projectId: "prj_1", now: T0, agents: [], messages: [], lane: null, tlActivityAt: null, github: null, ...o });
const obs = (o: Partial<AgentObs>): AgentObs => ({ key: "lane1/tl", agentId: "ag_tl", name: "tl", binding: "active", presence: "running", pane: "claude-busy", paneReason: "", paneSource: "", paneConfidence: "inferred", paneSince: null, paneAt: null, lines: null, unread: 1, openRequests: 1, ...o });

describe("watchdog rules for communication and execution", () => {
  it("an urgent message unread past its target goes to the owner, with the receiver's inbox health as evidence", () => {
    const m = msg({ priority: "high", waitReason: "the receiver is working; it is told when the turn ends" });
    const comm = { state: "broken" as const, reason: "tl was woken 3 times and never read its inbox", runtimeStartedAt: null, lastCallAt: null, unread: 1, oldestUnreadAt: iso(T0) };
    expect(ruleUrgentUnread(input({ now: T0 + 50_000, messages: [m] }), DEFAULT_THRESHOLDS).findings).toEqual([]);
    const r = ruleUrgentUnread(input({ now: T0 + 70_000, messages: [m], agents: [obs({ communication: comm })] }), DEFAULT_THRESHOLDS);
    expect(r.findings[0]).toMatchObject({ subject: `message:${m.id}`, responsibleActor: "owner", allowedNextAction: "owner_decision", title: "high message to tl not read after 70 s" });
    expect(r.findings[0]!.evidence.map((e) => e.source)).toEqual(["comms journal", "dispatcher", "communication health"]);
    // Normal priority is not urgent; a message the owner's controls hold is not the receiver's fault.
    expect(ruleUrgentUnread(input({ now: T0 + 70_000, messages: [msg()] }), DEFAULT_THRESHOLDS).findings).toEqual([]);
    expect(ruleUrgentUnread(input({ now: T0 + 70_000, messages: [msg({ priority: "high", waitReason: "the project is under FREEZE" })] }), DEFAULT_THRESHOLDS).findings).toEqual([]);
  });

  it("an accepted request never started, or in progress without updates, asks its receiver to report", () => {
    const accepted = msg({ status: "received", actionState: "accepted", acks: { transport: iso(T0), agent: iso(T0), execution: iso(T0 + 60_000), completion: null } });
    expect(ruleActionStalled(input({ now: T0 + 20 * 60_000, messages: [accepted] }), DEFAULT_THRESHOLDS).findings).toEqual([]);
    const r = ruleActionStalled(input({ now: T0 + 40 * 60_000, messages: [accepted] }), DEFAULT_THRESHOLDS);
    expect(r.findings[0]).toMatchObject({ responsibleActor: "tl", allowedNextAction: "notify_responsible_agent", title: 'tl accepted "resume the GLM lane" and has not started it' });
    expect(r.findings[0]!.notice).toMatch(/Report it with update_action/);
    const running = msg({ actionState: "in_progress", actionAt: iso(T0), acks: { transport: iso(T0), agent: iso(T0), execution: iso(T0), completion: null } });
    expect(ruleActionStalled(input({ now: T0 + 40 * 60_000, messages: [running] }), DEFAULT_THRESHOLDS).findings).toEqual([]);
    expect(ruleActionStalled(input({ now: T0 + 70 * 60_000, messages: [running] }), DEFAULT_THRESHOLDS).findings).toHaveLength(1);
  });

  it("both close once the condition is gone: the urgent message is read, the stalled request is reported or withdrawn", () => {
    const read = msg({ priority: "high", status: "received", receivedAt: iso(T0 + 90_000) });
    const u = ruleUrgentUnread(input({ now: T0 + 5 * 3_600_000, messages: [read] }), DEFAULT_THRESHOLDS);
    expect(u.findings).toEqual([]);
    expect(u.clear.map((c) => c.subject)).toEqual([`message:${read.id}`]);
    const held = msg({ priority: "high", waitReason: "the project is under FREEZE" });
    expect(ruleUrgentUnread(input({ now: T0 + 70_000, messages: [held] }), DEFAULT_THRESHOLDS).clear).toHaveLength(1);
    // Still unread: neither a finding before its target nor a clear.
    expect(ruleUrgentUnread(input({ now: T0 + 50_000, messages: [msg({ priority: "high" })] }), DEFAULT_THRESHOLDS).clear).toEqual([]);
    for (const actionState of ["blocked", "done", "declined"] as const) {
      const r = ruleActionStalled(input({ now: T0 + 5 * 3_600_000, messages: [msg({ status: "received", actionState, actionAt: iso(T0), acks: { transport: iso(T0), agent: iso(T0), execution: iso(T0), completion: null } })] }), DEFAULT_THRESHOLDS);
      expect(r.findings).toEqual([]);
      expect(r.clear).toHaveLength(1);
    }
    const fresh = msg({ status: "received", actionState: "in_progress", actionAt: iso(T0 + 69 * 60_000), acks: { transport: iso(T0), agent: iso(T0), execution: iso(T0), completion: null } });
    expect(ruleActionStalled(input({ now: T0 + 70 * 60_000, messages: [fresh] }), DEFAULT_THRESHOLDS).clear).toHaveLength(1);
  });

  it("an agent that cannot read its inbox while messages wait is the owner's; a hidden-tools case has its own incident", () => {
    const broken = { state: "broken" as const, reason: "woken 3 times, never read", runtimeStartedAt: iso(T0), lastCallAt: null, unread: 2, oldestUnreadAt: iso(T0) };
    expect(ruleCommunicationBroken(input({ agents: [obs({ communication: broken })] })).findings[0]).toMatchObject({ subject: "agent:ag_tl", title: "tl cannot read its inbox (2 waiting)", responsibleActor: "owner" });
    expect(ruleCommunicationBroken(input({ agents: [obs({ communication: { ...broken, missingTools: ["mcp__commander__check_inbox"] } })] })).findings).toEqual([]);
    expect(ruleCommunicationBroken(input({ agents: [obs({ communication: { ...broken, unread: 0 } })] })).findings).toEqual([]);
  });

  it("per-agent thresholds replace the project's for that agent's messages", () => {
    const m = msg({ submittedAt: iso(T0), wakes: 0 });
    const fast = applyThresholds(DEFAULT_THRESHOLDS, { queueMinutes: 2 });
    expect(ruleMessageQueued(input({ now: T0 + 5 * 60_000, messages: [m] }), DEFAULT_THRESHOLDS).findings).toEqual([]);
    expect(ruleMessageQueued(input({ now: T0 + 5 * 60_000, messages: [m], agentThresholds: (n) => (n === "tl" ? fast : DEFAULT_THRESHOLDS) }), DEFAULT_THRESHOLDS).findings).toHaveLength(1);
  });
});

describe("dashboard numbers", () => {
  it("messaging stats per agent: last read, read time, read-not-started, actions in flight", () => {
    const ms = [
      msg({ id: "a", receivedAt: iso(T0 + 30_000), status: "received", actionState: undefined }),
      msg({ id: "b", receivedAt: iso(T0 + 90_000), status: "received", actionState: "in_progress" }),
      msg({ id: "c", status: "woken", notices: 2, wakes: 1 }),
      msg({ id: "d", to: { agentId: "ag_other", name: "orch" } }),
    ];
    expect(messagingStats("ag_tl", ms)).toEqual({ lastAckAt: iso(T0 + 90_000), readLatencyP50Ms: 30_000, readLatencyMaxMs: 90_000, readNotStarted: 1, actionsInFlight: 1, notices: 2, wakes: 1 });
  });

  it("GLM capacity: active and idle lanes, what runs, what waits, and why capacity is idle", () => {
    const now = T0;
    const round = (id: string, state: "queued" | "working" | "answered", o: Record<string, unknown> = {}) => ({ id, state, summary: "", role: "backend-dev", branch: `task/${id}`, requestedAt: iso(now - 3_600_000), startedAt: state === "queued" ? null : iso(now - 1_800_000), updatedAt: null, commits: [], uncommitted: null, log: null, outcome: null, outcomeAt: null, ...o });
    const lane: LaneView = {
      name: "glm-coder",
      heartbeatAt: iso(now),
      alive: true,
      paused: null,
      parallel: 4,
      dailyCap: 40,
      startedToday: 7,
      rounds: [
        round("P2-1-r1", "working"),
        round("P2-2-r1", "answered", { outcome: "outcome ts=x id=P2-2-r1 result=done", outcomeAt: iso(now - 600_000) }),
        round("P2-3-r1", "answered", { outcome: "outcome ts=x id=P2-3-r1 result=failed", outcomeAt: iso(now - 7_200_000) }),
      ] as LaneView["rounds"],
      logFix: null,
      observedAt: iso(now),
      evidence: { heartbeat: "", rounds: "" },
    };
    const c = glmCapacity(lane, iso(now - 1_200_000), now);
    expect(c).toMatchObject({ lanes: 4, active: 1, idle: 3, completedToday: 1, failedToday: 1, throughput: { lastHour: 1, last24h: 2 } });
    expect(c.running.map((r) => r.id)).toEqual(["P2-1-r1"]);
    expect(c.awaitingReview.map((r) => r.id)).toEqual(["P2-2-r1"]);
    expect(c.idleReasons).toEqual(["no request waits for it (nothing was sent to the lane)"]);
    expect(glmCapacity({ ...lane, paused: "owner hold" }, null, now).idleReasons).toEqual(["paused: owner hold"]);
    expect(glmCapacity({ ...lane, startedToday: 40 }, null, now).idleReasons).toEqual(["daily cap reached (40/40)"]);
  });
});

describe("a message's timeline", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  it("shows where the time went: stored, wake attempts and results, hook notices, the read, the action", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "timeline-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
    try {
      let clock = T0;
      const journal = await CommsJournal.open(store.files, { now: () => clock });
      const agents = await AgentRegistry.load(store.files);
      const tl = await agents.observe({ projectId: "prj_1", name: "tl", origin: "native", source: "lane1", session: "tl", host: { kind: "docker", container: "lane1" }, nativeSessionId: "11111111-1111-4111-8111-111111111111", account: ".claude" });
      await agents.setState(tl.agentId, "active", "test");
      let box = "";
      const d = new Dispatcher({
        journal,
        agents,
        transport: { observe: async () => ({ command: "claude", lines: ["", "─".repeat(40), `❯ ${box}`, "─".repeat(40), "  ? for shortcuts"] }), paste: async (_a, t) => void (box = t), enter: async () => void (box = "") },
        policy: { paused: () => false, projectStatus: async () => "active", control: () => "none" },
        canReceive: () => true,
        now: () => clock,
        sleep: async () => {},
      });
      const m = await d.submit({ projectId: "prj_1", from: { kind: "agent", id: "ag_orch", name: "orch" }, to: "tl", text: "resume", action: "resume the GLM lane", idempotencyKey: "tl-resume-0001", priority: "high" });
      await d.kick(tl.agentId);
      clock += 60_000;
      await d.midTurnNotice(agents.get(tl.agentId)!, null);
      await d.receive(agents.get(tl.agentId)!);
      await d.actionUpdate(agents.get(tl.agentId)!, m.message.id, "done", "lane resumed", "rounds P2-1-r1 started");
      const steps = d.timeline(m.message.id)!.map((x) => x.step);
      expect(steps).toEqual(["stored", "wake 1", "wake 1 result", "told through its hooks", "read by the receiver", "action done"]);
      expect(d.timeline(m.message.id)!.at(-1)!.detail).toBe("lane resumed; evidence: rounds P2-1-r1 started");
      expect(d.timeline("cm_nope")).toBeNull();
    } finally {
      await store.close();
    }
  });
});

describe("thresholds the owner sets", () => {
  let s: TestServer | null = null;
  afterEach(async () => {
    await s?.close();
    s = null;
  });

  it("stores project and per-agent values; the defaults stay visible; nonsense is refused", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const get = await s.app.inject({ method: "GET", url: `/api/observe/projects/${p.id}/thresholds`, headers: b.headers() });
    expect(get.statusCode).toBe(200);
    expect(get.json().defaults).toMatchObject({ urgentAckSeconds: 60, queueMinutes: 15, maxWakes: 3, progressMinutes: 30 });
    const put = await s.app.inject({ method: "PUT", url: `/api/observe/projects/${p.id}/thresholds`, headers: b.headers(), payload: { values: { urgentAckSeconds: 30 }, agents: { tl: { queueMinutes: 2 } } } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ effective: { urgentAckSeconds: 30, queueMinutes: 15 }, agents: { tl: { queueMinutes: 2 } } });
    expect((await s.app.inject({ method: "PUT", url: `/api/observe/projects/${p.id}/thresholds`, headers: b.headers(), payload: { values: { urgentAckSeconds: 1 } } })).statusCode).toBe(400);
    const store = await ThresholdStore.load(s.store.files, DEFAULT_THRESHOLDS);
    expect(store.forAgent(p.id, "tl")).toMatchObject({ urgentAckMs: 30_000, queueMs: 120_000 });
    expect(store.forAgent(p.id, "orch")).toMatchObject({ urgentAckMs: 30_000, queueMs: 15 * 60_000 });
  });
});
