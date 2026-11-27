import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../src/auth/AuthContext";
import { ServersManager } from "../src/components/ServersManager";
import { owner } from "./fixtures";

const now = "2026-11-27T01:00:00.000Z";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
type Call = { method: string; path: string; body: unknown };
let calls: Call[];
let servers: Array<{ id: string; displayName: string; bridge: string; managedBy: "config" | "ui" }>;

beforeEach(() => {
  calls = [];
  servers = [{ id: "main", displayName: "Main host", bridge: "unix:/run/bridge/bridge.sock", managedBy: "config" }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://x");
      const c: Call = { method: init?.method ?? "GET", path: u.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(c);
      if (c.path === "/api/auth/me") return json(200, { actor: owner, csrfToken: "c".repeat(32), expiresAt: now });
      if (c.path === "/api/monitoring/servers" && c.method === "POST") {
        const b = c.body as { id: string; displayName: string; bridge: string; token: string };
        if (b.bridge.startsWith("tcp:8.")) return json(400, { error: { code: "invalid_input", message: "only loopback, private or VPN addresses", retryable: false } });
        servers.push({ id: b.id, displayName: b.displayName, bridge: b.bridge, managedBy: "ui" });
        return json(201, { data: servers.at(-1) });
      }
      if (c.path === "/api/monitoring/servers/edge" && c.method === "DELETE") {
        servers = servers.filter((s) => s.id !== "edge");
        return json(200, { data: { canManage: true, servers } });
      }
      if (c.path === "/api/monitoring/servers") return json(200, { data: { canManage: true, servers } });
      return json(404, { error: { code: "not_found", message: "Route not found.", retryable: false } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ServersManager", () => {
  it("adds a server after the server accepts it, shows refusals, and removes only added servers", async () => {
    const changed = vi.fn();
    render(
      <AuthProvider>
        <ServersManager onChanged={changed} />
      </AuthProvider>,
    );
    expect(await screen.findByText("Main host")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Remove Main host/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /Add server/ }));
    await userEvent.type(screen.getByLabelText("Name"), "Edge");
    await userEvent.type(screen.getByLabelText(/^Id/), "edge");
    await userEvent.type(screen.getByLabelText("Bridge address"), "tcp:8.8.8.8:9300");
    await userEvent.type(screen.getByLabelText("Bridge token"), "t".repeat(40));
    await userEvent.click(screen.getByRole("button", { name: "Check and add" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/private or VPN/);

    await userEvent.clear(screen.getByLabelText("Bridge address"));
    await userEvent.type(screen.getByLabelText("Bridge address"), "tcp:10.0.0.5:9300");
    await userEvent.click(screen.getByRole("button", { name: "Check and add" }));
    expect(await screen.findByText("Edge")).toBeTruthy();
    expect(changed).toHaveBeenCalled();
    expect(calls.filter((c) => c.method === "POST").at(-1)?.body).toEqual({ id: "edge", displayName: "Edge", bridge: "tcp:10.0.0.5:9300", token: "t".repeat(40) });
    expect(screen.queryByDisplayValue("t".repeat(40))).toBeNull(); // the token is cleared from the form

    await userEvent.click(screen.getByRole("button", { name: "Remove Edge" }));
    expect(await screen.findByText("Main host")).toBeTruthy();
    expect(screen.queryByText("Edge")).toBeNull();
  });
});
