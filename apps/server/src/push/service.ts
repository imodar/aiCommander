import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import type { SecretVault } from "../accounts/vault";
import { HttpError } from "../http/errors";

/*
 * Owner notifications on a phone or desktop (Web Push), so the owner hears about an agent's answer or a
 * stuck message while no Commander page is open.
 *
 * - A push carries no payload: nothing of a message (not its text, not even who sent it) leaves the
 *   server through the push service. The device's service worker then asks Commander itself (signed in,
 *   same origin) what happened, and shows that; if it cannot, it shows a generic line.
 * - The VAPID key pair is made on first use and kept in the secret store (AICOMMANDER_SECRETS_DIR).
 * - A subscription is the push service's URL for one browser. Only the push services of the major
 *   browsers are accepted, so the server never posts to an address someone typed.
 * - A subscription the push service reports gone (404/410) is removed.
 */

const FILE = ["settings", "push-subscriptions.json"];
const KEY_ID = "push-vapid";
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^[a-z0-9.-]+\.push\.services\.mozilla\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^web\.push\.apple\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

const Subscription = z.strictObject({
  id: z.string().regex(/^ps_[0-9a-f]{16}$/),
  endpoint: z.string().max(1000),
  label: z.string().max(80),
  createdAt: z.string(),
  lastOkAt: z.string().optional(),
  lastError: z.string().max(200).optional(),
});
type Subscription = z.infer<typeof Subscription>;
const SubsFile = z.strictObject({ schemaVersion: z.literal(1), subscriptions: z.array(Subscription).max(20) });

export interface PushEvent {
  /** Short, no message content: "orch answered ChatGPT". */
  title: string;
  body: string;
  /** A path in Commander to open on click. */
  url: string;
  at: string;
}

export interface PushDeps {
  files: FileStore;
  vault: SecretVault | null;
  /** The https origin Commander is reached at (the VAPID contact); null: notifications are off. */
  origin: string | null;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

const b64url = (b: Buffer) => b.toString("base64url");

/** Only https URLs of a known browser push service. */
export function pushEndpointAllowed(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && (u.port === "" || u.port === "443") && !u.username && !u.password && PUSH_HOSTS.some((r) => r.test(u.hostname));
  } catch {
    return false;
  }
}

export class PushService {
  private subs: Subscription[] = [];
  private keys: { privatePem: string; publicRaw: string } | null = null;
  private readonly recent: PushEvent[] = [];
  private lastSentAt = 0;
  private pending: ReturnType<typeof setTimeout> | null = null;

  private constructor(private readonly deps: PushDeps) {}

  static async load(deps: PushDeps): Promise<PushService> {
    const s = new PushService(deps);
    const f = await deps.files.readJson(FILE, SubsFile).catch(() => null);
    s.subs = f?.subscriptions ?? [];
    return s;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Why notifications cannot work on this server, or null. */
  unavailable(): string | null {
    if (!this.deps.vault) return "the secret store is not configured on this server (AICOMMANDER_SECRETS_DIR)";
    if (!this.deps.origin) return "Commander has no https address (AICOMMANDER_PUBLIC_BASE_URL or an https AICOMMANDER_ALLOWED_ORIGINS)";
    return null;
  }

  private async keyPair(): Promise<{ privatePem: string; publicRaw: string }> {
    if (this.keys) return this.keys;
    const why = this.unavailable();
    if (why) throw new HttpError(409, "conflict", `notifications are not available: ${why}`);
    let pem = await this.deps.vault!.get(KEY_ID);
    if (!pem) {
      pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      await this.deps.vault!.put(KEY_ID, pem);
    }
    const jwk = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" }) as { x: string; y: string };
    const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
    this.keys = { privatePem: pem, publicRaw: b64url(raw) };
    return this.keys;
  }

  async config(): Promise<{ available: boolean; reason?: string; publicKey?: string; devices: Array<Omit<Subscription, "endpoint">> }> {
    const why = this.unavailable();
    const devices = this.subs.map(({ endpoint: _e, ...d }) => d);
    if (why) return { available: false, reason: why, devices };
    return { available: true, publicKey: (await this.keyPair()).publicRaw, devices };
  }

  private async save(): Promise<void> {
    await this.deps.files.mutex.run("settings:push", () => this.deps.files.writeJson(FILE, SubsFile, { schemaVersion: 1, subscriptions: this.subs }));
  }

  async subscribe(endpoint: string, label: string): Promise<{ id: string }> {
    if (this.unavailable()) throw new HttpError(409, "conflict", `notifications are not available: ${this.unavailable()}`);
    if (!pushEndpointAllowed(endpoint)) throw new HttpError(400, "invalid_input", "that is not the address of a known browser push service");
    const id = `ps_${createHash("sha256").update(endpoint).digest("hex").slice(0, 16)}`;
    if (!this.subs.some((s) => s.id === id)) {
      if (this.subs.length >= 20) throw new HttpError(409, "conflict", "at most 20 devices; remove one first");
      this.subs.push({ id, endpoint, label: label.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 80) || "device", createdAt: new Date(this.now()).toISOString() });
      await this.save();
    }
    return { id };
  }

