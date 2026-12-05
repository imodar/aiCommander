import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommsMessage, Incident, SwitchOperation } from "../src/api/comms";
import { ControlBar, IncidentsPanel, MessagesPanel, SwitchProgress, stepStates } from "../src/components/ProjectOps";

const now = new Date().toISOString();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }>;
let routes: Record<string, (body: Record<string, unknown> | null) => Response>;

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = new URL(url, "http://x").pathname;
      const method = init.method ?? "GET";
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ method, path, body });
      const h = routes[`${method} ${path}`];
      return h ? h(body) : json(404, { error: { code: "not_found", message: "nope", retryable: false } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const op = (over: Partial<SwitchOperation>): SwitchOperation => ({
  id: "sw_0000000000000001",
  agent: "orch",
  source: "lane1",
  session: "orch",
  from: ".claude",
  to: ".claude-b",
  mode: "idle",
  step: "requested",
  reached: "requested",
  requestedAt: now,
  history: [{ at: now, step: "requested", outcome: "ok", detail: "" }],
  quota: "unknown",
  ...over,
});
const name = (c: string) => (c === ".claude" ? "default" : c.replace(".claude-", ""));

describe("account switch progress", () => {
  it("never says done before the server committed; shows each step as the server reports it", () => {
    const running = op({ step: "requested", reached: "safe_point", history: [{ at: now, step: "preflight", outcome: "ok", detail: "signed in" }, { at: now, step: "safe_point", outcome: "ok", detail: "held" }, { at: now, step: "old_stopped", outcome: "started", detail: "" }] });
    const s = stepStates(running);
    expect(s.find((x) => x.step === "old_stopped")?.state).toBe("running");
    expect(s.find((x) => x.step === "committed")?.state).toBe("pending");
  });

  it("follows a switch to its verified end", async () => {
    let n = 0;
    routes["GET /api/direct/switch/sw_0000000000000001"] = () => {
      n++;
      return json(200, { operation: n < 2 ? op({ step: "requested", reached: "preflight", history: [{ at: now, step: "preflight", outcome: "ok", detail: "own login" }] }) : op({ step: "committed", reached: "committed", history: [...["preflight", "safe_point", "old_stopped", "transferred", "launched", "verified", "committed"].map((st) => ({ at: now, step: st, outcome: "ok" as const, detail: `${st} ok` }))] }) });
    };
    const done = vi.fn();
    render(<SwitchProgress initial={op({})} accountName={name} onFinished={done} />);
    expect(screen.queryByText(/Switched\./)).toBeNull();
    expect(await screen.findByText(/Switched\. Held messages are delivered now\./, {}, { timeout: 6000 })).toBeTruthy();
    await waitFor(() => expect(done).toHaveBeenCalledWith(expect.objectContaining({ step: "committed" })));
  }, 10_000);

  it("a failed switch shows its reason and only the recovery the server offers", async () => {
    const failed = op({ step: "failed", reached: "old_stopped", failure: { step: "verified", reason: "restoration not verified: the new runtime has not reached the Agent Channel yet", recovery: ["retry", "rollback"] } });
    routes["POST /api/direct/switch/sw_0000000000000001/recover"] = () => json(200, { operation: op({ step: "rolled_back", reached: "old_stopped" }) });
    render(<SwitchProgress initial={failed} accountName={name} />);
    expect(screen.getByRole("alert").textContent).toMatch(/has not reached the Agent Channel/);
    expect(screen.queryByRole("button", { name: /Abandon/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Roll back to default" }));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ action: "rollback" });
    expect(await screen.findByText(/Rolled back/)).toBeTruthy();
  });
});

describe("a switch whose only missing evidence is the Agent Channel", () => {
  it("offers keeping it on the new account, and shows the warning after", async () => {
    const failed = op({ step: "failed", reached: "launched", failure: { step: "verified", reason: "restoration not verified: the new runtime never called the Agent Channel", recovery: ["retry", "rollback", "accept"] } });
    routes["POST /api/direct/switch/sw_0000000000000001/recover"] = () => json(200, { operation: op({ step: "committed", reached: "committed", warning: "Accepted by Modar without the Agent Channel: messages cannot be delivered to it until that is fixed." }) });
    render(<SwitchProgress initial={failed} accountName={name} />);
    await userEvent.click(screen.getByRole("button", { name: "Keep it on b without the Agent Channel" }));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ action: "accept" });
    expect(await screen.findByText(/without the Agent Channel: messages cannot be delivered/)).toBeTruthy();
  });
});

describe("messages to sessions", () => {
  const msg = (over: Partial<CommsMessage>): CommsMessage => ({
    id: "cm_00000000000000000000000001",
    projectId: "prj_1",
    from: { kind: "owner", id: "owner", name: "Modar" },
    authority: "owner-instruction",
    to: { agentId: "ag_0000000000000001", name: "orch" },
    kind: "message",
    status: "queued",
    waitReason: "not delivered: Claude Code is waiting on a permission prompt",
    submittedAt: now,
    replies: [],
    wakes: 0,
    ...over,
  });

  it("sends with one key per composed message (a retry after an error reuses it) and shows real states", async () => {
    routes["GET /api/comms/projects/prj_1/agents"] = () => json(200, { agents: [{ agentId: "ag_0000000000000001", name: "orch", origin: "native", source: "lane1", session: "orch", binding: { generation: 1, state: "active", account: ".claude", nativeSessionId: null }, pending: 1 }] });
    let fail = true;
    routes["POST /api/comms/projects/prj_1/messages"] = () => (fail ? json(503, { error: { code: "unavailable", message: "try again", retryable: true } }) : json(201, { message: msg({}), duplicate: false }));
    const refresh = vi.fn();
    render(<MessagesPanel projectId="prj_1" paused={false} msgs={{ data: { messages: [msg({}), (({ waitReason: _w, ...m }) => m)(msg({ id: "cm_00000000000000000000000002", status: "replied", kind: "request", action: "re-run CI", actionState: "in_progress" }))] }, error: null, refresh }} />);
    expect(await screen.findByRole("option", { name: /orch · 1 unread/ })).toBeTruthy();
    const list = screen.getByRole("list", { name: "Recent messages" });
    expect(within(list).getByText("Waiting")).toBeTruthy();
    expect(within(list).getByText(/permission prompt/)).toBeTruthy();
    expect(within(list).getByText("Answered")).toBeTruthy();
    expect(within(list).getByText("Action: in_progress")).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "Message to the session" }), "status of PR 12?");
    await userEvent.click(screen.getByRole("button", { name: /Send/ }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: /Send/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const sends = calls.filter((c) => c.method === "POST");
    expect(sends).toHaveLength(2);
    expect(sends[0]!.body).toMatchObject({ to: "orch", text: "status of PR 12?" });
    expect(sends[1]!.body!.idempotencyKey).toBe(sends[0]!.body!.idempotencyKey);
  });
  it("moves finished messages out of the open list", async () => {
    routes["GET /api/comms/projects/prj_1/agents"] = () => json(200, { agents: [] });
    const done = msg({ id: "cm_00000000000000000000000003", status: "received", waitReason: undefined as unknown as string });
    const doneReq = msg({ id: "cm_00000000000000000000000004", status: "replied", kind: "request", action: "x", actionState: "done" });
    const open = msg({ id: "cm_00000000000000000000000005", status: "replied", kind: "request", action: "y", actionState: "in_progress" });
    render(<MessagesPanel projectId="prj_1" paused={false} msgs={{ data: { messages: [done, doneReq, open] }, error: null, refresh: vi.fn() }} />);
    const list = await screen.findByRole("list", { name: "Recent messages" });
    expect(within(list).getAllByRole("listitem").length).toBe(1);
    expect(screen.getByText("Finished (2 latest)")).toBeTruthy();
  });
});

describe("why a message waits", () => {
  it("an unclear wake shows what was actually seen, not a generic wait", async () => {
    const { waitText } = await import("../src/components/ProjectOps");
    const base = { id: "cm_1", projectId: "p", from: { kind: "owner" as const, id: "o", name: "Modar" }, authority: "owner-instruction" as const, to: { agentId: "a", name: "orch" }, kind: "message" as const, submittedAt: now, replies: [], wakes: 1 };
    expect(waitText({ ...base, status: "uncertain", waitReason: "waiting before the next wake", lastWake: { at: now, result: "uncertain", reason: "after the paste the input box did not show exactly the wake line; Enter was not pressed" } })).toMatch(/Enter was not pressed\. Commander checks the screen again/);
    expect(waitText({ ...base, status: "replied" })).toBeNull();
  });
});

describe("project control", () => {
  it("sets HOLD with a reason after a confirmation", async () => {
    routes["PUT /api/comms/projects/prj_1/control"] = (b) => json(200, { ...b, setAt: now, setBy: "Modar" });
    const changed = vi.fn();
    render(<ControlBar projectId="prj_1" control={{ state: "none" }} onChanged={changed} />);
    await userEvent.click(screen.getByRole("radio", { name: "Hold" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Reason" }), "release day");
    await userEvent.click(screen.getByRole("button", { name: "Set Hold" }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ state: "hold", reason: "release day" });
  });
});

describe("bottlenecks", () => {
  it("shows each incident with its responsible actor and evidence, and what cannot be observed", async () => {
    const inc: Incident = {
      id: "inc_00000000000000000001",
      rule: "blocked-prompt",
      projectId: "prj_1",
      subject: "orch",
      scope: "agent",
      title: "orch waits on a permission prompt",
      impact: "Its work and 2 messages wait.",
      responsibleActor: "owner",
      allowedNextAction: "owner_decision",
      status: "open",
      evidence: [{ source: "terminal of lane1/orch", observedAt: now, value: "Do you want to proceed?", confidence: "inferred" }],
      firstSeen: now,
      lastSeen: now,
      resolvedAt: null,
      attempts: [],
      escalated: false,
      suppressed: null,
    };
    routes["GET /api/observe/projects/prj_1/incidents"] = () => json(200, { open: [inc], resolved: [], host: { open: [], resolved: [] }, evaluatedAt: now, coverage: [{ rule: "blocked-prompt", note: "observed" }, { rule: "pr-gate-waiting", note: "not observable: branch protection is not read" }] });
    render(<IncidentsPanel projectId="prj_1" />);
    expect(await screen.findByText("orch waits on a permission prompt")).toBeTruthy();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText(/Do you want to proceed\?/)).toBeTruthy();
    expect(screen.getByText(/What Commander cannot see yet \(1\)/)).toBeTruthy();
    expect(screen.getByText(/branch protection is not read/)).toBeTruthy();
  });

  it("shows one card per agent: the cause, the waiting messages, one button, readable times", async () => {
    const base = { projectId: "prj_1", scope: "agent", responsibleActor: "owner", allowedNextAction: "owner_decision", status: "open", firstSeen: "2026-12-02T16:40:04.167Z", lastSeen: now, resolvedAt: null, attempts: [], escalated: false, suppressed: null, agent: { name: "pm", key: "lane1/pm" } } as const;
    const ev = (value: string) => [{ source: "comms journal", observedAt: now, value, confidence: "verified" }];
    const inc = (n: number, rule: string, title: string, impact: string): Incident => ({ ...base, attempts: [], id: `inc_0000000000000000000${n}`, rule, subject: `x${n}`, title, impact, evidence: ev(impact) }) as Incident;
    const open = [
      inc(1, "message-queued", "5 messages to pm not read", "pm has not read 5 messages (oldest since 2026-12-03T02:39:31.434Z); senders wait on it."),
      inc(2, "communication-broken", "pm cannot read its inbox (1 waiting)", "pm was woken 3 times and never read its inbox since this runtime started at 2026-12-02T16:40:04.167Z."),
      inc(3, "urgent-unread", "high message to pm not read after 158191 s", "orch asked pm with high priority to: file tasks"),
      inc(4, "urgent-unread", "high message to pm not read after 150859 s", "orch asked pm with high priority to: build"),
      inc(5, "runtime-down", "pm is not running Claude Code with work waiting", "5 unread message(s) and 5 open request(s) for pm cannot be handled until it runs again."),
    ];
    let started: unknown = null;
    routes["GET /api/observe/projects/prj_1/incidents"] = () => json(200, { open, resolved: [], host: { open: [], resolved: [] }, evaluatedAt: now, coverage: [{ rule: "", note: "" }] });
    routes["POST /api/direct/projects/prj_1/native/start"] = (body) => {
      started = body;
      return json(200, { restarted: false, resumes: "own", launch: [], launchKnown: true });
    };
    render(<IncidentsPanel projectId="prj_1" />);
    expect(await screen.findByText("pm is not running")).toBeTruthy();
    expect(screen.getAllByTestId("incident-group")).toHaveLength(1);
    expect(screen.getByText("5 messages wait for it, 2 of them high priority.")).toBeTruthy();
    expect(screen.queryByText(/What Commander cannot see/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/158191|2026-12-0/);
    expect(document.body.textContent).toMatch(/not read after 2 d/);
    await userEvent.click(screen.getByRole("button", { name: /Start pm/ }));
    await waitFor(() => expect(started).toEqual({ source: "lane1", session: "pm" }));
    expect(await screen.findByText(/Started\. This clears once pm reads its messages/)).toBeTruthy();
    const dismissed: string[] = [];
    for (let n = 1; n <= 5; n++)
      routes[`POST /api/observe/projects/prj_1/incidents/inc_0000000000000000000${n}/dismiss`] = () => {
        dismissed.push(`${n}`);
        return json(200, { open: [], resolved: [], host: { open: [], resolved: [] }, evaluatedAt: now, coverage: [] });
      };
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(dismissed.sort()).toEqual(["1", "2", "3", "4", "5"]));
  });
});

describe("inbox health of the selected session", () => {
  it("shows a broken inbox with its reason, and nothing more when verified", async () => {
    const { CommLine } = await import("../src/components/ProjectOps");
    const { unmount } = render(<CommLine c={{ state: "broken", reason: "tl was woken 3 times and never read its inbox since this runtime started", runtimeStartedAt: null, lastCallAt: null, unread: 1, oldestUnreadAt: null }} />);
    expect(screen.getByText("Cannot read its inbox")).toBeTruthy();
    expect(screen.getByText(/woken 3 times and never read/)).toBeTruthy();
    unmount();
    render(<CommLine c={{ state: "verified", reason: "this runtime called the Agent Channel at x", runtimeStartedAt: null, lastCallAt: null, unread: 0, oldestUnreadAt: null }} />);
    expect(screen.getByText("Reads its inbox")).toBeTruthy();
    expect(screen.queryByText(/called the Agent Channel/)).toBeNull();
  });
});
