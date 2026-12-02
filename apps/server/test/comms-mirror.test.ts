import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import type { MessageView } from "../src/comms/dispatcher";
import { CommsMirror, digest } from "../src/comms/mirror";

const T0 = Date.parse("2026-12-02T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const msg = (o: Partial<MessageView> = {}): MessageView => ({
  id: "cm_00000000000000000000000001",
  projectId: "prj_1",
  from: { kind: "agent", id: "ag_orch", name: "orch" },
  authority: "peer-request",
  to: { agentId: "ag_tl", name: "tl" },
  kind: "request",
  action: "resume the GLM lane",
  status: "received",
  submittedAt: iso(T0),
  receivedAt: iso(T0 + 30_000),
  replies: [],
  wakes: 1,
  priority: "high",
  correlationId: "cm_00000000000000000000000001",
  acks: { transport: iso(T0), agent: iso(T0 + 30_000), execution: iso(T0 + 60_000), completion: { at: iso(T0 + 90_000), evidence: "rounds P2-1-r1, P2-2-r1 started" } },
  actionState: "done",
  actionAt: iso(T0 + 90_000),
  notices: 0,
  ...o,
});

describe("GitHub audit mirror of operational messages", () => {
  let root: string | null = null;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = null;
  });

  it("the digest is metadata only: who to whom, authority, priority, the action line, states and evidence, never a body", () => {
    const text = digest([msg(), msg({ id: "cm_2", to: { agentId: "principal:mcp:x", name: "ChatGPT" } })], null, iso(T0 + 120_000))!;
    expect(text).toMatch(/`cm_00000000000000000000000001` orch → tl · peer-request · high · asks: resume the GLM lane · \*\*received, action done\*\*; done: rounds P2-1-r1, P2-2-r1 started/);
    expect(text).not.toContain("ChatGPT");
    expect(text).toMatch(/no message bodies/);
    expect(digest([msg()], iso(T0 + 100_000), iso(T0 + 120_000))).toBeNull();
  });

  it("off unless the server allows GitHub writes and the owner picks an issue; at most one digest per interval, only on change", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mirror-"));
    const store = await CommanderStore.open(root, { filesystemPolicy: "warn" } as never);
    try {
      let clock = T0 + 120_000;
      let writes = false;
      const posted: Array<{ issue: number; body: string }> = [];
      let messages = [msg()];
      const mirror = await CommsMirror.load({
        files: store.files,
        writesAllowed: () => writes,
        messages: () => messages,
        github: async () => ({ repo: "imodar/plusINTRANET", comment: async (issue, body) => (posted.push({ issue, body }), { ok: true, status: "201" }) }),
        now: () => clock,
      });
      await expect(mirror.set("prj_1", 495, true, "Modar")).rejects.toThrow(/GitHub writes are off/);
      writes = true;
      await mirror.set("prj_1", 495, true, "Modar");
      expect(await mirror.tick()).toEqual([{ projectId: "prj_1", posted: true }]);
      expect(posted[0]!.issue).toBe(495);
      clock += 10 * 60_000;
      messages = [...messages, msg({ id: "cm_3", submittedAt: iso(clock), receivedAt: undefined, status: "woken", actionState: undefined, acks: { transport: iso(clock), agent: null, execution: null, completion: null } })];
      expect(await mirror.tick()).toEqual([]);
      clock += 30 * 60_000;
      expect(await mirror.tick()).toEqual([{ projectId: "prj_1", posted: true }]);
      expect(posted[1]!.body).toContain("`cm_3`");
      expect(posted[1]!.body).not.toContain("`cm_00000000000000000000000001`");
      clock += 40 * 60_000;
      expect(await mirror.tick()).toEqual([]);
      writes = false;
      expect(await mirror.tick()).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
