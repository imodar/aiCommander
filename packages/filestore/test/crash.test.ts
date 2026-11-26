import { appendFile, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId, type MessageId, type ProjectId, type SessionId } from "@aicommander/contracts";
import { isStoreError, type CrashPoint } from "../src/index";
import { procStartTime, processIdentity } from "../src/lock";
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

async function lockFile(): Promise<string> {
  const names = (await readdir(path.join(root, "system", "locks"))).filter((n) => n.endsWith(".lock")).sort();
  return path.join(root, "system", "locks", names.at(-1)!);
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
    const lock = JSON.parse(await readFile(await lockFile(), "utf8")) as { pid: number };
    process.kill(lock.pid, "SIGKILL");
    release();
    await childP;
    await releaseP;
    const store = await openStore(root);
    await store.close();
  });

  it.runIf(process.platform === "linux")("treats a reused pid with a different start time as stale (container restart as pid 1)", async () => {
    await seedSession(0);
    const lockDir = path.join(root, "system", "locks");
    const base = { ...processIdentity(), pid: process.pid, hostname: os.hostname(), startedAt: new Date().toISOString() };
    // Same pid as a live process (us), same start time: genuinely live -> refused.
    await writeFile(path.join(lockDir, "writer.000000000005.lock"), JSON.stringify({ ...base, token: "1".repeat(32), generation: 5, procStart: procStartTime(process.pid) }));
    expect(isStoreError(await openStore(root).catch((e: unknown) => e), "LOCKED")).toBe(true);
    // Same pid, different start time: an earlier process that happened to have this pid -> stale, taken over.
    await writeFile(path.join(lockDir, "writer.000000000006.lock"), JSON.stringify({ ...base, token: "2".repeat(32), generation: 6, procStart: "1" }));
    const store = await openStore(root);
    await store.close();
  });

  it("does not break a lock from another host without the operator's token", async () => {
    await seedSession(0);
    const token = "f".repeat(32);
    await writeFile(
      path.join(root, "system", "locks", "writer.000000000007.lock"),
      JSON.stringify({ pid: 1, hostname: `${os.hostname()}-elsewhere`, token, startedAt: new Date().toISOString(), generation: 7 }),
    );
    const e = await openStore(root).catch((err: unknown) => err);
    expect(isStoreError(e, "LOCKED")).toBe(true);
    const store = await openStore(root, { breakLockToken: token });
    await store.close();
  });

  it("stops writing when its lock is replaced underneath it (fencing)", async () => {
    const { projectId, sessionId } = await seedSession(0);
    const store = await openStore(root);
    const lockPath = await lockFile();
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

  it("stops writing when a newer generation appears (superseded writer)", async () => {
    const { projectId, sessionId } = await seedSession(0);
    const store = await openStore(root);
    const gen = Number(/writer\.(\d+)\.lock$/.exec(await lockFile())![1]);
    await writeFile(path.join(root, "system", "locks", `writer.${String(gen + 1).padStart(12, "0")}.lock`), "{}");
    const e = await store
      .appendMessage(projectId, sessionId, { sender: owner, kind: "chat", content: { type: "text", text: "x" } })
      .catch((err: unknown) => err);
    expect(isStoreError(e, "LOCK_LOST")).toBe(true);
    await store.close();
  });
});

describe("interrupted external operations", () => {
  it("crash right after the intent is durable: reopen reports it pending, a retry does not create a second intent", async () => {
    const { projectId } = await seedSession(0);
    const res = await runChild({ ROOT: root, MODE: "crash-op", OP: "begin-operation", CRASH_AT: "commit:after-log", PROJECT: projectId, KEY: "send-1" });
    expect(res.signal, res.stderr).toBe("SIGKILL");
    const store = await openStore(root);
    try {
      const pending = await store.unresolvedOperations(projectId);
      expect(pending.map((p) => [p.intent.payload.idempotencyKey, p.outcome])).toEqual([["send-1", "pending"]]);
      const retry = await store.beginOperation(projectId, { action: "agent.send", payloadHash: "c".repeat(64), idempotencyKey: "send-1" }, owner);
      expect(retry.existing).toBe(true); // caller must reconcile, not re-send
      const intents = (await store.readProjectStream(projectId)).filter((e) => e.type === "operation.intent");
      expect(intents.length).toBe(1);
    } finally {
      await store.close();
    }
  });

  it("crash mid-write of the intent: no intent exists, so the effect was never started", async () => {
    const { projectId } = await seedSession(0);
    const res = await runChild({ ROOT: root, MODE: "crash-op", OP: "begin-operation", CRASH_AT: "log:mid-write", PROJECT: projectId, KEY: "send-2" });
    expect(res.signal).toBe("SIGKILL");
    const store = await openStore(root);
    try {
      expect(await store.unresolvedOperations(projectId)).toEqual([]);
      expect((await store.beginOperation(projectId, { action: "agent.send", payloadHash: "c".repeat(64), idempotencyKey: "send-2" }, owner)).existing).toBe(false);
    } finally {
      await store.close();
    }
  });
});

