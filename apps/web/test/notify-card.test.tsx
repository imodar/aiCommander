import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceLabel, NotifyCard } from "../src/components/NotifyCard";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: Array<{ method: string; path: string; body: unknown }>;
let devices: Array<{ id: string; label: string; createdAt: string }>;

beforeEach(() => {
  calls = [];
  devices = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = new URL(url, "http://x").pathname;
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      if (method === "GET" && path === "/api/push/config") return json(200, { available: true, publicKey: "BEl6cGVuZXJhdGVkX2tleV9mb3JfdGVzdHNfb25seV9hYmNkZWZnaGlqa2xtbm9wcQ", devices });
      if (method === "POST" && path === "/api/push/subscriptions") {
        devices = [{ id: "ps_0000000000000001", label: body.label, createdAt: "2026-12-02T10:00:00Z" }];
        return json(200, { id: "ps_0000000000000001" });
      }
      if (method === "POST" && path === "/api/push/test") return json(200, { devices: [{ id: "ps_0000000000000001", ok: true, status: 201 }] });
      return json(404, { error: { code: "not_found", message: "nope", retryable: false } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("notifications on this device", () => {
  it("says what to do when the browser cannot receive them", async () => {
    render(<NotifyCard />);
    expect(await screen.findByText(/add Commander to the Home Screen/)).toBeTruthy();
  });

  it("asks permission, subscribes with the server's key, registers the device, and can send a test", async () => {
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", unsubscribe: vi.fn(async () => true) };
    let current: typeof sub | null = null;
    const pushManager = { getSubscription: vi.fn(async () => current), subscribe: vi.fn(async () => (current = sub)) };
    const reg = { pushManager };
    vi.stubGlobal("Notification", { requestPermission: vi.fn(async () => "granted") });
    vi.stubGlobal("PushManager", function PushManager() {});
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { register: vi.fn(async () => reg), getRegistration: vi.fn(async () => (current ? reg : undefined)), ready: Promise.resolve(reg) } });
    try {
      render(<NotifyCard />);
      await userEvent.click(await screen.findByRole("button", { name: "Notify me on this device" }));
      await waitFor(() => expect(calls.some((c) => c.path === "/api/push/subscriptions")).toBe(true));
      expect(pushManager.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
      expect(calls.find((c) => c.path === "/api/push/subscriptions")!.body).toMatchObject({ endpoint: sub.endpoint });
      expect(await screen.findByText("This device will be notified.")).toBeTruthy();
      await userEvent.click(await screen.findByRole("button", { name: "Send a test" }));
      expect(await screen.findByText("Sent to 1 of 1 device(s).")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Turn off on this device" })).toBeTruthy();
    } finally {
      delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
    }
  });

  it("names the device without anything identifying", () => {
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iPhone/iPad");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0")).toBe("Edge on Windows");
  });
});
