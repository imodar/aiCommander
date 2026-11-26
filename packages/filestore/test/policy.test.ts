import { appendFile, chmod, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "@aicommander/contracts";
import { CommanderStore, encodeLine, isStoreError } from "../src/index";
import { agent, openStore, owner, tempRoot } from "./helpers";

let root: string;
let cleanup: () => Promise<void>;
let store: CommanderStore;

beforeEach(async () => {
  ({ root, cleanup } = await tempRoot());
  store = await openStore(root);
});
afterEach(async () => {
  await store.close();
  await cleanup();
});

const hash = "a".repeat(64);
const chat = { sender: owner, kind: "chat" as const, content: { type: "text" as const, text: "hi" } };

async function code(p: Promise<unknown>) {
  return p.then(
    () => "ok",
    (e: unknown) => (isStoreError(e) ? e.code : String(e)),
  );
}

async function seed() {
  const p = await store.createProject({ name: "P", slug: "p" }, owner);
  const s = await store.openSession(p.id, { title: "S" }, owner);
  return { p, s };
}

describe("paused session", () => {
  it("accepts messages, results and checkpoints but blocks new dispatch unless authorized", async () => {
    const { p, s } = await seed();
    await store.setSessionStatus(p.id, s.id, "paused", owner, "owner pause");
    expect(await code(store.appendMessage(p.id, s.id, chat))).toBe("ok");
    expect(await code(store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "k1", sessionId: s.id }, owner))).toBe("CONFLICT");
    const authorized = await store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "k1", sessionId: s.id, dispatchAuthorized: true }, owner);
    expect(authorized.existing).toBe(false);
    await store.writeDocument(p.id, "checkpoints", "cp-1.md", "# checkpoint\n");
    await store.setSessionStatus(p.id, s.id, "open", owner, "resume");
    expect(await code(store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "k2", sessionId: s.id }, owner))).toBe("ok");
  });
});

describe("archived session / project", () => {
  it("blocks conversation and dispatch but keeps late results of earlier operations", async () => {
    const { p, s } = await seed();
    const op = await store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "before-archive", sessionId: s.id }, owner);
    const { message } = await store.appendMessage(p.id, s.id, chat);
    await store.setSessionStatus(p.id, s.id, "archived", owner);

    expect(await code(store.appendMessage(p.id, s.id, chat))).toBe("CONFLICT");
    expect(await code(store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "after", sessionId: s.id, dispatchAuthorized: true }, owner))).toBe("CONFLICT");
    // late results still land
    const correlationId = newId("correlation");
    expect(await code(store.appendMessage(p.id, s.id, { sender: agent, kind: "status", correlationId, content: { type: "text", text: "finished" } }))).toBe("ok");
    expect(await code(store.setDeliveryState(p.id, s.id, message.id, "delivered", agent))).toBe("ok");
    expect(await code(store.completeOperation(p.id, op.operation.intent.payload.operationId, "succeeded", agent))).toBe("ok");
    // a status message without a correlation id is conversation, not a result
    expect(await code(store.appendMessage(p.id, s.id, { sender: agent, kind: "status", content: { type: "text", text: "x" } }))).toBe("CONFLICT");
  });

  it("an archived project archives all its sessions and blocks new ones", async () => {
    const { p, s } = await seed();
    await store.updateProject(p.id, { status: "archived" }, owner);
    expect(await code(store.appendMessage(p.id, s.id, chat))).toBe("CONFLICT");
    expect(await code(store.openSession(p.id, { title: "new" }, owner))).toBe("CONFLICT");
  });

  it("closed is terminal", async () => {
    const { p, s } = await seed();
    await store.closeSession(p.id, s.id, owner);
    expect(await code(store.setSessionStatus(p.id, s.id, "open", owner))).toBe("CONFLICT");
  });
});

describe("operations never duplicate an external side effect", () => {
  it("returns the existing intent for a reused idempotency key, and refuses a different payload", async () => {
    const { p } = await seed();
    const a = await store.beginOperation(p.id, { action: "docker.restart", payloadHash: hash, idempotencyKey: "same" }, owner);
    const b = await store.beginOperation(p.id, { action: "docker.restart", payloadHash: hash, idempotencyKey: "same" }, owner);
    expect(b.existing).toBe(true);
    expect(b.operation.intent.payload.operationId).toBe(a.operation.intent.payload.operationId);
    expect(await code(store.beginOperation(p.id, { action: "docker.restart", payloadHash: "b".repeat(64), idempotencyKey: "same" }, owner))).toBe("CONFLICT");
    const events = await store.readProjectStream(p.id);
    expect(events.filter((e) => e.type === "operation.intent").length).toBe(1);
  });

  it("lists pending and unknown outcomes for reconciliation; definitive outcomes are final", async () => {
    const { p } = await seed();
    const a = await store.beginOperation(p.id, { action: "x.a", payloadHash: hash, idempotencyKey: "a" }, owner);
    const b = await store.beginOperation(p.id, { action: "x.b", payloadHash: hash, idempotencyKey: "b" }, owner);
    const c = await store.beginOperation(p.id, { action: "x.c", payloadHash: hash, idempotencyKey: "c" }, owner);
    await store.completeOperation(p.id, b.operation.intent.payload.operationId, "unknown", agent, "adapter timed out");
    await store.completeOperation(p.id, c.operation.intent.payload.operationId, "succeeded", agent);
    const open = await store.unresolvedOperations(p.id);
    expect(open.map((o) => [o.intent.payload.idempotencyKey, o.outcome])).toEqual([
      ["a", "pending"],
      ["b", "unknown"],
    ]);
    expect(await code(store.completeOperation(p.id, c.operation.intent.payload.operationId, "failed", agent))).toBe("CONFLICT");
    // reconciliation may resolve an unknown outcome later
    expect(await code(store.completeOperation(p.id, b.operation.intent.payload.operationId, "succeeded", agent))).toBe("ok");
    void a;
  });
});

