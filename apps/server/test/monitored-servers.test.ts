import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { BridgeError, InfraMonitor, type MonitoredServer } from "@aicommander/monitoring";
import { afterEach, describe, expect, it } from "vitest";
import { SecretVault } from "../src/accounts/vault";
import { ManagedServers, safeBridgeAddress } from "../src/monitoring/servers";

const GOOD = "t".repeat(40);
const dirs: string[] = [];
const stores: CommanderStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A bridge client that accepts only the GOOD token. */
const factory = (s: MonitoredServer) =>
  ({
    async hello() {
      if (s.token !== GOOD) throw new BridgeError("unauthorized", "bridge refused the token", false);
      return { hostMetrics: true, docker: false, containerLogs: false, hostname: s.id, kernel: "6", os: "Linux", bridgeVersion: "0.1.0" };
    },
    async hostMetrics(): Promise<never> {
      throw new BridgeError("unavailable", "x", true);
    },
    async dockerInfo(): Promise<never> {
      throw new BridgeError("unsupported", "x", false);
    },
    async containers(): Promise<never> {
      throw new BridgeError("unsupported", "x", false);
    },
    async container(): Promise<never> {
      throw new BridgeError("unsupported", "x", false);
    },
    async logs(): Promise<never> {
      throw new BridgeError("disabled", "x", false);
    },
  }) as never;

async function setup(withVault = true) {
  const d = await mkdtemp(path.join(os.tmpdir(), "aic-mon-"));
  dirs.push(d);
  await mkdir(path.join(d, "data"), { mode: 0o700 });
  const store = await CommanderStore.open(path.join(d, "data"));
  stores.push(store);
  let vault: SecretVault | null = null;
  if (withVault) {
    await mkdir(path.join(d, "secrets"), { mode: 0o700 });
    vault = await SecretVault.open(path.join(d, "secrets"), path.join(d, "data"));
  }
  const configServer: MonitoredServer = { id: "main", displayName: "Main host", endpoint: { socketPath: "/run/bridge/bridge.sock" }, token: GOOD };
  const fresh = async () => {
    const monitor = new InfraMonitor({ servers: [configServer], clientFactory: factory });
    const managed = await ManagedServers.load(store, vault, monitor, [configServer], { verify: async (s) => void (await (factory(s) as { hello(): Promise<unknown> }).hello()) });
    return { monitor, managed };
  };
  return { d, store, vault, fresh };
}

describe("monitored servers managed from the UI", () => {
  it("accepts only bridge sockets and private, loopback or VPN IPs", () => {
    expect(safeBridgeAddress("unix:/run/b/bridge.sock")).toEqual({ socketPath: "/run/b/bridge.sock" });
    expect(safeBridgeAddress("tcp:10.0.0.5:9300")).toEqual({ host: "10.0.0.5", port: 9300 });
    expect(safeBridgeAddress("tcp:100.101.1.2:9300")).toEqual({ host: "100.101.1.2", port: 9300 });
    expect(safeBridgeAddress("tcp:[fd12::1]:9300")).toEqual({ host: "fd12::1", port: 9300 });
    for (const bad of ["tcp:8.8.8.8:9300", "tcp:bridge.example.com:9300", "tcp:169.254.169.254:80", "unix:relative.sock", "unix:/var/run/docker.sock", "unix:/run/../etc/x", "http://10.0.0.5:9300", "tcp:10.0.0.5:70000"]) {
      expect(() => safeBridgeAddress(bad), bad).toThrow();
    }
  });

  it("verifies the token before saving, keeps it only in the vault, and survives a restart", async () => {
    const t = await setup();
    const { monitor, managed } = await t.fresh();
    await expect(managed.add({ id: "edge", displayName: "Edge", bridge: "tcp:10.0.0.5:9300", token: "w".repeat(40) })).rejects.toThrow(/did not accept/);
    expect(managed.list().map((s) => s.id)).toEqual(["main"]);

    const v = await managed.add({ id: "edge", displayName: "Edge", bridge: "tcp:10.0.0.5:9300", token: GOOD });
    expect(v).toEqual({ id: "edge", displayName: "Edge", bridge: "tcp:10.0.0.5:9300", managedBy: "ui" });
    await expect(managed.add({ id: "edge", displayName: "Again", bridge: "unix:/run/x.sock", token: GOOD })).rejects.toThrow(/already exists/);
    await expect(managed.add({ id: "main", displayName: "Clash", bridge: "unix:/run/x.sock", token: GOOD })).rejects.toThrow(/already exists/);

    const file = await readFile(path.join(t.d, "data", "settings", "monitored-servers.json"), "utf8");
    expect(file).not.toContain(GOOD);
    expect(await t.vault!.get("monitor-edge")).toBe(GOOD);
    await monitor.pollAll();
    expect(monitor.listServers().data?.map((s) => [s.id, s.reachable])).toEqual([
      ["main", true],
      ["edge", true],
    ]);

    // A fresh start loads it again with its token.
    const again = await t.fresh();
    expect(again.monitor.has("edge")).toBe(true);
    expect(again.managed.list().map((s) => `${s.id}:${s.managedBy}`)).toEqual(["main:config", "edge:ui"]);
  });

  it("removes only UI servers, and forgets their token", async () => {
    const t = await setup();
    const { monitor, managed } = await t.fresh();
    await managed.add({ id: "edge", displayName: "Edge", bridge: "unix:/run/edge/bridge.sock", token: GOOD });
    await expect(managed.remove("main")).rejects.toThrow(/config file/);
    await expect(managed.remove("nope")).rejects.toThrow(/no such server/);
    await managed.remove("edge");
    expect(monitor.has("edge")).toBe(false);
    expect(await t.vault!.get("monitor-edge")).toBeNull();
    expect(managed.list().map((s) => s.id)).toEqual(["main"]);
  });

  it("without the secret store, servers can be viewed but not added", async () => {
    const t = await setup(false);
    const { managed } = await t.fresh();
    expect(managed.canManage).toBe(false);
    await expect(managed.add({ id: "edge", displayName: "Edge", bridge: "tcp:10.0.0.5:9300", token: GOOD })).rejects.toThrow(/secret store/);
  });
});
