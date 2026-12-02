import { randomBytes } from "node:crypto";
import { nowTimestamp } from "@aicommander/contracts";
import type { FileStore } from "@aicommander/filestore";
import { z } from "zod";

/*
 * Logical agent identity and its versioned runtime binding.
 *
 * An agent (orch, tl, a session Commander started) keeps one `agentId` for its whole life. What runs it
 * changes: the account, the native conversation, the process. Each change of the running instance is a
 * new *generation*; deliveries and leadership actions are bound to the generation that was current
 * when they started, so an old runtime that is still alive cannot pass for the new one through
 * Commander. (A generation only fences what goes through Commander: it does not take GitHub or file
 * access away from a process that was not stopped. A switch therefore confirms the old process ended.)
 *
 * Kept apart on purpose:
 *  - project and logical agent (projectId, agentId, name)
 *  - where it executes (source = tmux server: Commander's own, a local one, or a container; OS user; folder)
 *  - the native conversation (Claude Code session id)
 *  - the account profile reference (config folder or Commander account id; never a credential)
 *  - the runtime generation and its state
 *  - the approved launch profile (an id resolved from trusted configuration only)
 *  - connection readiness and observed capabilities
 *
 * Existing identifiers are kept: a native session stays addressable by (source, tmux session) and a
 * Commander-started one by its ds_ id; this file only maps them to a stable agent id.
 */

const FILE = ["settings", "agent-identities.json"];
export const AGENT_ID = /^ag_[0-9a-f]{16}$/;

export const RuntimeBinding = z.strictObject({
  generation: z.int().min(0),
  /** active: this generation runs and may receive. switching: held for a switch. stopped: not running. unknown: not observed yet. */
  state: z.enum(["active", "switching", "stopped", "unknown"]),
  nativeSessionId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).nullable(),
  /** ".claude", ".claude-x" (a config folder of the container user) or a Commander account id; null = default sign-in. */
  account: z.string().max(80).nullable(),
  launchProfile: z.string().max(60).nullable(),
  since: z.string(),
  /** When the binding was last verified against the running process, and how. */
  verifiedAt: z.string().nullable(),
  evidence: z.string().max(300),
});
export type RuntimeBinding = z.infer<typeof RuntimeBinding>;

export const AgentIdentity = z.strictObject({
  agentId: z.string().regex(AGENT_ID),
  projectId: z.string().max(80),
  /** The name others use (channel name, unique per project). */
  name: z.string().max(64),
  origin: z.enum(["native", "direct"]),
  /** Legacy address: Direct source id and tmux session name. */
  source: z.string().max(40),
  session: z.string().max(64),
  directSessionId: z.string().max(40).optional(),
  host: z.strictObject({
    kind: z.enum(["commander", "local", "docker", "unknown"]),
    container: z.string().max(128).optional(),
    osUser: z.string().max(40).optional(),
    workdir: z.string().max(4096).optional(),
  }),
  binding: RuntimeBinding,
  channelMemberId: z.string().max(40).optional(),
  createdAt: z.string(),
});
export type AgentIdentity = z.infer<typeof AgentIdentity>;
const IdentityFile = z.strictObject({ schemaVersion: z.literal(1), agents: z.array(AgentIdentity).max(1000) });

export interface ObservedAgent {
  projectId: string;
  name: string;
  origin: "native" | "direct";
  source: string;
  session: string;
  directSessionId?: string | undefined;
  host: AgentIdentity["host"];
  nativeSessionId?: string | null | undefined;
  account?: string | null | undefined;
  channelMemberId?: string | undefined;
}

export class AgentRegistry {
  private agents: AgentIdentity[] = [];
  private constructor(private readonly files: FileStore) {}

  static async load(files: FileStore): Promise<AgentRegistry> {
    const r = new AgentRegistry(files);
    r.agents = (await files.readJson(FILE, IdentityFile).catch(() => null))?.agents ?? [];
    return r;
  }

  list(projectId?: string): AgentIdentity[] {
    return this.agents.filter((a) => !projectId || a.projectId === projectId);
  }

  get(agentId: string): AgentIdentity | null {
    return this.agents.find((a) => a.agentId === agentId) ?? null;
  }

  byName(projectId: string, name: string): AgentIdentity | null {
    return this.agents.find((a) => a.projectId === projectId && a.name === name) ?? null;
  }

  byTarget(projectId: string, source: string, session: string): AgentIdentity | null {
    return this.agents.find((a) => a.projectId === projectId && a.source === source && a.session === session) ?? null;
  }