describe("permissions", () => {
  it("refuses a data root writable by group or others", async () => {
    await store.close();
    await chmod(root, 0o777);
    expect(await code(openStore(root))).toBe("UNSAFE_PATH");
    await chmod(root, 0o700);
    store = await openStore(root);
  });

  it("creates lock and quarantine files 0600 regardless of umask", async () => {
    const { p, s } = await seed();
    await store.appendMessage(p.id, s.id, chat);
    const locks = await readdir(path.join(root, "system", "locks"));
    expect(locks.length).toBe(1);
    expect((await stat(path.join(root, "system", "locks", locks[0]!))).mode & 0o777).toBe(0o600);
    await store.close();
    await appendFile(path.join(root, "projects", p.id, "sessions", s.id, "messages.jsonl"), "{torn");
    const old = process.umask(0);
    try {
      store = await openStore(root);
    } finally {
      process.umask(old);
    }
    const q = await readdir(path.join(root, "system", "quarantine"));
    expect((await stat(path.join(root, "system", "quarantine", q[0]!))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(root, "system", "quarantine"))).mode & 0o777).toBe(0o700);
  });
});

describe("status check and write are one critical section", () => {
  it("no message or dispatch is recorded after a concurrent archive/pause took effect", async () => {
    for (let i = 0; i < 20; i++) {
      const p = await store.createProject({ name: `R${i}`, slug: `r${i}` }, owner);
      const s = await store.openSession(p.id, { title: "S" }, owner);
      const [archive, msg, op] = await Promise.allSettled([
        i % 2 ? store.updateProject(p.id, { status: "archived" }, owner) : store.setSessionStatus(p.id, s.id, "archived", owner),
        store.appendMessage(p.id, s.id, chat),
        store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: `k${i}`, sessionId: s.id }, owner),
      ]);
      expect(archive.status).toBe("fulfilled");
      const archivedAt = i % 2
        ? (await store.readProjectStream(p.id)).find((e) => e.type === "project.updated")!.recordedAt
        : (await store.readStream(p.id, s.id, "events")).find((e) => e.type === "session.status_changed")!.recordedAt;
      if (msg.status === "fulfilled") expect(msg.value.event.recordedAt <= archivedAt).toBe(true);
      if (op.status === "fulfilled") expect(op.value.operation.intent.recordedAt <= archivedAt).toBe(true);
    }
  });
});

describe("schema v1 compatibility for operations", () => {
  it("opens a project stream holding an operation.intent without idempotency key (first contract version)", async () => {
    const { p } = await seed();
    await store.close();
    const file = path.join(root, "projects", p.id, "events", "project.jsonl");
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    const seq = lines.length + 1;
    const operationId = newId("operation");
    await appendFile(
      file,
      encodeLine(seq, {
        schemaVersion: 1, id: newId("event"), stream: `project/${p.id}`, seq, type: "operation.intent", projectId: p.id,
        occurredAt: new Date().toISOString(), recordedAt: new Date().toISOString(), actor: owner,
        payload: { operationId, action: "agent.send", payloadHash: hash },
      }),
    );
    // first-version keys could be empty, whitespace or non-ASCII
    const oddOp = newId("operation");
    await appendFile(
      file,
      encodeLine(seq + 1, {
        schemaVersion: 1, id: newId("event"), stream: `project/${p.id}`, seq: seq + 1, type: "operation.intent", projectId: p.id,
        occurredAt: new Date().toISOString(), recordedAt: new Date().toISOString(), actor: owner,
        payload: { operationId: oddOp, action: "agent.send", payloadHash: hash, idempotencyKey: "مفتاح قديم " },
      }),
    );
    store = await openStore(root);
    expect((await store.unresolvedOperations(p.id)).map((o) => o.intent.payload.operationId)).toEqual([operationId, oddOp]);
    expect((await store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "new" }, owner)).existing).toBe(false);
    // a client key that looks like the old synthetic key does not collide with the keyless record
    expect((await store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: `legacy:${operationId}` }, owner)).existing).toBe(false);
    expect(await code(store.completeOperation(p.id, operationId, "unknown", agent))).toBe("ok");
    expect(await code(store.beginOperation(p.id, { action: "agent.send", payloadHash: hash, idempotencyKey: "bad key" }, owner))).toBe("VALIDATION");
  });
});
