import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher, type MessageView } from "../src/comms/dispatcher";
import { AgentRegistry } from "../src/comms/identity";
import { CommsJournal } from "../src/comms/journal";
import { mcpServices } from "../src/integrations/mcp-services";

/*
 * An advisor (ChatGPT) that closed its conversation finds its messages and the answers again without a
 * message id, and only its own; the owner is told (once per reply) when an agent answers it.
 */
describe("advisor: its messages and their answers, without an id", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  it("lists only this connection's messages, newest first, with the replies' text; the reply is announced once", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "advisor-inbox-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
    try {
      const journal = await CommsJournal.open(store.files);
      const agents = await AgentRegistry.load(store.files);
      const orch = await agents.observe({ projectId: "prj_1", name: "orch", origin: "native", source: "lane1", session: "orch", host: { kind: "docker", container: "lane1" }, nativeSessionId: "11111111-1111-4111-8111-111111111111", account: ".claude" });
      await agents.setState(orch.agentId, "active", "test");
      const replied: Array<{ original: MessageView; reply: MessageView }> = [];
      const d = new Dispatcher({
        journal,
        agents,
        transport: { observe: async () => ({ command: "claude", lines: null }), paste: async () => {}, enter: async () => {} },
        policy: { paused: () => false, projectStatus: async () => "active", control: () => "none" },
        canReceive: () => true,
        onReplied: (original, reply) => replied.push({ original, reply }),
        sleep: async () => {},
      });
      const ctx = { comms: { dispatcher: d } } as never;
      const svc = mcpServices(ctx, { writeProjects: ["*"], writeToolsEnabled: true });
      const me = { clientId: "client-a", clientName: "ChatGPT", ownerId: "owner-1", scopes: ["commander:read", "commander:write"] };
      const other = { ...me, clientId: "client-b", clientName: "Other" };

      const first = await d.submit({ projectId: "prj_1", from: { kind: "advisor", id: "mcp:client-a", name: "ChatGPT" }, to: "orch", text: "ماحالة المشروع", idempotencyKey: "a-0000000001" });
      await d.submit({ projectId: "prj_1", from: { kind: "advisor", id: "mcp:client-a", name: "ChatGPT" }, to: "orch", text: "and PR 666?", idempotencyKey: "a-0000000002" });
      await d.submit({ projectId: "prj_1", from: { kind: "advisor", id: "mcp:client-b", name: "Other" }, to: "orch", text: "not yours", idempotencyKey: "b-0000000001" });

      const ident = agents.get(orch.agentId)!;
      await d.receive(ident);
      await d.reply(ident, first.message.id, "Idle under the slow-down order; #666 review goes first.");
      await d.reply(ident, first.message.id, "Idle under the slow-down order; #666 review goes first.");
      expect(replied).toHaveLength(1);
      expect(replied[0]!.original.from.kind).toBe("advisor");
      expect(replied[0]!.reply.from.name).toBe("orch");

      const all = (await svc.myMessages(me, {})).data as { messages: Array<{ text: string; status: string; replies: Array<{ from: string; text: string }> }>; total: number; answered: number; waiting: number };
      expect(all.messages.map((m) => m.text)).toEqual(["and PR 666?", "ماحالة المشروع"]);
      expect(all).toMatchObject({ total: 2, answered: 1, waiting: 1 });
      expect(all.messages[1]!.replies).toEqual([expect.objectContaining({ from: "orch", text: "Idle under the slow-down order; #666 review goes first." })]);
      const answered = (await svc.myMessages(me, { onlyAnswered: true })).data as { messages: Array<{ text: string }> };
      expect(answered.messages.map((m) => m.text)).toEqual(["ماحالة المشروع"]);
      const theirs = (await svc.myMessages(other, {})).data as { messages: Array<{ text: string }> };
      expect(theirs.messages.map((m) => m.text)).toEqual(["not yours"]);
      expect(((await svc.myMessages(me, { limit: 1 })).data as { messages: unknown[] }).messages).toHaveLength(1);
    } finally {
      await store.close();
    }
  });
});
