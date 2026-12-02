import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveSession } from "../src/api/direct";
import { TransferPanel } from "../src/components/Transfer";

const now = new Date().toISOString();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const live = (name: string, account: string | null): LiveSession => ({
  source: "auto-lane1", sourceLabel: "lane1", sourceKind: "docker", name, title: name, claude: true, command: "claude", path: "/srv/app",
  running: true, state: "idle", attachedClients: 0, createdAt: now, preview: null, native: { resumes: "own", account }, channel: { state: "connected", name, restartNeeded: false },
});
const op = (session: string, step: string, extra: Record<string, unknown> = {}) => ({
  id: `sw_${session === "orch" ? "0000000000000001" : "0000000000000002"}`, agent: session, source: "auto-lane1", session, from: ".claude", to: ".claude-second", mode: "idle",
  step, reached: step === "committed" ? "committed" : "requested", requestedAt: now, quota: "unknown",
  history: step === "committed" ? ["preflight", "safe_point", "old_stopped", "transferred", "launched", "verified", "committed"].map((s) => ({ at: now, step: s, outcome: "ok", detail: `${s} ok` })) : [{ at: now, step: "requested", outcome: "ok", detail: "" }],
  ...extra,
});
let events: string[];
let blockedOps: unknown[] = [];

beforeEach(() => {
  events = [];
  blockedOps = [];
  const state: Record<string, number> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const p = new URL(url, "http://x").pathname;
      const method = init.method ?? "GET";
      if (p === "/api/direct/projects/prj_1/native/accounts")
        return json(200, { accounts: [{ config: ".claude", signedIn: true, email: "first@example.com" }, { config: ".claude-second", signedIn: true, email: "second@example.com" }] });
      if (p === "/api/direct/projects/prj_1/native/processes")
        return json(200, {
          processes: [
            { config: ".claude", pid: 101, sessionId: null, tmuxSession: "orch", cwd: "/srv/app" },
            { config: ".claude", pid: 102, sessionId: null, tmuxSession: "tl", cwd: "/srv/app" },
            { config: ".claude", pid: 4242, sessionId: null, tmuxSession: null, cwd: "/srv/other" },
          ],
        });
      if (p === "/api/direct/projects/prj_1/switches") return json(200, { operations: blockedOps });
      if (method === "POST" && p === "/api/direct/projects/prj_1/native/switch") {
        const body = JSON.parse(String(init.body)) as { session: string; account: string };
        events.push(`start ${body.session} -> ${body.account}`);
        return json(202, { operation: op(body.session, "requested") });
      }
      const m = /^\/api\/direct\/switch\/(sw_\d+)$/.exec(p);
      if (m) {
        const session = m[1] === "sw_0000000000000001" ? "orch" : "tl";
        state[session] = (state[session] ?? 0) + 1;
        if (state[session] < 2) return json(200, { operation: op(session, "requested") });
        events.push(`verified ${session}`);
        return json(200, { operation: op(session, "committed") });
      }
      return json(404, { error: { code: "not_found", message: "nope", retryable: false } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("Transfer", () => {
  it("moves the chosen sessions one after another and says when all are moved and verified", async () => {
    render(<TransferPanel projectId="prj_1" sessions={[live("orch", ".claude"), live("tl", ".claude")]} paused={false} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: /Transfer accounts/ }));
    const dialog = screen.getByRole("dialog", { name: /Transfer sessions/ });
    // Everything on the account, also a Claude Code process Commander does not manage.
    expect(await within(dialog).findByText(/On first@example\.com \(default sign-in\) · 3 running/)).toBeTruthy();
    expect(within(dialog).getByText(/Also uses this account: runs outside tmux/)).toBeTruthy();
    expect(within(dialog).getByText(/pid 4242 · \/srv\/other/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    await userEvent.click(await within(dialog).findByRole("radio", { name: /second@example\.com/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Move 2 sessions" }));
    expect(await within(dialog).findByText(/Transfer complete: all 2 sessions moved to second@example\.com \(second\) and verified\./, {}, { timeout: 12_000 })).toBeTruthy();
    // One after another: tl starts only after orch was verified.
    expect(events).toEqual(["start orch -> .claude-second", "verified orch", "start tl -> .claude-second", "verified tl"]);
    expect(within(dialog).getAllByText("moved")).toHaveLength(2);
  }, 20_000);

  it("a session already on the target is skipped, and a refusal is reported with its reason", async () => {
    const fetchFn = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const base = fetchFn.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchFn.mockImplementation(async (url: string, init: RequestInit = {}) => {
      const p = new URL(url, "http://x").pathname;
      if (/^\/api\/direct\/switch\/sw_0000000000000001$/.test(p)) return json(200, { operation: op("orch", "refused", { failure: { step: "preflight", reason: "the session is not idle", recovery: [] } }) });
      // What actually runs decides the account shown: tl's process runs on the second account.
      if (p === "/api/direct/projects/prj_1/native/processes")
        return json(200, { processes: [{ config: ".claude", pid: 101, sessionId: null, tmuxSession: "orch", cwd: "/srv/app" }, { config: ".claude-second", pid: 102, sessionId: null, tmuxSession: "tl", cwd: "/srv/app" }] });
      return base(url, init);
    });
    render(<TransferPanel projectId="prj_1" sessions={[live("orch", ".claude"), live("tl", ".claude-second")]} paused={false} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: /Transfer accounts/ }));
    const dialog = screen.getByRole("dialog");
    await within(dialog).findByText(/On second@example\.com/);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /orch/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /tl/ }));
    await userEvent.click(await within(dialog).findByRole("radio", { name: /second@example\.com/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Move 2 sessions" }));
    expect(await within(dialog).findByText(/0 moved, 1 not moved/, {}, { timeout: 8000 })).toBeTruthy();
    expect(within(dialog).getByText("already on that account")).toBeTruthy();
    expect(within(dialog).getAllByText("the session is not idle").length).toBeGreaterThan(0);
  }, 15_000);
});

describe("Transfer and an unfinished switch", () => {
  it("a session whose switch stopped part-way is shown but cannot be selected", async () => {
    blockedOps = [op("orch", "failed", { failure: { step: "verified", reason: "x", recovery: ["retry", "rollback"] } })];
    render(<TransferPanel projectId="prj_1" sessions={[live("orch", ".claude"), live("tl", ".claude")]} paused={false} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: /Transfer accounts/ }));
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByText(/has a switch that is not finished/)).toBeTruthy();
    expect((within(dialog).getByRole("checkbox", { name: /orch/ }) as HTMLInputElement).disabled).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    expect((within(dialog).getByRole("checkbox", { name: /tl/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByRole("checkbox", { name: /orch/ }) as HTMLInputElement).checked).toBe(false);
  });
});
