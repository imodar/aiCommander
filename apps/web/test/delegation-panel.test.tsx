import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DelegationPanel } from "../src/components/DelegationPanel";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: Array<{ method: string; path: string; body: unknown }>;
let delegations: unknown[];

beforeEach(() => {
  calls = [];
  delegations = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = new URL(url, "http://x").pathname;
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      if (method === "GET" && path === "/api/comms/projects/prj_1/delegations") return json(200, { delegations, clients: [{ clientId: "client-chatgpt", clientName: "ChatGPT", scopes: ["commander:read", "commander:write"] }] });
      if (method === "GET" && path === "/api/comms/projects/prj_1/agents") return json(200, { agents: [{ agentId: "a1", name: "orch" }, { agentId: "a2", name: "tl" }] });
      if (method === "GET" && path === "/api/comms/projects/prj_1/mirror") return json(200, { enabled: false, writesAllowed: false });
      if (method === "POST" && path === "/api/comms/projects/prj_1/delegations") {
        const d = { id: "dlg_0000000000000001", ...body, clientName: "ChatGPT", createdAt: "x", createdBy: "Modar", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), uses: 0, active: true };
        delegations = [d];
        return json(201, { delegation: d });
      }
      if (method === "POST" && path.endsWith("/revoke")) {
        delegations = [];
        return json(200, { delegation: {} });
      }
      return json(404, { error: { code: "not_found", message: "nope", retryable: false } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("advisor delegation", () => {
  it("the owner delegates to chosen agents, kinds, priority and time, sees it, and revokes it", async () => {
    render(<DelegationPanel projectId="prj_1" />);
    await userEvent.click(await screen.findByText("New delegation"));
    await userEvent.click(await screen.findByRole("checkbox", { name: "tl" }));
    await userEvent.click(screen.getByRole("button", { name: "Delegate" }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/delegations"))?.body).toEqual({ clientId: "client-chatgpt", agents: ["tl"], kinds: ["message", "request"], maxPriority: "normal", hours: 24, note: "" }));
    expect(await screen.findByText(/→ tl/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith("/dlg_0000000000000001/revoke"))).toBe(true));
    expect(screen.getByText(/GitHub writes are off on this server/)).toBeTruthy();
  });
});
