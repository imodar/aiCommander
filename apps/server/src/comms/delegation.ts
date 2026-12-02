import { randomBytes } from "node:crypto";
import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";
import type { Priority } from "./journal";

/*
 * Owner delegation for an external advisor (an MCP client such as ChatGPT): the owner authorizes one
 * connection to send specific operational instructions on the owner's behalf, in one project, to named
 * agents, of named kinds, up to a priority, until an expiry. Explicit (made by the owner on Commander's
 * screen), scoped, authenticated (the advisor's OAuth client id, never anything it writes), revocable,
 * and audited (creation, revocation, every use).
 *
 * A delegated message carries authority "owner-delegated": the receiver may act on it as the owner's
 * instruction within the grant. It never overrides the owner's own controls (HOLD / FREEZE / STOP, pause):
 * only the owner, signed in, does. Without a matching grant the advisor's message is advice, and a request
 * to send as the owner is refused, never silently turned into advice.
 */

const FILE = ["settings", "delegations.json"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RANK: Record<Priority, number> = { critical: 0, high: 1, normal: 2, low: 3 };

export const DelegationInput = z.strictObject({
  clientId: z.string().min(1).max(200),
  clientName: z.string().max(120).default(""),
  /** Agent names in the project, or ["*"] for every agent. */
  agents: z.array(z.string().regex(/^(\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/)).min(1).max(30),
  kinds: z.array(z.enum(["message", "request"])).min(1).max(2),
  /** The highest priority a delegated message may have (critical stays the owner's own). */
  maxPriority: z.enum(["high", "normal", "low"]).default("normal"),
  /** 1 hour to 30 days. */
  hours: z.number().int().min(1).max(720),
  note: z.string().max(300).default(""),
});
export type DelegationInput = z.infer<typeof DelegationInput>;

const Grant = z.strictObject({
  id: z.string().regex(/^dlg_[0-9a-f]{16}$/),
  projectId: z.string().max(80),
  clientId: z.string().max(200),
  clientName: z.string().max(120),
  agents: z.array(z.string()).max(30),
  kinds: z.array(z.enum(["message", "request"])).max(2),
  maxPriority: z.enum(["high", "normal", "low"]),
  note: z.string().max(300),
  createdAt: z.string(),
  createdBy: z.string().max(120),
  expiresAt: z.string(),
  revokedAt: z.string().optional(),
  revokedBy: z.string().max(120).optional(),
  uses: z.int().min(0),
  lastUsedAt: z.string().optional(),
});
export type DelegationGrant = z.infer<typeof Grant>;
const File = z.strictObject({ schemaVersion: z.literal(1), grants: z.array(Grant).max(2000) });

export type DelegationCheck = { ok: true; grant: DelegationGrant } | { ok: false; reason: string };

export class DelegationStore {
  private grants: DelegationGrant[] = [];
  private constructor(
    private readonly files: FileStore,
    private readonly now: () => number,
  ) {}

  static async load(files: FileStore, now: () => number = Date.now): Promise<DelegationStore> {
    const s = new DelegationStore(files, now);
    s.grants = (await files.readJson(FILE, File).catch(() => null))?.grants ?? [];
    return s;
  }

  private active(g: DelegationGrant): boolean {
    return !g.revokedAt && Date.parse(g.expiresAt) > this.now();
  }

  private async save(): Promise<void> {
    // Keep active grants and the last 500 ended ones (the audit log keeps every event).
    const ended = this.grants.filter((g) => !this.active(g)).slice(-500);
    this.grants = [...this.grants.filter((g) => this.active(g)), ...ended];
    await this.files.mutex.run("settings:delegations", () => this.files.writeJson(FILE, File, { schemaVersion: 1, grants: this.grants }));
  }

  list(projectId: string): Array<DelegationGrant & { active: boolean }> {
    return this.grants.filter((g) => g.projectId === projectId).map((g) => ({ ...g, active: this.active(g) }));
  }

  /** The active grants of one connection (what it may do, for get_capabilities). */
  forClient(clientId: string): DelegationGrant[] {
    return this.grants.filter((g) => g.clientId === clientId && this.active(g));
  }

  async create(projectId: string, input: DelegationInput, by: string): Promise<DelegationGrant> {
    if (input.agents.some((a) => a !== "*" && !NAME.test(a))) throw new Error("invalid agent name");
    if (this.grants.filter((g) => this.active(g)).length >= 200) throw new Error("too many active delegations; revoke some first");
    const at = this.now();
    const g: DelegationGrant = {
      id: `dlg_${randomBytes(8).toString("hex")}`,
      projectId,
      clientId: input.clientId,
      clientName: input.clientName.slice(0, 120),
      agents: input.agents.includes("*") ? ["*"] : [...new Set(input.agents)],
      kinds: [...new Set(input.kinds)],
      maxPriority: input.maxPriority,
      note: input.note,
      createdAt: new Date(at).toISOString(),
      createdBy: by.slice(0, 120),
      expiresAt: new Date(at + input.hours * 3_600_000).toISOString(),
      uses: 0,
    };
    this.grants.push(g);
    await this.save();
    return g;
  }

  async revoke(projectId: string, id: string, by: string): Promise<DelegationGrant | null> {
    const g = this.grants.find((x) => x.id === id && x.projectId === projectId);
    if (!g) return null;
    if (!g.revokedAt) {
      g.revokedAt = new Date(this.now()).toISOString();
      g.revokedBy = by.slice(0, 120);
      await this.save();
    }
    return g;
  }

  /** Whether this connection may send this message as the owner's; the reason when not. */
  check(clientId: string, projectId: string, agent: string, kind: "message" | "request", priority: Priority): DelegationCheck {
    const mine = this.grants.filter((g) => g.clientId === clientId && g.projectId === projectId && this.active(g));
    if (!mine.length) return { ok: false, reason: "the owner has not delegated anything to this connection in this project (or the delegation expired or was revoked)" };
    const fit = mine.find((g) => (g.agents.includes("*") || g.agents.includes(agent)) && g.kinds.includes(kind) && RANK[priority] >= RANK[g.maxPriority]);
    if (fit) return { ok: true, grant: fit };
    const forAgent = mine.filter((g) => g.agents.includes("*") || g.agents.includes(agent));
    if (!forAgent.length) return { ok: false, reason: `the owner's delegation does not cover ${agent}` };
    if (!forAgent.some((g) => g.kinds.includes(kind))) return { ok: false, reason: `the owner's delegation does not cover ${kind === "request" ? "requests for action" : "plain messages"} to ${agent}` };
    return { ok: false, reason: `the owner's delegation allows at most ${forAgent.map((g) => g.maxPriority).sort((a, b) => RANK[a] - RANK[b])[0]} priority` };
  }

  async recordUse(id: string): Promise<void> {
    const g = this.grants.find((x) => x.id === id);
    if (!g) return;
    g.uses++;
    g.lastUsedAt = new Date(this.now()).toISOString();
    await this.save();
  }
}