  async unsubscribe(by: { id?: string; endpoint?: string }): Promise<boolean> {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => s.id !== by.id && s.endpoint !== by.endpoint);
    if (this.subs.length === before) return false;
    await this.save();
    return true;
  }

  /** What the device's service worker shows: the latest events, newest first (owner only, no message text). */
  summary(): PushEvent[] {
    return [...this.recent].reverse().slice(0, 5);
  }

  /**
   * Records an event and pushes to every device. Pushes are coalesced: at most one per 20 seconds; the
   * device shows the latest events when it wakes.
   */
  notify(e: Omit<PushEvent, "at">): void {
    this.record(e);
    if (!this.subs.length || this.unavailable()) return;
    const wait = Math.max(0, this.lastSentAt + 20_000 - this.now());
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      this.lastSentAt = this.now();
      void this.sendAll().catch((err: unknown) => this.deps.log?.(`push failed: ${err instanceof Error ? err.message : "error"}`));
    }, wait);
    this.pending.unref?.();
  }

  private record(e: Omit<PushEvent, "at">): void {
    this.recent.push({ ...e, at: new Date(this.now()).toISOString() });
    while (this.recent.length > 20) this.recent.shift();
  }

  /** Records an event and pushes it to every device at once (the owner's test). */
  async notifyNow(e: Omit<PushEvent, "at">): Promise<Array<{ id: string; ok: boolean; status: number | null }>> {
    this.record(e);
    this.lastSentAt = this.now();
    return this.sendAll();
  }

  /** Sends one empty push to every device now; returns each device's outcome. */
  async sendAll(): Promise<Array<{ id: string; ok: boolean; status: number | null }>> {
    const { privatePem, publicRaw } = await this.keyPair();
    const out: Array<{ id: string; ok: boolean; status: number | null }> = [];
    const gone: string[] = [];
    for (const s of this.subs) {
      const aud = new URL(s.endpoint).origin;
      const head = b64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
      const claims = b64url(Buffer.from(JSON.stringify({ aud, exp: Math.floor(this.now() / 1000) + 12 * 3600, sub: this.deps.origin })));
      const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key: privatePem, dsaEncoding: "ieee-p1363" });
      let status: number | null = null;
      try {
        const r = await (this.deps.fetch ?? fetch)(s.endpoint, {
          method: "POST",
          headers: { TTL: "86400", Urgency: "high", Authorization: `vapid t=${head}.${claims}.${b64url(sig)}, k=${publicRaw}`, "Content-Length": "0" },
          signal: AbortSignal.timeout(10_000),
        });
        status = r.status;
      } catch (err) {
        s.lastError = `could not reach the push service: ${err instanceof Error ? err.message.slice(0, 120) : "error"}`;
      }
      const ok = status !== null && status >= 200 && status < 300;
      if (ok) {
        s.lastOkAt = new Date(this.now()).toISOString();
        delete s.lastError;
      } else if (status === 404 || status === 410) gone.push(s.id);
      else if (status !== null) s.lastError = `the push service answered HTTP ${status}`;
      out.push({ id: s.id, ok, status });
    }
    if (gone.length) this.subs = this.subs.filter((s) => !gone.includes(s.id));
    await this.save().catch(() => undefined);
    return out;
  }
}
