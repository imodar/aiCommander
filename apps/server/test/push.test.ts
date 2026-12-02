import { createPublicKey, verify } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import { SecretVault } from "../src/accounts/vault";
import { PushService, pushEndpointAllowed } from "../src/push/service";

const FCM = "https://fcm.googleapis.com/fcm/send/abc123";
const MOZ = "https://updates.push.services.mozilla.com/wpush/v2/xyz";

describe("owner notifications (Web Push)", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  async function setup(origin: string | null = "https://ai.example.com") {
    root = await mkdtemp(path.join(os.tmpdir(), "push-"));
    const data = path.join(root, "data");
    const secrets = path.join(root, "secrets");
    await mkdir(data);
    await mkdir(secrets);
    await chmod(secrets, 0o700);
    const store = await CommanderStore.open(data, { filesystemPolicy: "warn" } as never);
    const vault = await SecretVault.open(secrets, data);
    const sent: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    let status = 201;
    let clock = Date.parse("2026-12-02T10:00:00Z");
    const fetchFn = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: init.body });
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const push = await PushService.load({ files: store.files, vault, origin, fetch: fetchFn, now: () => clock });
    return { store, push, sent, setStatus: (s: number) => (status = s), tick: (ms: number) => (clock += ms) };
  }

  it("accepts only the push services of the major browsers", () => {
    expect(pushEndpointAllowed(FCM)).toBe(true);
    expect(pushEndpointAllowed(MOZ)).toBe(true);
    expect(pushEndpointAllowed("https://web.push.apple.com/QGx")).toBe(true);
    expect(pushEndpointAllowed("https://db5p.notify.windows.com/w/?token=x")).toBe(true);
    expect(pushEndpointAllowed("http://fcm.googleapis.com/fcm/send/x")).toBe(false);
    expect(pushEndpointAllowed("https://fcm.googleapis.com.evil.example/x")).toBe(false);
    expect(pushEndpointAllowed("https://127.0.0.1/x")).toBe(false);
    expect(pushEndpointAllowed("https://user:pw@fcm.googleapis.com/x")).toBe(false);
    expect(pushEndpointAllowed("https://fcm.googleapis.com:8443/x")).toBe(false);
  });

  it("sends an empty, VAPID-signed push; the key stays the same across restarts; a gone device is removed", async () => {
    const { store, push, sent, setStatus } = await setup();
    try {
      const cfg = await push.config();
      expect(cfg.available).toBe(true);
      await expect(push.subscribe("https://evil.example/x", "phone")).rejects.toThrow(/known browser push service/);
      await push.subscribe(FCM, "phone");
      await push.subscribe(FCM, "phone"); // same device once
      const out = await push.notifyNow({ title: "orch answered ChatGPT", body: "b", url: "/p/prj_1/work" });
      expect(out).toEqual([expect.objectContaining({ ok: true, status: 201 })]);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toBeUndefined(); // no payload: nothing of the message leaves the server
      expect(sent[0]!.headers["Content-Length"]).toBe("0");
      const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(sent[0]!.headers.Authorization!)!;
      expect(m).toBeTruthy();
      const claims = JSON.parse(Buffer.from(m[2]!, "base64url").toString());
      expect(claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "https://ai.example.com" });
      expect(m[4]).toBe(cfg.publicKey);
      const raw = Buffer.from(m[4]!, "base64url");
      const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
      expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3]!, "base64url"))).toBe(true);
      expect(push.summary()[0]).toMatchObject({ title: "orch answered ChatGPT", url: "/p/prj_1/work" });

      const again = await PushService.load({ files: store.files, vault: (push as unknown as { deps: { vault: SecretVault } }).deps.vault, origin: "https://ai.example.com" });
      expect((await again.config()).publicKey).toBe(cfg.publicKey);
      expect((await again.config()).devices.map((x) => x.label)).toEqual(["phone"]);

      setStatus(410);
      await push.sendAll();
      expect((await push.config()).devices).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it("several events close together become one push", async () => {
    const { store, push, sent } = await setup();
    try {
      await push.subscribe(MOZ, "laptop");
      await push.notifyNow({ title: "first", body: "", url: "/" });
      push.notify({ title: "second", body: "", url: "/" });
      push.notify({ title: "third", body: "", url: "/" });
      await new Promise((r) => setTimeout(r, 50));
      expect(sent).toHaveLength(1); // the next push waits for the 20 s spacing and then carries both
      expect(push.summary().map((e) => e.title)).toEqual(["third", "second", "first"]);
    } finally {
      await store.close();
    }
  });

  it("without an https address or a secret store it says why and sends nothing", async () => {
    const { store, push, sent } = await setup(null);
    try {
      expect(await push.config()).toMatchObject({ available: false, reason: expect.stringMatching(/https address/) });
      await expect(push.subscribe(FCM, "phone")).rejects.toThrow(/not available/);
      push.notify({ title: "x", body: "", url: "/" });
      expect(sent).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