  byMember(memberId: string): AgentIdentity | null {
    return this.agents.find((a) => a.channelMemberId === memberId) ?? null;
  }

  private async mutate(change: (cur: AgentIdentity[]) => AgentIdentity[] | null): Promise<void> {
    await this.files.mutex.run("settings:agent-identities", async () => {
      const next = change(this.agents.map((a) => ({ ...a, host: { ...a.host }, binding: { ...a.binding } })));
      if (!next) return;
      const v = IdentityFile.parse({ schemaVersion: 1, agents: next });
      await this.files.writeJson(FILE, IdentityFile, v);
      this.agents = v.agents;
    });
  }

  /**
   * Records an agent seen through the existing records (channel members, remembered native sessions,
   * Commander-started sessions). Creates its identity once; afterwards updates only what was observed.
   * A changed native conversation id is a new runtime generation.
   */
  async observe(o: ObservedAgent): Promise<AgentIdentity> {
    let out: AgentIdentity | null = null;
    await this.mutate((cur) => {
      let a = cur.find((x) => x.projectId === o.projectId && x.source === o.source && x.session === o.session);
      let changed = false;
      if (!a) {
        // A name can move to another session (reconnected elsewhere): the old identity keeps its id but loses the name.
        for (const x of cur) if (x.projectId === o.projectId && x.name === o.name) { x.name = `${x.name}~${x.agentId.slice(3, 9)}`; changed = true; }
        a = {
          agentId: `ag_${randomBytes(8).toString("hex")}`,
          projectId: o.projectId,
          name: o.name,
          origin: o.origin,
          source: o.source,
          session: o.session,
          ...(o.directSessionId ? { directSessionId: o.directSessionId } : {}),
          host: o.host,
          binding: { generation: 1, state: "unknown", nativeSessionId: o.nativeSessionId ?? null, account: o.account ?? null, launchProfile: null, since: nowTimestamp(), verifiedAt: null, evidence: "first seen" },
          ...(o.channelMemberId ? { channelMemberId: o.channelMemberId } : {}),
          createdAt: nowTimestamp(),
        };
        cur.push(a);
        changed = true;
      } else {
        if (a.name !== o.name && !cur.some((x) => x !== a && x.projectId === o.projectId && x.name === o.name)) { a.name = o.name; changed = true; }
        if (o.channelMemberId && a.channelMemberId !== o.channelMemberId) { a.channelMemberId = o.channelMemberId; changed = true; }
        if (JSON.stringify(a.host) !== JSON.stringify({ ...a.host, ...o.host })) { a.host = { ...a.host, ...o.host }; changed = true; }
        if (o.nativeSessionId && o.nativeSessionId !== a.binding.nativeSessionId && a.binding.state !== "switching") {
          a.binding = { ...a.binding, generation: a.binding.generation + 1, nativeSessionId: o.nativeSessionId, since: nowTimestamp(), verifiedAt: null, evidence: "a different native conversation was observed" };
          changed = true;
        }
        if (o.account !== undefined && o.account !== a.binding.account && a.binding.state !== "switching") { a.binding = { ...a.binding, account: o.account }; changed = true; }
      }
      out = a;
      return changed ? cur : null;
    });
    return out!;
  }

  /** Observed run state (from tmux), without a new generation. */
  async setState(agentId: string, state: RuntimeBinding["state"], evidence: string): Promise<void> {
    await this.mutate((cur) => {
      const a = cur.find((x) => x.agentId === agentId);
      if (!a || a.binding.state === state || a.binding.state === "switching") return null;
      a.binding = { ...a.binding, state, verifiedAt: nowTimestamp(), evidence: evidence.slice(0, 300) };
      return cur;
    });
  }

  /** Changes the binding as one step; `newGeneration` fences everything bound to the previous one. */
  async rebind(agentId: string, patch: Partial<Omit<RuntimeBinding, "generation" | "since">>, newGeneration: boolean): Promise<AgentIdentity> {
    let out: AgentIdentity | null = null;
    await this.mutate((cur) => {
      const a = cur.find((x) => x.agentId === agentId);
      if (!a) throw new Error("no such agent");
      a.binding = { ...a.binding, ...patch, ...(newGeneration ? { generation: a.binding.generation + 1, since: nowTimestamp() } : {}) };
      out = a;
      return cur;
    });
    return out!;
  }

  async unlinkMember(memberId: string): Promise<void> {
    await this.mutate((cur) => {
      const a = cur.find((x) => x.channelMemberId === memberId);
      if (!a) return null;
      delete a.channelMemberId;
      return cur;
    });
  }
}
