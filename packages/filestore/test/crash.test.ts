import { appendFile, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId, type MessageId, type ProjectId, type SessionId } from "@aicommander/contracts";
import { isStoreError, type CrashPoint } from "../src/index";
import { openStore, owner, runChild, tempRoot } from "./helpers";

let root: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ root, cleanup } = await tempRoot());
});
afterEach(async () => cleanup());

async function seedSession(messages = 2) {
  const store = await openStore(root);
  const p = await store.createProject({ name: "Crash", slug: "crash-seed" }, owner);
  const s = await store.openSession(p.id, { title: "s" }, owner);
  for (let i = 0; i < messages; i++) await store.appendMessage(p.id, s.id, { sender: owner, kind: "chat", content: { type: "text", text: `seed ${i}` } });
  await store.close();
  return { projectId: p.id, sessionId: s.id };
}

function messagesFile(p: ProjectId, s: SessionId) {
  return path.join(root, "projects", p, "sessions", s, "messages.jsonl");
}

async function quarantined(): Promise<string[]> {
  return readdir(path.join(root, "system", "quarantine"));
}

/**
 * Deterministic crashes: the child SIGKILLs itself at a named write boundary
 * while appending one message. On reopen the store must open cleanly, keep
 * every earlier message, and either contain the crashed message exactly once
 * or not at all. A retry with the same id must then converge to exactly one.
 */
describe("crash at each write boundary during appendMessage", () => {
  const cases: Array<{ point: CrashPoint; durable: boolean }> = [
    { point: "log:mid-write", durable: false }, // torn record: never acknowledged, cut off on reopen
    { point: "log:after-write", durable: true }, // complete line in page cache; process death does not lose it
    { point: "log:after-fsync", durable: true },
    { point: "commit:after-log", durable: true }, // projection not yet updated
    { point: "snapshot:after-temp-write", durable: true }, // crash inside projection write
    { point: "snapshot:before-rename", durable: true },
    { point: "snapshot:after-rename", durable: true },
  ];

  for (const { point, durable } of cases) {
    it(point, async () => {
      const { projectId, sessionId } = await seedSession();
      const messageId = newId("message");
      const res = await runChild({ ROOT: root, MODE: "crash-op", OP: "append", CRASH_AT: point, PROJECT: projectId, SESSION: sessionId, MESSAGE_ID: messageId });
      expect(res.signal, res.stderr).toBe("SIGKILL");
      expect(res.lines.some((l) => l.startsWith("ACK"))).toBe(false); // crashed before acknowledging

      // Stale lock from the dead pid is taken over; leftovers are cleaned.
      const store = await openStore(root);
      try {
        expect(store.report.tempFilesRemoved.every((f) => path.basename(f).startsWith(".tmp."))).toBe(true);
        if (point === "snapshot:after-temp-write" || point === "snapshot:before-rename") {
          expect(store.report.tempFilesRemoved.length).toBe(1);
        }
        const msgs = await store.listMessages(projectId, sessionId);
        const session = await store.getSession(projectId, sessionId);
        expect(msgs.slice(0, 2).map((m) => m.content)).toEqual([
          { type: "text", text: "seed 0" },
          { type: "text", text: "seed 1" },
        ]);
        expect(msgs.filter((m) => m.id === messageId).length).toBe(durable ? 1 : 0);
        expect(session?.messageCount).toBe(msgs.length); // projection caught up with the log

        if (!durable) {
          expect(store.report.logsTruncated).toEqual([expect.objectContaining({ file: expect.stringContaining("messages.jsonl") })]);
          expect((await quarantined()).length).toBe(1);
        }

        // Client retry after the lost acknowledgement converges to exactly one copy.
        const retry = await store.appendMessage(projectId, sessionId, {
          id: messageId as MessageId,
          sender: { kind: "owner", id: "owner-1" }, // exactly what the child sent
          kind: "chat",
          content: { type: "text", text: "crash me" },
        });
        expect(retry.duplicate).toBe(durable);
        const after = await store.listMessages(projectId, sessionId);
        expect(after.filter((m) => m.id === messageId).length).toBe(1);
        expect(after.length).toBe(3);
        expect(retry.event.seq).toBe(3);
      } finally {
        await store.close();
      }
    });
  }
});

