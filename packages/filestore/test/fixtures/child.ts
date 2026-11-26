/**
 * Separate writer process used by crash tests. Driven by env vars:
 *   ROOT      store root
 *   MODE      crash-op | append-loop | doc-loop | hold
 *   OP        (crash-op) create-project | append | update-project | open-session
 *   CRASH_AT  (crash-op) crash point name; the process SIGKILLs itself there
 *   PROJECT, SESSION, MESSAGE_ID  ids for the op
 * Prints one line per acknowledged write: "ACK <id-or-n>", then "DONE".
 */
import type { CrashPoint, ProjectId, SessionId, MessageId } from "./types";
import { CommanderStore } from "../../src/index";
import { newId } from "@aicommander/contracts";

const env = process.env;
const root = env.ROOT!;
const crashAt = env.CRASH_AT as CrashPoint | undefined;
const owner = { kind: "owner" as const, id: "owner-1" };

function crash(point: CrashPoint) {
  if (point === crashAt) process.kill(process.pid, "SIGKILL");
}

const out = (s: string) => process.stdout.write(s + "\n");

async function main() {
  if (env.MODE === "turnover") {
    // Acquire, write one message, release; repeat. Contend with siblings doing the same.
    const cycles = Number(env.CYCLES ?? 10);
    for (let done = 0; done < cycles; ) {
      let s: CommanderStore;
      try {
        s = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
      } catch (e) {
        if ((e as { code?: string }).code !== "LOCKED") throw e;
        await new Promise((r) => setTimeout(r, Math.random() * 5));
        continue;
      }
      const r = await s.appendMessage(env.PROJECT as ProjectId, env.SESSION as SessionId, {
        sender: owner,
        kind: "chat",
        content: { type: "text", text: `turnover ${process.pid} ${done}` },
      });
      out(`ACK ${r.message.id}`);
      await s.close();
      done++;
    }
    return;
  }
  if (env.MODE === "race") {
    // Everyone waits for the same wall-clock instant, then tries to become the writer.
    const at = Number(env.START_AT);
    while (Date.now() < at) await new Promise((r) => setTimeout(r, 1));
    try {
      const s = await CommanderStore.open(root, { filesystemPolicy: "allow-untrusted-for-tests" });
      out(`WRITER ${process.pid}`);
      await new Promise((r) => setTimeout(r, 1500)); // hold while the others try
      await s.close();
    } catch (e) {
      out(`REFUSED ${(e as { code?: string }).code ?? e}`);
    }
    return;
  }
  const store = await CommanderStore.open(root, {
    filesystemPolicy: "allow-untrusted-for-tests",
    ...(crashAt ? { crash } : {}),
  });
  const projectId = env.PROJECT as ProjectId;
  const sessionId = env.SESSION as SessionId;

  switch (env.MODE) {
    case "hold":
      out("READY");
      setInterval(() => {}, 1 << 30); // keep the event loop alive; a bare pending promise lets Node exit
      await new Promise(() => {});
      break;
    case "crash-op": {
      if (env.OP === "create-project") {
        const p = await store.createProject({ name: "Crash", slug: env.SLUG ?? "crash" }, owner);
        out(`ACK ${p.id}`);
      } else if (env.OP === "update-project") {
        await store.updateProject(projectId, { name: "Renamed" }, owner);
        out("ACK update");
      } else if (env.OP === "open-session") {
        const s = await store.openSession(projectId, { title: "Crash session" }, owner);
        out(`ACK ${s.id}`);
      } else if (env.OP === "begin-operation") {
        const r = await store.beginOperation(projectId, { action: "agent.send", payloadHash: "c".repeat(64), idempotencyKey: env.KEY ?? "op-key" }, owner);
        out(`ACK ${r.operation.intent.payload.operationId}`);
      } else if (env.OP === "append") {
        const r = await store.appendMessage(projectId, sessionId, {
          id: env.MESSAGE_ID as MessageId,
          sender: owner,
          kind: "chat",
          content: { type: "text", text: "crash me" },
        });
        out(`ACK ${r.message.id}`);
      }
      break;
    }
    case "append-loop": {
      for (let i = 0; ; i++) {
        const id = newId("message");
        const r = await store.appendMessage(projectId, sessionId, {
          id,
          sender: owner,
          kind: "chat",
          content: { type: "text", text: `message ${i} `.repeat(1 + (i % 50)) },
        });
        out(`ACK ${r.message.id}`);
      }
    }
    case "doc-loop": {
      for (let i = 1; ; i++) {
        await store.writeDocument(projectId, "brain", "notes.md", `# Version ${i}\n\n${"line\n".repeat(200 + (i % 300))}END ${i}\n`);
        out(`ACK ${i}`);
      }
    }
  }
  out("DONE");
  await store.close();
}

main().catch((e) => {
  process.stderr.write(String(e?.stack ?? e) + "\n");
  process.exit(2);
});