describe("concurrent writers", () => {
  async function race(n: number) {
    const startAt = Date.now() + 1500;
    const results = await Promise.all(Array.from({ length: n }, () => runChild({ ROOT: root, MODE: "race", START_AT: String(startAt) })));
    const lines = results.flatMap((r) => r.lines);
    return { writers: lines.filter((l) => l.startsWith("WRITER")), refused: lines.filter((l) => l.startsWith("REFUSED")), results };
  }

  it("8 processes starting at the same instant: exactly one becomes the writer", async () => {
    await seedSession(0);
    const { writers, refused, results } = await race(8);
    expect(writers.length, results.map((r) => r.stderr).join("\n")).toBe(1);
    expect(refused).toEqual(Array(7).fill("REFUSED LOCKED"));
  });

  it("8 processes racing to take over the same stale lock: exactly one wins", async () => {
    await seedSession(0);
    // A lock from a pid that is certainly dead, on this host.
    await writeFile(
      path.join(root, "system", "locks", "writer.000000000003.lock"),
      JSON.stringify({ ...processIdentity(), pid: 2 ** 22 + 12345, hostname: os.hostname(), token: "0".repeat(32), startedAt: new Date().toISOString(), generation: 3 }),
    );
    const { writers, refused } = await race(8);
    expect(writers.length).toBe(1);
    expect(refused.length).toBe(7);
    expect(refused.every((r) => r === "REFUSED LOCKED")).toBe(true);
  });
});