describe("crash during create and update", () => {
  const points: CrashPoint[] = ["log:mid-write", "log:after-fsync", "commit:after-log", "snapshot:before-rename", "snapshot:after-rename"];

  for (const point of points) {
    it(`create-project @ ${point}`, async () => {
      const res = await runChild({ ROOT: root, MODE: "crash-op", OP: "create-project", CRASH_AT: point, SLUG: "crashy" });
      expect(res.signal, res.stderr).toBe("SIGKILL");
      const store = await openStore(root);
      try {
        const projects = await store.listProjects();
        if (point === "log:mid-write") {
          expect(projects).toEqual([]);
          expect(store.report.incompleteCreates.length).toBe(1);
        } else {
          expect(projects.map((p) => p.slug)).toEqual(["crashy"]);
          if (point !== "snapshot:after-rename") expect(store.report.projectionsRebuilt.length).toBe(1);
        }
        // The slug is usable / still reserved consistently with what the log says.
        const again = store.createProject({ name: "Again", slug: "crashy" }, owner);
        if (point === "log:mid-write") await expect(again).resolves.toMatchObject({ slug: "crashy" });
        else await expect(again).rejects.toThrow(/CONFLICT/);
      } finally {
        await store.close();
      }
    });
  }

  it("update-project @ commit:after-log is visible after recovery", async () => {
    const { projectId } = await seedSession(0);
    const res = await runChild({ ROOT: root, MODE: "crash-op", OP: "update-project", CRASH_AT: "commit:after-log", PROJECT: projectId });
    expect(res.signal).toBe("SIGKILL");
    const store = await openStore(root);
    try {
      expect((await store.getProject(projectId))?.name).toBe("Renamed");
      expect(store.report.projectionsRebuilt).toContain(`projects/${projectId}/project.json`);
    } finally {
      await store.close();
    }
  });

  it("open-session @ log:mid-write leaves no half-session", async () => {
    const { projectId } = await seedSession(0);
    const res = await runChild({ ROOT: root, MODE: "crash-op", OP: "open-session", CRASH_AT: "log:mid-write", PROJECT: projectId });
    expect(res.signal).toBe("SIGKILL");
    const store = await openStore(root);
    try {
      // the seed session only
      expect((await store.listSessions(projectId)).length).toBe(1);
      expect(store.report.incompleteCreates.length).toBe(1);
    } finally {
      await store.close();
    }
  });
});

/**
 * Non-deterministic crashes: SIGKILL a real writer at arbitrary moments while
 * it appends as fast as it can. Every acknowledged message must survive, the
 * log must reopen cleanly, and there must be no duplicates or gaps.
 */
describe("kill -9 at random moments", () => {
  it("never loses an acknowledged message (8 rounds)", async () => {
    const { projectId, sessionId } = await seedSession(0);
    const acked = new Set<string>();
    for (let round = 0; round < 8; round++) {
      const target = 5 + Math.floor(Math.random() * 60);
      const res = await runChild(
        { ROOT: root, MODE: "append-loop", PROJECT: projectId, SESSION: sessionId },
        { killWhen: (lines) => lines.filter((l) => l.startsWith("ACK")).length >= target },
      );
      expect(res.signal, res.stderr).toBe("SIGKILL");
      for (const l of res.lines) if (l.startsWith("ACK ")) acked.add(l.slice(4));
    }
    const store = await openStore(root);
    try {
      const msgs = await store.listMessages(projectId, sessionId);
      const ids = msgs.map((m) => m.id as string);
      expect(new Set(ids).size).toBe(ids.length); // no duplicates
      for (const id of acked) expect(ids).toContain(id); // nothing acknowledged is lost
      const events = await store.readStream(projectId, sessionId, "messages", 0, 5000);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1)); // gapless
      expect((await store.getSession(projectId, sessionId))?.messageCount).toBe(ids.length);
    } finally {
      await store.close();
    }
  });

  it("never exposes a partial Markdown document during rewrites", async () => {
    const { projectId } = await seedSession(0);
    let lastAck = 0;
    for (let round = 0; round < 6; round++) {
      const target = 3 + Math.floor(Math.random() * 30);
      const res = await runChild(
        { ROOT: root, MODE: "doc-loop", PROJECT: projectId },
        { killWhen: (lines) => lines.filter((l) => l.startsWith("ACK")).length >= target },
      );
      expect(res.signal).toBe("SIGKILL");
      const acks = res.lines.filter((l) => l.startsWith("ACK ")).map((l) => Number(l.slice(4)));
      lastAck = Math.max(...acks);
      const doc = await readFile(path.join(root, "projects", projectId, "brain", "notes.md"), "utf8");
      const m = /^# Version (\d+)\n[\s\S]*END (\d+)\n$/.exec(doc);
      expect(m, "document must be one complete version").not.toBeNull();
      expect(m![1]).toBe(m![2]);
      expect(Number(m![1])).toBeGreaterThanOrEqual(lastAck);
    }
    const store = await openStore(root);
    await store.close();
  });
});

