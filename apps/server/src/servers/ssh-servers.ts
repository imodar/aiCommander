import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type AddSshServerRequest, type HostKeyScan, nowTimestamp, SshServer, type SshServerCheck, type SshServersView } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import { claudeCliEnv, shellQuote, sshArgs, sshEnv } from "@aicommander/relay";
import { z } from "zod";
import { HttpError } from "../http/errors";
import type { Exec } from "../workspace/service";

/*
 * Project servers reached over SSH (settings/ssh-servers.json): a name and an
 * ssh address each, nothing more. Commander uses this machine's own ssh client:
 * its key (~/.ssh/id_ed25519) and its known_hosts, batch mode, strict host keys.
 * No key and no password is stored here.
 *
 * Adding a server the machine has never seen: Commander scans its host key and
 * shows the fingerprint; only the key whose fingerprint the owner confirmed is
 * added to known_hosts. The owner adds this machine's public key (shown on the
 * page) to authorized_keys on the server.
 *
 * What Commander runs there from this file is read-only: echo, git --version,
 * claude --version, docker ps. Container lists carry only name, image, state,
 * status and the Compose labels, never environment variables or commands.
 */

const FILE = ["settings", "ssh-servers.json"];
const StoredFile = z.strictObject({ schemaVersion: z.literal(1), servers: z.array(SshServer).max(64) });

/** Reserved: the project's own work location when its server is not in the list. */
export const WORKSPACE_SOURCE_ID = "workspace";

export interface SshTarget {
  destination: string;
  port?: number | undefined;
}

export interface DockerRow {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  composeProject: string | null;
  composeService: string | null;
  composeDir: string | null;
  aicommanderProject: string | null;
}

/** One line a person can read. */
export const plain = (s: string, max = 300) => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const why = (r: { stderr: string; error?: string }, fallback: string) => plain(r.error ?? r.stderr.trim().split("\n").slice(-3).join(" ")) || fallback;