describe("lock identity, turnover and legacy lock", () => {
  it("never auto-breaks a lock whose holder is in another pid namespace (e.g. another container)", async () => {
    await seedSession(0);
    const token = "9".repeat(32);
    await writeFile(
      path.join(root, "system", "locks", "writer.000000000004.lock"),
      JSON.stringify({ ...processIdentity(), pidNs: "pid:[1]", pid: 2 ** 22 + 1, hostname: os.hostname(), token, startedAt: new Date().toISOString(), generation: 4 }),
    );
    const e = await openStore(root).catch((err: unknown) => err);
    expect(isStoreError(e, "LOCKED")).toBe(true);
    expect((e as { details: { state: string } }).details.state).toBe("unknown");
    // a lock with no identity fields at all is also unknown
    await writeFile(path.join(root, "system", "locks", "writer.000000000004.lock"), JSON.stringify({ pid: 2 ** 22 + 1, hostname: os.hostname(), token, startedAt: "x", generation: 4 }));
    expect(isStoreError(await openStore(root).catch((err: unknown) => err), "LOCKED")).toBe(true);
    await (await openStore(root, { breakLockToken: token })).close();
  });

  it("never reuses a generation: files are kept and a stale view of 'top' cannot win", async () => {
    await seedSession(0);
    for (let i = 0; i < 3; i++) await (await openStore(root)).close();
    const names = (await readdir(path.join(root, "system", "locks"))).sort();
    const gens = names.filter((n) => n.endsWith(".lock"));
    expect(gens.length).toBe(4); // seed + 3 opens, none deleted
    expect(names.filter((n) => n.endsWith(".released")).length).toBe(4);
    // A contender that paused after reading an old top would try to create an old generation: it must fail.
    const fs = await import("node:fs/promises");
    await expect(fs.open(path.join(root, "system", "locks", gens[1]!), "wx")).rejects.toThrow(/EEXIST/);
  });

  it("rapid acquire/release turnover by 6 competing processes keeps one writer at a time", async () => {
    const { projectId, sessionId } = await seedSession(0);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => runChild({ ROOT: root, MODE: "turnover", CYCLES: "12", PROJECT: projectId, SESSION: sessionId }, { timeoutMs: 60_000 })),
    );
    for (const r of results) expect(r.code, r.stderr).toBe(0);
    const acked = results.flatMap((r) => r.lines.filter((l) => l.startsWith("ACK ")).map((l) => l.slice(4)));
    expect(acked.length).toBe(72);
    const store = await openStore(root); // would refuse on any interleaved / duplicate seq
    try {
      const ids = (await store.listMessages(projectId, sessionId)).map((m) => m.id as string);
      expect(ids.length).toBe(72);
      expect(new Set(ids)).toEqual(new Set(acked));
    } finally {
      await store.close();
    }
  }, 90_000);

  it("honors a legacy system/writer.lock and holds one as a barrier for old builds", async () => {
    await seedSession(0);
    const legacy = path.join(root, "system", "writer.lock");
    const token = "a".repeat(32);
    // Legacy format has no identity fields, so it can't be proven stale.
    await writeFile(legacy, JSON.stringify({ pid: 2 ** 22 + 7, hostname: os.hostname(), token, startedAt: new Date().toISOString() }));
    expect(isStoreError(await openStore(root).catch((err: unknown) => err), "LOCKED")).toBe(true);
    const store = await openStore(root, { breakLockToken: token });
    try {
      const barrier = JSON.parse(await readFile(legacy, "utf8")) as { token: string; pid: number };
      expect(barrier.pid).toBe(process.pid);
      expect((await readdir(path.join(root, "system", "locks"))).some((n) => n.startsWith("legacy-writer.lock."))).toBe(true);
    } finally {
      await store.close();
    }
    await expect(stat(legacy)).rejects.toThrow(/ENOENT/); // barrier removed on clean release
  });
});

describe("legacy lock takeover race (Codex round 2)", () => {
  it("does not move away a fresh legacy lock that an old build acquired after we read the stale one", async () => {
    await seedSession(0);
    const legacy = path.join(root, "system", "writer.lock");
    // Stale legacy lock with full identity (as left by a crashed new build): auto-stale.
    await writeFile(legacy, JSON.stringify({ ...processIdentity(), pid: 2 ** 22 + 3, hostname: os.hostname(), token: "b".repeat(32), startedAt: "x" }));
    const fresh = JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "c".repeat(32), startedAt: new Date().toISOString() });
    const { writeFileSync, renameSync, statSync } = await import("node:fs");
    let freshIno = 0;
    // Old build wins the race: between our read and our move it replaces the file with its own lock.
    const crash = (p: CrashPoint) => {
      if (p !== "lock:legacy-before-move") return;
      writeFileSync(legacy + ".tmp", fresh);
      renameSync(legacy + ".tmp", legacy);
      freshIno = statSync(legacy).ino;
    };
    const e = await openStore(root, { crash }).catch((err: unknown) => err);
    expect(isStoreError(e, "LOCKED")).toBe(true);
    // The old build's lock is back in place, same inode (its inode fencing still passes).
    expect(statSync(legacy).ino).toBe(freshIno);
    expect(JSON.parse(await readFile(legacy, "utf8")).token).toBe("c".repeat(32));
  });

  it("takes over a provably stale legacy lock and keeps it as evidence", async () => {
    await seedSession(0);
    const legacy = path.join(root, "system", "writer.lock");
    await writeFile(legacy, JSON.stringify({ ...processIdentity(), pid: 2 ** 22 + 4, hostname: os.hostname(), token: "d".repeat(32), startedAt: "x" }));
    const store = await openStore(root);
    try {
      expect(JSON.parse(await readFile(legacy, "utf8")).pid).toBe(process.pid);
      const bak = (await readdir(path.join(root, "system", "locks"))).filter((n) => n.startsWith("legacy-writer.lock."));
      expect(bak.length).toBe(1);
    } finally {
      await store.close();
    }
  });
});