describe("on-disk damage", () => {
  it("truncates and quarantines a torn tail, then continues the sequence", async () => {
    const { projectId, sessionId } = await seedSession(2);
    const torn = '{"seq":3,"sha256":"abc","data":{"half';
    await appendFile(messagesFile(projectId, sessionId), torn);
    const store = await openStore(root);
    try {
      expect(store.report.logsTruncated[0]).toMatchObject({ truncatedBytes: Buffer.byteLength(torn) });
      const q = await quarantined();
      expect(await readFile(path.join(root, "system", "quarantine", q[0]!), "utf8")).toBe(torn);
      const r = await store.appendMessage(projectId, sessionId, { sender: owner, kind: "chat", content: { type: "text", text: "next" } });
      expect(r.event.seq).toBe(3);
    } finally {
      await store.close();
    }
  });

  it("treats a trailing run of NUL bytes as a torn tail", async () => {
    const { projectId, sessionId } = await seedSession(2);
    await appendFile(messagesFile(projectId, sessionId), Buffer.alloc(4096, 0));
    const store = await openStore(root);
    try {
      expect(store.report.logsTruncated[0]?.truncatedBytes).toBe(4096);
      expect((await store.listMessages(projectId, sessionId)).length).toBe(2);
    } finally {
      await store.close();
    }
  });

  it("refuses to open when a complete record in the middle is corrupt", async () => {
    const { projectId, sessionId } = await seedSession(3);
    const file = messagesFile(projectId, sessionId);
    const original = await readFile(file, "utf8");
    const lines = original.split("\n");
    lines[1] = lines[1]!.replace("seed 1", "seed X"); // checksum no longer matches
    await writeFile(file, lines.join("\n"));
    const e = await openStore(root).catch((err: unknown) => err);
    expect(isStoreError(e, "CORRUPT_LOG")).toBe(true);
    expect((e as { details: { line: number } }).details.line).toBe(2);
    expect(await readFile(file, "utf8")).toBe(lines.join("\n")); // no silent repair
  });

  it("refuses a record whose envelope seq disagrees with its position", async () => {
    const { projectId, sessionId } = await seedSession(2);
    const file = messagesFile(projectId, sessionId);
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    // Swap two complete, individually valid records: sequence check must catch it.
    await writeFile(file, [lines[1], lines[0]].join("\n") + "\n");
    const e = await openStore(root).catch((err: unknown) => err);
    expect(isStoreError(e, "CORRUPT_LOG")).toBe(true);
  });
});

describe("single writer lock", () => {
  it("refuses a second writer while the first is alive, and takes over after it dies", async () => {
    await seedSession(0);
    let ready!: () => void;
    const readyP = new Promise<void>((r) => (ready = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    const childP = runChild({ ROOT: root, MODE: "hold" }, {
      killWhen: (lines) => {
        if (lines.includes("READY")) ready();
        return false;
      },
      timeoutMs: 15_000,
    });
    await readyP;
    const e = await openStore(root).catch((err: unknown) => err);
    expect(isStoreError(e, "LOCKED")).toBe(true);
    // kill the holder
    const lock = JSON.parse(await readFile(path.join(root, "system", "writer.lock"), "utf8")) as { pid: number };
    process.kill(lock.pid, "SIGKILL");
    release();
    await childP;
    await releaseP;
    const store = await openStore(root);
    await store.close();
  });

  it("does not break a lock from another host without the operator's token", async () => {
    await seedSession(0);
    const token = "f".repeat(32);
    await writeFile(
      path.join(root, "system", "writer.lock"),
      JSON.stringify({ pid: 1, hostname: `${os.hostname()}-elsewhere`, token, startedAt: new Date().toISOString() }),
    );
    const e = await openStore(root).catch((err: unknown) => err);
    expect(isStoreError(e, "LOCKED")).toBe(true);
    const store = await openStore(root, { breakLockToken: token });
    await store.close();
  });

  it("stops writing when its lock is replaced underneath it (fencing)", async () => {
    const { projectId, sessionId } = await seedSession(0);
    const store = await openStore(root);
    const lockPath = path.join(root, "system", "writer.lock");
    const before = await stat(lockPath);
    await writeFile(lockPath + ".new", "{}");
    await import("node:fs/promises").then((fs) => fs.rename(lockPath + ".new", lockPath));
    expect((await stat(lockPath)).ino).not.toBe(before.ino);
    const e = await store
      .appendMessage(projectId, sessionId, { sender: owner, kind: "chat", content: { type: "text", text: "x" } })
      .catch((err: unknown) => err);
    expect(isStoreError(e, "LOCK_LOST")).toBe(true);
    await store.close();
  });
});
