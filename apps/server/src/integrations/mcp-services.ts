import { isClosed } from "../comms/journal";
import type { ProjectId } from "@aicommander/contracts";
import { type CommanderServices, type Evidence, type McpCaller, ServiceRefusal } from "@aicommander/mcp";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import type { Sender } from "../comms/journal";

/*
 * The external MCP endpoint's view of Commander, built on the same services the owner and the agents
 * use: the message dispatcher, agent identities, project controls, approvals and (when present) the
 * observer's incidents. Nothing here runs a command, opens a terminal or touches Docker.
 *
 * Authority: an external client is an advisor. Its messages are advice (the dispatcher derives that
 * from the authenticated client id, never from the text). It can write only to the projects the owner
 * opened to external writes (AICOMMANDER_MCP_WRITE_PROJECTS: project ids, or "*"), and it can only
 * *request* an account switch: the owner approves it in Commander.
 */

export interface McpServiceOptions {
  /** Project ids open to external writes; "*" = all. Empty = none (reads still work). */
  writeProjects: string[];
  writeToolsEnabled: boolean;
}

const now = () => new Date().toISOString();

export function mcpServices(ctx: AppContext, opts: McpServiceOptions): CommanderServices {
  const comms = () => {
    if (!ctx.comms) throw new ServiceRefusal("unavailable", "messaging is not available on this server");
    return ctx.comms;
  };
  const project = async (projectId: string) => {
    const p = await ctx.store.getProject(projectId as ProjectId).catch(() => null);
    if (!p) throw new ServiceRefusal("not_found", "no such project");
    return p;
  };
  const sender = (c: McpCaller): Sender => ({ kind: "advisor", id: `mcp:${c.clientId}`.slice(0, 160), name: (c.clientName ?? "external advisor").slice(0, 120) });
  const mayWrite = (projectId: string) => opts.writeProjects.includes("*") || opts.writeProjects.includes(projectId);

  const agentRows = async (projectId: string) => {
    // Read only: the identities as of the server loop's last pass (writes refresh them).
    const c = comms();
    return c.agents.list(projectId).map((a) => {
      const v = c.dispatcher.lastVerdict.get(a.agentId);
      const life = c.lifecycle.get(a.agentId);
      return {
        agent: a.name,
        agentId: a.agentId,
        origin: a.origin,
        executesIn: { source: a.source, session: a.session, ...a.host },
        runtime: { generation: a.binding.generation, state: a.binding.state, account: a.binding.account, nativeSessionId: a.binding.nativeSessionId, launchProfile: a.binding.launchProfile, verifiedAt: a.binding.verifiedAt, evidence: a.binding.evidence },
        terminal: v ? { state: v.cls, reason: v.reason, observedAt: v.at, confidence: "inferred" } : { state: "unknown", reason: "not observed since Commander started", observedAt: null, confidence: "unknown" },
        // What the session itself reported through lifecycle hooks (only where Commander installed them).
        reported: life ? { ...life, confidence: "reported" } : null,
        unreadMessages: c.dispatcher.pendingCount(a.agentId),
        // Can it read its inbox? verified only by a channel call from its current runtime (see communication.reason).
        communication: c.health?.(a) ?? null,
        openRequests: c.dispatcher.list({ agentId: a.agentId, open: true }).filter((m) => m.kind === "request").map((m) => ({ id: m.id, action: m.action, status: m.status, actionState: m.actionState ?? null })),
      };
    });
  };

  return {
    async capabilities(c) {
      const projects = await ctx.store.listProjects();
      return {
        data: {
          client: { id: c.clientId, name: c.clientName ?? null, role: "advisor" },
          read: true,
          write: opts.writeToolsEnabled && c.scopes.includes("commander:write"),
          writeProjects: projects.filter((p) => mayWrite(p.id)).map((p) => ({ id: p.id, name: p.name })),
          delivery:
            "Messages are stored first, then the agent's session is told to read its Commander inbox only when its terminal shows Claude Code's empty input box; a busy session is told at the end of its turn. Received = the agent read it; replied = it answered. A reply is not proof that requested work was done: see actionState.",
          authority:
            "Your messages reach agents as advice from an external advisor. With asOwnerDelegate, and only within a delegation the owner made for this connection in Commander (see delegations), a message is the owner's instruction (owner-delegated); it never lifts the owner's own HOLD / FREEZE / STOP. Account switches, restarts and other owner-reserved actions need the owner's approval in Commander.",
          delegations: (comms().delegations?.forClient(c.clientId) ?? []).map((g) => ({ id: g.id, projectId: g.projectId, agents: g.agents, kinds: g.kinds, maxPriority: g.maxPriority, expiresAt: g.expiresAt, note: g.note })),
          notAvailable: [
            ...(opts.writeToolsEnabled ? [] : ["Write tools are off on this server (the owner turns them on)."]),
            ...(ctx.incidents ? [] : ["Bottleneck detection is not running on this server yet."]),
            "No shell, terminal or Docker control is exposed through MCP.",
          ],
        },
        sources: [{ source: "commander:config", observedAt: now(), confidence: "verified" }],
        unknowns: [],
      };
    },

    async projectStatus(c, projectId) {
      const p = await project(projectId);
      const cm = comms();
      const agents = await agentRows(projectId);
      const approvals = (await ctx.approvals.list(p.id)).filter((a) => a.state === "pending");
      const open = cm.dispatcher.list({ projectId, open: true });
      return {
        data: {
          project: { id: p.id, name: p.name, status: p.status },
          control: cm.controls.get(projectId) ?? { state: "none" },
          paused: ctx.writePause.paused,
          agents: agents.map((a) => ({ agent: a.agent, runtime: a.runtime.state, terminal: a.terminal.state, unreadMessages: a.unreadMessages })),
          openMessages: open.length,
          pendingApprovals: approvals.length,
          writableByThisClient: mayWrite(projectId) && opts.writeToolsEnabled && c.scopes.includes("commander:write"),
        },
        sources: [
          { source: "commander:filestore", observedAt: now(), confidence: "verified" },
          { source: "commander:terminal-observation", observedAt: agents.map((a) => a.terminal.observedAt).filter((x): x is string => !!x).sort()[0] ?? null, confidence: "inferred", note: "terminal state is read from the screen" },
        ],
        unknowns: agents.filter((a) => a.terminal.state === "unknown").map((a) => `${a.agent}: terminal state not observed yet`),
      };
    },

    async listAgents(_c, projectId) {
      await project(projectId);
      const rows = await agentRows(projectId);
      return {
        data: { agents: rows, note: "Only sessions connected to the Agent Channel are listed; definitions in .claude/agents are not running agents." },
        sources: [{ source: "commander:agent-identities", observedAt: now(), confidence: "verified" }, { source: "commander:terminal-observation", observedAt: null, confidence: "inferred" }],
        unknowns: rows.filter((r) => r.terminal.state === "unknown").map((r) => `${r.agent}: terminal not observed yet`),
      };
    },

    async agentStatus(_c, projectId, agent) {
      await project(projectId);
      const row = (await agentRows(projectId)).find((r) => r.agent === agent);
      if (!row) throw new ServiceRefusal("not_found", `no agent called "${agent}" in this project`);
      const msgs = comms().dispatcher.list({ agentId: row.agentId, limit: 20 }).map((m) => ({ id: m.id, from: m.from.name, authority: m.authority, kind: m.kind, status: m.status, waitReason: m.waitReason ?? null, actionState: m.actionState ?? null, submittedAt: m.submittedAt }));
      return {
        data: { ...row, recentMessages: msgs },
        sources: [{ source: "commander:agent-identities", observedAt: now(), confidence: "verified" }, { source: "commander:terminal-observation", observedAt: row.terminal.observedAt, confidence: row.terminal.observedAt ? "inferred" : "unknown" }],
        unknowns: [
          ...(row.terminal.observedAt ? [] : ["terminal state not observed yet"]),
          "model and current task are not reported by the session itself yet",
        ],
      };
    },

    async bottlenecks(_c, projectId) {
      await project(projectId);
      if (!ctx.incidents) return { data: { incidents: [] }, sources: [], unknowns: ["bottleneck detection is not running on this server"] };
      return { data: await ctx.incidents(projectId), sources: [{ source: "commander:observer", observedAt: now(), confidence: "inferred", note: "deterministic rules over observed state" }], unknowns: [] };
    },

    async pendingApprovals(_c, projectId) {
      const p = await project(projectId);
      const list = (await ctx.approvals.list(p.id)).filter((a) => a.state === "pending" || a.state === "approved");
      return {
        data: { approvals: list.map((a) => ({ id: a.id, action: a.action, target: a.target, risk: a.risk, reason: a.reason, state: a.state, requestedBy: a.requestedBy.displayName ?? a.requestedBy.id, requestedAt: a.requestedAt, expiresAt: a.expiresAt })) },
        sources: [{ source: "commander:approvals", observedAt: now(), confidence: "verified" }],
        unknowns: [],
      };
    },

    async messageStatus(c, messageId) {
      const d = comms().dispatcher;
      const m = d.get(messageId);
      // Only the sender (or a message answering one of its messages) is visible to a client.
      const mine = (x: { from: Sender }) => x.from.id === sender(c).id;
      if (!m || !(mine(m) || (m.replyTo && d.get(m.replyTo) && mine(d.get(m.replyTo)!)))) throw new ServiceRefusal("not_found", "no message with that id was sent by this connection");
      const replies = m.replies.map((r) => d.get(r)).filter((x) => x !== null).map((r) => ({ id: r.id, from: r.from.name, at: r.submittedAt, text: r.text }));
      const v = d.view(m);
      return {
        data: { ...v, text: m.text, replies, timeline: d.timeline(m.id) ?? [] },
        sources: [{ source: "commander:message-journal", observedAt: now(), confidence: "verified" }],
        unknowns: v.status === "uncertain" ? ["the outcome of the last wake is not known; Commander reconciles it against the receiver's screen before typing anything again"] : [],
      } satisfies Evidence<unknown>;
    },

    async myMessages(c, input) {
      const d = comms().dispatcher;
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 30);
      let mine = d.list({ senderId: sender(c).id, ...(input.projectId ? { projectId: input.projectId } : {}) }).reverse();
      if (input.onlyAnswered) mine = mine.filter((m) => m.replies.length > 0);
      const shown = mine.slice(0, limit);
      const messages = shown.map((v) => {
        const m = d.get(v.id)!;
        const replies = m.replies.map((r) => d.get(r)).filter((x) => x !== null).map((r) => ({ id: r.id, from: r.from.name, at: r.submittedAt, text: r.text }));
        return { ...v, text: m.text, replies };
      });
      return {
        data: { messages, total: mine.length, answered: mine.filter((m) => m.replies.length > 0).length, waiting: mine.filter((m) => m.status !== "replied" && !isClosed(m)).length },
        sources: [{ source: "commander:message-journal", observedAt: now(), confidence: "verified" }],
        unknowns: ["only messages sent by this connection are listed; a connection added again in ChatGPT is a new one and does not see the earlier connection's messages"],
      } satisfies Evidence<unknown>;
    },

    async sendToAgent(c, input) {
      await project(input.projectId);
      if (!mayWrite(input.projectId)) throw new ServiceRefusal("forbidden", "the owner has not opened this project to messages from external clients");
      await comms().refreshAgents(input.projectId);
      // On the owner's behalf only under a matching delegation the owner made; refused (not downgraded) otherwise.
      let from = sender(c);
      let grantId: string | null = null;
      if (input.asOwnerDelegate) {
        const kind = input.action ? "request" : "message";
        const check = comms().delegations?.check(c.clientId, input.projectId, input.to, kind, input.priority ?? "normal") ?? { ok: false as const, reason: "delegation is not available on this server" };
        if (!check.ok) throw new ServiceRefusal("forbidden", `not sent: ${check.reason}. Send it without asOwnerDelegate to give it as advice, or ask the owner to delegate it in Commander.`);
        from = { ...from, delegation: { id: check.grant.id, by: check.grant.createdBy } };
        grantId = check.grant.id;
      }
      const r = await comms().dispatcher.submit({ projectId: input.projectId, from, to: input.to, text: input.text, action: input.action, kind: input.action ? "request" : "message", idempotencyKey: input.idempotencyKey, priority: input.priority, refs: input.refs });
      if (!r.duplicate && grantId) {
        await comms().delegations?.recordUse(grantId);
        await ctx.security
          .record({ type: "comms.delegated_message", outcome: "succeeded", actor: { kind: "external", id: `mcp:${c.clientId}`.slice(0, 128).replace(/[^A-Za-z0-9_.:-]/g, "_"), ...(c.clientName ? { displayName: c.clientName.slice(0, 120) } : {}) }, projectId: input.projectId as ProjectId, detail: `${r.message.id} to ${r.message.to.name} under ${grantId}` })
          .catch(() => undefined);
      }
      if (!r.duplicate) {
        await ctx.security
          .record({ type: "comms.message_sent", outcome: "succeeded", actor: { kind: "external", id: `mcp:${c.clientId}`.slice(0, 128).replace(/[^A-Za-z0-9_.:-]/g, "_"), ...(c.clientName ? { displayName: c.clientName.slice(0, 120) } : {}) }, projectId: input.projectId as ProjectId, detail: `${r.message.id} to ${r.message.to.name} (advice${input.action ? `, request: ${input.action.slice(0, 100)}` : ""})` })
          .catch(() => undefined);
      }
      return { messageId: r.message.id, status: r.message.status, duplicate: r.duplicate, authority: r.message.authority };
    },

    async communicationHealth(_c, projectId) {
      await project(projectId);
      const cm = comms();
      const messages = cm.dispatcher.list({ projectId });
      const agents = cm.agents.list(projectId).map((a) => {
        const h = cm.health?.(a) ?? null;
        const to = messages.filter((m) => m.to.agentId === a.agentId);
        return {
          agent: a.name,
          runtime: a.binding.state,
          communication: h,
          unread: to.filter((m) => !m.receivedAt && !isClosed(m)).length,
          readNotStarted: to.filter((m) => m.kind === "request" && m.receivedAt && !m.actionState && !isClosed(m)).length,
          actionsInFlight: to.filter((m) => m.kind === "request" && (m.actionState === "accepted" || m.actionState === "in_progress" || m.actionState === "blocked")).length,
          lastRead: to.map((m) => m.receivedAt).filter((x): x is string => !!x).sort().at(-1) ?? null,
        };
      });
      const incidents = ctx.incidents ? ((await ctx.incidents(projectId).catch(() => null)) as { open?: Array<{ rule: string; title: string; subject: string }> } | null) : null;
      const commRules = new Set(["message-queued", "urgent-unread", "action-stalled", "communication-broken", "inbox-tools-hidden"]);
      return {
        data: { agents, openCommunicationIncidents: (incidents?.open ?? []).filter((i) => commRules.has(i.rule)).map((i) => ({ rule: i.rule, title: i.title, subject: i.subject })) },
        sources: [{ source: "commander:comms journal + channel calls + process readings", observedAt: now(), confidence: "verified" }],
        unknowns: agents.filter((a) => a.communication?.state === "unverified").map((a) => `${a.agent}: not confirmed yet that its current runtime can read its inbox`),
      } satisfies Evidence<unknown>;
    },

    async messageHistory(c, input) {
      await project(input.projectId);
      const d = comms().dispatcher;
      const mine = sender(c).id;
      let list = d.list({ projectId: input.projectId }).reverse();
      if (input.agent) list = list.filter((m) => m.to.name === input.agent || m.from.name === input.agent);
      const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
      const messages = list.slice(0, limit).map((m) => {
        const own = m.from.id === mine;
        return {
          id: m.id,
          from: m.from.name,
          fromKind: m.from.kind,
          to: m.to.name,
          authority: m.authority,
          kind: m.kind,
          action: m.action,
          priority: m.priority,
          status: m.status,
          waitReason: m.waitReason,
          actionState: m.actionState,
          acks: m.acks,
          submittedAt: m.submittedAt,
          replyTo: m.replyTo,
          // Text only of this connection's own messages; others' are metadata here (the owner reads them in Commander).
          ...(own ? { text: d.get(m.id)?.text } : {}),
        };
      });
      return {
        data: { messages, total: list.length },
        sources: [{ source: "commander:message-journal", observedAt: now(), confidence: "verified" }],
        unknowns: ["the text of messages other senders wrote is not shown here"],
      } satisfies Evidence<unknown>;
    },

    async requestRecovery(c, input) {
      const p = await project(input.projectId);
      if (!mayWrite(input.projectId)) throw new ServiceRefusal("forbidden", "the owner has not opened this project to requests from external clients");
      await comms().refreshAgents(input.projectId);
      const agent = comms().agents.byName(input.projectId, input.agent);
      if (!agent) throw new ServiceRefusal("not_found", `no agent called "${input.agent}" in this project`);
      const client = `mcp:${c.clientId}`.slice(0, 128).replace(/[^A-Za-z0-9_.:-]/g, "_");
      const existing = (await ctx.approvals.list(p.id)).find((a) => a.action === "direct.recovery" && a.args.idempotencyKey === input.idempotencyKey && a.requestedBy.id === client);
      if (existing) return { requestId: existing.id, state: existing.state, next: "The owner decides it in Commander's Approval Center.", duplicate: true };
      const what = input.action === "restart_session" ? "restart the session from Commander with its own launch settings" : "turn Commander's hooks on for the session (applies at its next start)";
      const a = await ctx.approvals.create(
        p.id,
        { action: "direct.recovery", target: `${agent.source}/${agent.session}`.slice(0, 200), args: { agentId: agent.agentId, agent: agent.name, recovery: input.action, idempotencyKey: input.idempotencyKey }, risk: input.action === "restart_session" ? "high" : "medium", reason: `Advisor request to ${what}: ${input.reason}`.slice(0, 2000), expiresInMinutes: 24 * 60 },
        { kind: "external", id: client, ...(c.clientName ? { displayName: c.clientName.slice(0, 120) } : {}) },
      );
      return { requestId: a.id, state: a.state, next: "The owner decides it in Commander's Approval Center and runs it from the project screen; nothing was changed.", duplicate: false };
    },

    async cancelMessage(c, input) {
      try {
        const m = await comms().dispatcher.cancel(sender(c), input.messageId, input.reason);
        return { messageId: m.id, status: m.status };
      } catch (e) {
        const st = e instanceof HttpError ? e.status : null;
        if (st === 404) throw new ServiceRefusal("not_found", "no message with that id was sent by this connection");
        if (st === 409) throw new ServiceRefusal("conflict", e instanceof Error ? e.message : "it cannot be withdrawn");
        throw e;
      }
    },

    async requestAccountSwitch(c, input) {
      const p = await project(input.projectId);
      if (!mayWrite(input.projectId)) throw new ServiceRefusal("forbidden", "the owner has not opened this project to requests from external clients");
      await comms().refreshAgents(input.projectId);
      const agent = comms().agents.byName(input.projectId, input.agent);
      if (!agent) throw new ServiceRefusal("not_found", `no agent called "${input.agent}" in this project`);
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(input.toAccount)) throw new ServiceRefusal("invalid_input", "toAccount: an account folder (.claude-x) or Commander account id");
      const client = `mcp:${c.clientId}`.slice(0, 128).replace(/[^A-Za-z0-9_.:-]/g, "_");
      const existing = (await ctx.approvals.list(p.id)).find((a) => a.action === "direct.account_switch" && a.args.idempotencyKey === input.idempotencyKey && a.requestedBy.id === client);
      if (existing) return { operationId: existing.id, state: existing.state, next: "The owner decides it in Commander's Approval Center.", duplicate: true };
      const a = await ctx.approvals.create(
        p.id,
        { action: "direct.account_switch", target: `${agent.source}/${agent.session}`.slice(0, 200), args: { agentId: agent.agentId, agent: agent.name, toAccount: input.toAccount, idempotencyKey: input.idempotencyKey }, risk: "high", reason: `Advisor request: ${input.reason}`.slice(0, 2000), expiresInMinutes: 24 * 60 },
        { kind: "external", id: client, ...(c.clientName ? { displayName: c.clientName.slice(0, 120) } : {}) },
      );
      return { operationId: a.id, state: a.state, next: "The owner decides it in Commander's Approval Center; once approved, the switch runs as a recoverable operation.", duplicate: false };
    },
  };
}
