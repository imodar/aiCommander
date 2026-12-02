import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentsCommCard, GlmCapacityCard } from "../src/components/CommsDashboard";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const now = new Date().toISOString();
let calls: Array<{ method: string; path: string; body: unknown }>;
let routes: Record<string, (body: unknown) => Response>;

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = new URL(url, "http://x").pathname;
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      const h = routes[`${method} ${path}`];
      return h ? h(body) : json(404, { error: { code: "not_found", message: "nope", retryable: false } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const row = (o: Record<string, unknown>) => ({ key: "lane1/tl", kind: "session", agentId: "ag_1", name: "tl", role: null, runtime: "claude-code", account: ".claude", task: null, branch: null, startedAt: null, lastHeartbeatAt: now, lastActivityAt: null, lastProgressAt: null, state: "claude-busy", waitReason: null, responsible: null, unread: 2, openRequests: 2, channel: "connected", communication: null, messaging: { lastAckAt: null, readLatencyP50Ms: 45_000, readLatencyMaxMs: 90_000, readNotStarted: 1, actionsInFlight: 0, notices: 2, wakes: 3 }, ...o });

describe("agents and communication", () => {
  it("shows each agent's inbox health with the reason, and its unread and in-flight work", async () => {
    routes["GET /api/observe/projects/prj_1/agents"] = () =>
      json(200, {
        observedAt: now,
        freshness: "live",
        errors: [],
        notObservable: [],
        agents: [
          row({ communication: { state: "broken", reason: "tl was woken 3 times and never read its inbox since this runtime started", runtimeStartedAt: null, lastCallAt: null, unread: 2, oldestUnreadAt: now } }),
          row({ key: "lane1/orch", agentId: "ag_2", name: "orch", unread: 0, communication: { state: "verified", reason: "this runtime called the Agent Channel", runtimeStartedAt: null, lastCallAt: now, unread: 0, oldestUnreadAt: null } }),
          row({ key: "glm/lane", kind: "service", name: "glm-coder" }),
        ],
      });
    routes["GET /api/observe/projects/prj_1/thresholds"] = () => json(200, { defaults: { queueMinutes: 15, maxWakes: 3, urgentAckSeconds: 60, progressMinutes: 30, promptMinutes: 10, downMinutes: 2, heartbeatMinutes: 10, glmIdleMinutes: 20, resultMinutes: 30 }, effective: { queueMinutes: 15, maxWakes: 3, urgentAckSeconds: 60, progressMinutes: 30, promptMinutes: 10, downMinutes: 2, heartbeatMinutes: 10, glmIdleMinutes: 20, resultMinutes: 30 }, values: {}, agents: {} });
    routes["PUT /api/observe/projects/prj_1/thresholds"] = (b) => json(200, { ...(b as object), defaults: {}, effective: {} });
    render(<AgentsCommCard projectId="prj_1" />);
    expect(await screen.findByText("cannot read")).toBeTruthy();
    expect(screen.getByText(/woken 3 times and never read its inbox/)).toBeTruthy();
    expect(screen.getByText("reads its inbox")).toBeTruthy();
    expect(screen.queryByText("glm-coder")).toBeNull();
    await userEvent.click(screen.getByText("Watchdog thresholds"));
    await userEvent.type(await screen.findByRole("textbox", { name: "Urgent message read within (s)" }), "30");
    await userEvent.type(screen.getByRole("textbox", { name: "tl urgent (s)" }), "20");
    await userEvent.click(screen.getByRole("button", { name: "Save thresholds" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ values: { urgentAckSeconds: 30 }, agents: { tl: { urgentAckSeconds: 20 } } }));
  });
});

describe("delivery and GLM capacity", () => {
  it("shows active and idle lanes, what runs, results waiting, and why capacity is idle", async () => {
    const p = { count: 3, p50Ms: 40_000, p90Ms: 120_000, maxMs: 200_000 };
    routes["GET /api/observe/projects/prj_1/metrics"] = () =>
      json(200, {
        observedAt: now,
        messageDelivery: { messages: 3, readLatency: p, replyLatency: p, unreadNow: 2, oldestUnreadAt: now },
        recovery: { ...p, openNow: 1 },
        notObservable: [],
        glm: { queueWait: p, roundTime: p, queuedNow: 0, capacity: { lanes: 4, active: 1, idle: 3, running: [{ id: "P2-1-r1", role: "backend-dev", branch: "task/P2-1", startedAt: now }], queued: [], completedToday: 5, failedToday: 1, awaitingReview: [{ id: "P2-2-r1", result: "done", at: now }], throughput: { lastHour: 2, last24h: 6 }, idleReasons: ["no request waits for it (nothing was sent to the lane)"], startedToday: 7, dailyCap: 40 } },
      });
    render(<GlmCapacityCard projectId="prj_1" />);
    expect(await screen.findByText(/Lanes:/)).toBeTruthy();
    expect(screen.getByText(/Running: P2-1-r1 \(task\/P2-1\)/)).toBeTruthy();
    expect(screen.getByText(/Results waiting for the Team Lead: P2-2-r1 done/)).toBeTruthy();
    expect(screen.getByLabelText("Why capacity is idle").textContent).toMatch(/nothing was sent to the lane/);
  });
});