/** SHA256 fingerprint of one known_hosts / ssh-keyscan key, as ssh-keygen -l prints it. */
export function fingerprintOf(base64Key: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("base64").replace(/=+$/, "")}`;
}

const HOST = /^[A-Za-z0-9._:-]{1,253}$/;
const KEYLINE = /^(\S+) ((?:ssh|ecdsa|sk)-[A-Za-z0-9@.-]+) ([A-Za-z0-9+/=]{20,})$/;

// Tab-separated, one container per line; only these fields ever leave the server.
const DOCKER_FORMAT = [
  "{{.ID}}",
  "{{.Names}}",
  "{{.Image}}",
  "{{.State}}",
  "{{.Status}}",
  '{{json (.Label "com.docker.compose.project")}}',
  '{{json (.Label "com.docker.compose.service")}}',
  '{{json (.Label "com.docker.compose.project.working_dir")}}',
  '{{json (.Label "aicommander.project")}}',
].join("\t");

export function parseDockerPs(out: string): DockerRow[] {
  const rows: DockerRow[] = [];
  for (const line of out.split("\n")) {
    if (!line.startsWith("AIC_C\t")) continue;
    const f = line.slice(6).split("\t");
    if (f.length < 9 || !/^[a-f0-9]{12,64}$/.test(f[0]!)) continue;
    // Label values come JSON-quoted, so a newline in one cannot start a forged row.
    const opt = (v: string | undefined, max = 200) => {
      let t: unknown = null;
      try {
        t = v ? JSON.parse(v) : null;
      } catch {
        t = null;
      }
      return typeof t === "string" && t ? plain(t, max) || null : null;
    };
    rows.push({
      id: f[0]!,
      name: plain(f[1]!.split(",")[0]!, 256),
      image: plain(f[2]!, 512),
      state: plain(f[3]!, 32).toLowerCase(),
      status: plain(f[4]!, 200),
      composeProject: opt(f[5]),
      composeService: opt(f[6]),
      composeDir: opt(f[7], 1024),
      aicommanderProject: opt(f[8]),
    });
    if (rows.length >= 500) break;
  }
  return rows;
}

export class SshServers {
  private servers: SshServer[] = [];
  private readonly sshDir: string;

  private constructor(
    private readonly store: CommanderStore,
    private readonly exec: Exec,
    opts: { sshDir?: string | undefined },
  ) {
    this.sshDir = opts.sshDir ?? path.join(process.env.HOME || os.homedir(), ".ssh");
  }

  static async load(store: CommanderStore, exec: Exec, opts: { sshDir?: string | undefined } = {}): Promise<SshServers> {
    const s = new SshServers(store, exec, opts);
    s.servers = (await store.files.readJson(FILE, StoredFile))?.servers ?? [];
    return s;
  }

  list(): SshServer[] {
    return [...this.servers];
  }

  get(id: string): SshServer | null {
    return this.servers.find((s) => s.id === id) ?? null;
  }

  /** The registered server with this address, if any. */
  find(t: SshTarget): SshServer | null {
    return this.servers.find((s) => s.destination === t.destination && (s.port ?? 22) === (t.port ?? 22)) ?? null;
  }

  private env() {
    return sshEnv(claudeCliEnv());
  }

  /** Runs one command line on a server. */
  run(t: SshTarget, remote: string, timeoutMs = 30_000, maxStdout = 4000) {
    return this.exec("ssh", sshArgs(t, remote, this.sshDir), { env: this.env(), timeoutMs, maxStdout });
  }

  private async publicKey(): Promise<string | null> {
    for (const n of ["id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub"]) {
      const k = await readFile(path.join(this.sshDir, n), "utf8").catch(() => null);
      if (k && /^(ssh|ecdsa|sk)-\S+ [A-Za-z0-9+/=]+/.test(k.trim())) return k.trim().slice(0, 2000);
    }
    return null;
  }

  async view(): Promise<SshServersView> {
    const publicKey = await this.publicKey();
    return { servers: this.list(), publicKey, publicKeyPath: path.join(this.sshDir, "id_ed25519.pub") };
  }

  /** Makes this machine's ssh key when it has none. Never replaces one. */
  async createKey(): Promise<SshServersView> {
    if (await this.publicKey()) return this.view();
    await mkdir(this.sshDir, { recursive: true, mode: 0o700 });
    const host = plain(os.hostname(), 60).replace(/[^A-Za-z0-9.-]/g, "") || "commander";
    const r = await this.exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `aicommander@${host}`, "-f", path.join(this.sshDir, "id_ed25519")], { env: this.env(), timeoutMs: 20_000 });
    if (r.code !== 0) throw new HttpError(500, "internal", `ssh-keygen failed: ${why(r, "unknown error")}`);
    return this.view();
  }

  /** Where ssh would really connect for this address (an ssh config alias may rename the host or port). */
  private async resolve(t: SshTarget): Promise<{ host: string; port: number }> {
    const r = await this.exec("ssh", ["-G", "-o", `UserKnownHostsFile=${path.join(this.sshDir, "known_hosts")}`, ...(t.port ? ["-p", String(t.port)] : []), "--", t.destination], { env: this.env(), timeoutMs: 10_000 });
    const host = /^hostname (\S+)$/m.exec(r.stdout)?.[1] ?? t.destination.replace(/^[^@]*@/, "");
    const port = Number(/^port (\d+)$/m.exec(r.stdout)?.[1] ?? t.port ?? 22);
    if (!HOST.test(host) || host.startsWith("-")) throw new HttpError(400, "invalid_input", "the server address is not valid");
    return { host, port: port >= 1 && port <= 65535 ? port : 22 };
  }

  private async keyscan(host: string, port: number): Promise<{ line: string; type: string; fingerprint: string }[]> {
    const r = await this.exec("ssh-keyscan", ["-T", "10", "-p", String(port), "--", host], { env: this.env(), timeoutMs: 20_000 });
    const out: { line: string; type: string; fingerprint: string }[] = [];
    for (const raw of r.stdout.split("\n")) {
      const m = KEYLINE.exec(raw.trim());
      if (!m) continue;
      out.push({ line: `${m[1]} ${m[2]} ${m[3]}`, type: m[2]!, fingerprint: fingerprintOf(m[3]!) });
    }
    if (!out.length) throw new HttpError(400, "invalid_input", `could not read the server's host key: ${why(r, "no answer on that address and port")}`);
    return out;
  }

  private async known(host: string, port: number): Promise<boolean> {
    const name = port === 22 ? host : `[${host}]:${port}`;
    const r = await this.exec("ssh-keygen", ["-F", name, "-f", path.join(this.sshDir, "known_hosts")], { env: this.env(), timeoutMs: 10_000 });
    return r.code === 0 && r.stdout.trim().length > 0;
  }

  async scan(t: SshTarget): Promise<HostKeyScan> {
    const { host, port } = await this.resolve(t);
    const keys = await this.keyscan(host, port);
    return { host, port, known: await this.known(host, port), keys: keys.map(({ type, fingerprint }) => ({ type, fingerprint })) };
  }

  /** Adds the key with exactly this fingerprint to known_hosts. Re-scans: a key that changed since the owner looked is refused. */
  private async trust(t: SshTarget, fingerprint: string): Promise<void> {
    const { host, port } = await this.resolve(t);
    if (await this.known(host, port)) return;
    const key = (await this.keyscan(host, port)).find((k) => k.fingerprint === fingerprint);
    if (!key) throw new HttpError(409, "conflict", "the server's host key no longer has the fingerprint you checked: scan again and compare");
    await mkdir(this.sshDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.sshDir, "known_hosts");
    const before = await readFile(file, "utf8").catch(() => "");
    await appendFile(file, `${before && !before.endsWith("\n") ? "\n" : ""}${key.line}\n`, { mode: 0o600 });
    await chmod(file, 0o600).catch(() => undefined);
  }

  private async save(next: SshServer[]): Promise<void> {
    await this.store.files.mutex.run("settings:ssh-servers", () => this.store.files.writeJson(FILE, StoredFile, { schemaVersion: 1, servers: next }));
    this.servers = next;
  }

  async add(req: z.output<typeof AddSshServerRequest>): Promise<SshServer> {
    if (req.id === WORKSPACE_SOURCE_ID) throw new HttpError(400, "invalid_input", `"${WORKSPACE_SOURCE_ID}" is reserved: choose another id`);
    if (this.get(req.id)) throw new HttpError(409, "conflict", "a server with this id already exists");
    if (this.find(req)) throw new HttpError(409, "conflict", "this server is already in the list");
    if (this.servers.length >= 64) throw new HttpError(409, "conflict", "at most 64 servers");
    if (req.trustHostKey) await this.trust(req, req.trustHostKey);
    const s: SshServer = { id: req.id, displayName: req.displayName, destination: req.destination, ...(req.port ? { port: req.port } : {}), ...(req.claudePath ? { claudePath: req.claudePath } : {}), createdAt: nowTimestamp() };
    await this.save([...this.servers, s]);
    return s;
  }

  async remove(id: string): Promise<void> {
    if (!this.get(id)) throw new HttpError(404, "not_found", "no such server");
    await this.save(this.servers.filter((s) => s.id !== id));
  }

  /** Connection, git, Claude Code and Docker, in one connection. Changes nothing. */
  async check(s: SshServer): Promise<SshServerCheck> {
    const claude = shellQuote(s.claudePath ?? "claude");
    const remote = [
      "echo AIC_CONNECTED",
      `if v=$(git --version 2>/dev/null); then echo "AIC_GIT $v"; else echo AIC_NOGIT; fi`,
      `if v=$(${claude} --version 2>/dev/null); then echo "AIC_CLAUDE $v"; else echo AIC_NOCLAUDE; fi`,
      `if ! command -v docker >/dev/null 2>&1; then echo AIC_NODOCKER; elif docker ps -q >/dev/null 2>&1; then echo "AIC_DOCKER $(docker ps -aq 2>/dev/null | wc -l)"; else echo AIC_DOCKER_DENIED; fi`,
    ].join("; ");
    const r = await this.run(s, remote);
    const out = r.stdout;
    const steps: SshServerCheck["steps"] = [];
    const connected = out.includes("AIC_CONNECTED");
    steps.push({
      name: "Connection",
      ok: connected,
      detail: connected
        ? `Connected to ${s.destination} with this machine's ssh key.`
        : `${why(r, "ssh could not connect")}. Add this machine's public key (shown above) to ~/.ssh/authorized_keys of that login on the server, and make sure its host key was trusted.`,
    });
    if (!connected) return { ok: false, steps };
    const git = /^AIC_GIT (.*)$/m.exec(out);
    steps.push({ name: "git", ok: Boolean(git), detail: git ? plain(git[1]!) : "git is not installed there: install it to clone and update the project's code." });
    const cl = /^AIC_CLAUDE (.*)$/m.exec(out);
    steps.push({ name: "Claude Code", ok: Boolean(cl), detail: cl ? plain(cl[1]!) : "claude was not found there. It is needed only for agents to work on that server: install it and sign in, or give its full path." });
    const d = /^AIC_DOCKER\s+(\d+)$/m.exec(out);
    steps.push({
      name: "Docker",
      ok: Boolean(d) || out.includes("AIC_NODOCKER"),
      detail: d
        ? `Docker can be read: ${d[1]} container(s).`
        : out.includes("AIC_NODOCKER")
          ? "Docker is not installed there (that is fine if this server runs no containers)."
          : "Docker is installed but this login cannot read it. Add the login to the docker group, or use a host bridge for read-only monitoring.",
    });
    return { ok: steps.every((x) => x.ok), steps };
  }

  /** `docker ps -a` on a server, read-only. */
  async containers(t: SshTarget): Promise<{ ok: true; rows: DockerRow[] } | { ok: false; reason: string }> {
    const remote = `if ! command -v docker >/dev/null 2>&1; then echo AIC_NODOCKER; exit 0; fi; docker ps -a --no-trunc --format ${shellQuote(`AIC_C\t${DOCKER_FORMAT}`)} 2>/dev/null || echo AIC_DENIED; echo AIC_END`;
    const r = await this.run(t, remote, 30_000, 512 * 1024);
    const lines = r.stdout.split("\n");
    if (lines.includes("AIC_NODOCKER")) return { ok: false, reason: "Docker is not installed on this server." };
    if (lines.includes("AIC_DENIED")) return { ok: false, reason: "This login cannot read Docker there (add it to the docker group)." };
    if (!lines.includes("AIC_END")) return { ok: false, reason: why(r, "could not connect") };
    return { ok: true, rows: parseDockerPs(r.stdout) };
  }
}
