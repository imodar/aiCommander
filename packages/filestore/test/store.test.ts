import { appendFile, mkdir, readFile, rm, stat, symlink, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId, type ProjectId } from "@aicommander/contracts";
import { CommanderStore, isStoreError, detectFilesystem, encodeLine, type StoreErrorCode } from "../src/index";
import { agent, openStore, owner, tempRoot } from "./helpers";

async function expectCode(p: Promise<unknown>, code: StoreErrorCode) {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e, `expected ${code}`).not.toBeNull();
  expect(isStoreError(e) ? e.code : e).toBe(code);
}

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

async function seed() {
  const project = await store.createProject({ name: "Modar.cc", slug: "modar-cc" }, owner);
  const session = await store.openSession(project.id, { title: "First chat", participants: [owner, agent] }, owner);
  return { project, session };
}

describe("projects", () => {
  it("creates, reads back and lists a project", async () => {
    const p = await store.createProject({ name: "Alpha", slug: "alpha", sourceRefs: [{ kind: "git", uri: "https://github.com/x/y", readOnly: true }] }, owner);
    expect(p.status).toBe("active");
    expect(p.id).toMatch(/^prj_[0-9A-Z]{26}$/);
    expect(await store.getProject(p.id)).toEqual(p);
    expect((await store.listProjects()).map((x) => x.id)).toEqual([p.id]);
  });

  it("rejects duplicate slugs", async () => {
    await store.createProject({ name: "A", slug: "same" }, owner);
    await expectCode(store.createProject({ name: "B", slug: "same" }, owner), "CONFLICT");
  });

  it("applies updates through the event log", async () => {
    const p = await store.createProject({ name: "A", slug: "a" }, owner);
    const u = await store.updateProject(p.id, { name: "A2", status: "paused" }, owner);
    expect(u).toMatchObject({ name: "A2", status: "paused", createdAt: p.createdAt });
    // Projection is a pure fold of the log: rebuilding from scratch gives the same value.
    await rm(path.join(root, "projects", p.id, "project.json"));
    expect(await store.getProject(p.id)).toEqual(u);
  });

  it("validates input against the contract", async () => {
    await expectCode(store.createProject({ name: "", slug: "x" }, owner), "VALIDATION");
    await expectCode(store.createProject({ name: "X", slug: "../etc" }, owner), "VALIDATION");
    await expectCode(store.createProject({ name: "X\u0000", slug: "x" }, owner), "VALIDATION");
    // @ts-expect-error unknown keys are rejected (strict objects)
    await expectCode(store.createProject({ name: "X", slug: "x", admin: true }, owner), "VALIDATION");
    await expectCode(store.getProject("prj_../../etc" as ProjectId), "VALIDATION");
  });

  it("returns null for an unknown project", async () => {
    expect(await store.getProject(newId("project"))).toBeNull();
  });

  it("stores and reads Markdown documents atomically", async () => {
    const p = await store.createProject({ name: "A", slug: "a" }, owner);
    await store.writeDocument(p.id, "brain", "overview.md", "# Hello\n\nworld\n");
    expect(await store.readDocument(p.id, "brain", "overview.md")).toBe("# Hello\n\nworld\n");
    await expectCode(store.writeDocument(p.id, "brain", "../escape.md", "x"), "UNSAFE_PATH");
    await expectCode(store.writeDocument(p.id, "brain", "notes.txt", "x"), "UNSAFE_PATH");
  });
});

describe("sessions and messages", () => {
  it("keeps the platform session id separate from native runtime ids", async () => {
    const { project, session } = await seed();
    expect(session.id).toMatch(/^ses_/);
    const bound = await store.bindRuntime(
      project.id,
      session.id,
      { runtime: "claude-code", nativeSessionId: "8f0c-native-123", boundAt: new Date().toISOString(), state: "unknown" },
      owner,
    );
    expect(bound.id).toBe(session.id);
    expect(bound.runtimeBindings).toEqual([expect.objectContaining({ runtime: "claude-code", nativeSessionId: "8f0c-native-123" })]);
  });

  it("appends messages, counts them, and replays streams after a seq", async () => {
    const { project, session } = await seed();
    const a = await store.appendMessage(project.id, session.id, { sender: owner, recipients: [agent], kind: "chat", content: { type: "text", text: "hi" } });
    const b = await store.appendMessage(project.id, session.id, { sender: agent, kind: "status", content: { type: "text", text: "working" } });
    expect(a.message.deliveryState).toBe("persisted");
    expect(a.event.seq).toBe(1);
    expect(b.event.seq).toBe(2);
    expect(a.event.stream).toBe(`session/${session.id}/messages`);
    const s = await store.getSession(project.id, session.id);
    expect(s?.messageCount).toBe(2);
    expect((await store.listMessages(project.id, session.id)).map((m) => m.id)).toEqual([a.message.id, b.message.id]);
    const replay = await store.readStream(project.id, session.id, "messages", 1);
    expect(replay.map((e) => e.seq)).toEqual([2]);
  });

  it("makes retries idempotent by message id and rejects id reuse with other content", async () => {
    const { project, session } = await seed();
    const id = newId("message");
    const input = { id, sender: owner, kind: "chat" as const, content: { type: "text" as const, text: "once" } };
    const first = await store.appendMessage(project.id, session.id, input);
    const again = await store.appendMessage(project.id, session.id, input);
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.message.id).toBe(id);
    expect((await store.listMessages(project.id, session.id)).length).toBe(1);
    await expectCode(store.appendMessage(project.id, session.id, { ...input, content: { type: "text", text: "different" } }), "CONFLICT");
  });

  it("tracks delivery state as events and never rewrites the original record", async () => {
    const { project, session } = await seed();
    const { message } = await store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: "x" } });
    const m = await store.setDeliveryState(project.id, session.id, message.id, "unknown", agent, "adapter could not confirm");
    expect(m.deliveryState).toBe("unknown");
    const events = await store.readStream(project.id, session.id, "messages");
    expect(events.map((e) => e.type)).toEqual(["message.appended", "message.delivery_changed"]);
    await expectCode(store.setDeliveryState(project.id, session.id, newId("message"), "delivered", agent), "NOT_FOUND");
  });

  it("refuses messages on closed sessions and archived projects", async () => {
    const { project, session } = await seed();
    await store.closeSession(project.id, session.id, owner, "done");
    await expectCode(store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: "late" } }), "CONFLICT");
    await store.updateProject(project.id, { status: "archived" }, owner);
    await expectCode(store.openSession(project.id, { title: "new" }, owner), "CONFLICT");
  });

  it("rejects unknown sessions and cross-project access", async () => {
    const { session } = await seed();
    const other = await store.createProject({ name: "Other", slug: "other" }, owner);
    expect(await store.getSession(other.id, session.id)).toBeNull();
    await expectCode(store.appendMessage(other.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: "x" } }), "NOT_FOUND");
  });

  it("serializes concurrent appends into a gapless sequence", async () => {
    const { project, session } = await seed();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: `m${i}` } }),
      ),
    );
    expect(results.map((r) => r.event.seq).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect((await store.getSession(project.id, session.id))?.messageCount).toBe(50);
  });
});

describe("limits and path safety", () => {
  it("rejects oversized records without touching the log", async () => {
    await store.close();
    store = await openStore(root, { limits: { maxRecordBytes: 2048 } });
    const { project, session } = await seed();
    await expectCode(
      store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: "x".repeat(4000) } }),
      "TOO_LARGE",
    );
    expect(await store.readStream(project.id, session.id, "messages")).toEqual([]);
    // Inline text above the contract limit fails validation before reaching the store.
    await expectCode(
      store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: "x".repeat(70_000) } }),
      "VALIDATION",
    );
  });

  it("refuses a symlink planted inside the data root", async () => {
    const { project } = await seed();
    const outside = path.join(root, "..", path.basename(root) + "-outside");
    await mkdir(outside, { recursive: true });
    const sessions = path.join(root, "projects", project.id, "sessions");
    await rm(sessions, { recursive: true, force: true });
    await symlink(outside, sessions);
    await expectCode(store.openSession(project.id, { title: "escape" }, owner), "UNSAFE_PATH");
    expect(await readdir(outside)).toEqual([]);
    await rm(outside, { recursive: true });
  });

  it("refuses a symlinked store root and a relative root", async () => {
    const link = root + "-link";
    await symlink(root, link);
    await expectCode(CommanderStore.open(link, { filesystemPolicy: "allow-untrusted-for-tests" }), "UNSAFE_PATH");
    await expectCode(CommanderStore.open("relative/path", { filesystemPolicy: "allow-untrusted-for-tests" }), "UNSAFE_PATH");
    await rm(link);
  });

  it("refuses to open when projects/ contains a non-id entry", async () => {
    await store.close();
    await mkdir(path.join(root, "projects", "not-an-id"), { recursive: true });
    await expectCode(openStore(root), "UNSAFE_PATH");
    await rm(path.join(root, "projects", "not-an-id"), { recursive: true });
    store = await openStore(root);
  });

  it("writes files 0600 and directories 0700", async () => {
    const { project, session } = await seed();
    const f = await stat(path.join(root, "projects", project.id, "sessions", session.id, "events.jsonl"));
    const d = await stat(path.join(root, "projects", project.id, "sessions", session.id));
    const snap = await stat(path.join(root, "projects", project.id, "project.json"));
    expect(f.mode & 0o777).toBe(0o600);
    expect(snap.mode & 0o777).toBe(0o600);
    expect(d.mode & 0o777).toBe(0o700);
  });
});

describe("filesystem policy", () => {
  it.runIf(process.platform === "linux")("rejects tmpfs (no durability) when trusted storage is required", async () => {
    const info = await detectFilesystem("/dev/shm");
    if (info.fstype !== "tmpfs") return;
    const dir = path.join("/dev/shm", `aic-${process.pid}`);
    await mkdir(dir, { recursive: true });
    try {
      await expectCode(CommanderStore.open(dir), "UNSAFE_FILESYSTEM");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("projections", () => {
  it("rebuilds a deleted or corrupt session projection and quarantines the bad copy", async () => {
    const { project, session } = await seed();
    await store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: "x" } });
    const expected = await store.getSession(project.id, session.id);
    await store.close();
    const snapPath = path.join(root, "projects", project.id, "sessions", session.id, "session.json");
    await writeFile(snapPath, "{ not json");
    store = await openStore(root);
    expect(store.report.projectionsRebuilt).toContain(`projects/${project.id}/sessions/${session.id}/session.json`);
    expect(await store.getSession(project.id, session.id)).toEqual(expected);
    const q = await readdir(path.join(root, "system", "quarantine"));
    expect(q.some((n) => n.includes("session.json"))).toBe(true);
    const quarantined = await readFile(path.join(root, "system", "quarantine", q.find((n) => n.includes("session.json"))!), "utf8");
    expect(quarantined).toBe("{ not json");
  });

  it("produces identical projections from replay (deterministic)", async () => {
    const { project, session } = await seed();
    for (let i = 0; i < 5; i++) await store.appendMessage(project.id, session.id, { sender: owner, kind: "chat", content: { type: "text", text: `${i}` } });
    const s1 = await store.getSession(project.id, session.id);
    const ev = (await store.readStream(project.id, session.id, "events"));
    const msgs = await store.readStream(project.id, session.id, "messages");
    expect(CommanderStore.foldSession(project.id, ev, msgs)).toEqual(s1);
    expect(CommanderStore.foldSession(project.id, ev, msgs)).toEqual(CommanderStore.foldSession(project.id, ev, msgs));
  });
});


describe("schema v1 compatibility", () => {
  it("still opens stores containing the legacy session.closed event", async () => {
    const { project, session } = await seed();
    await store.close();
    const file = path.join(root, "projects", project.id, "sessions", session.id, "events.jsonl");
    const legacy = {
      schemaVersion: 1,
      id: newId("event"),
      stream: `session/${session.id}/events`,
      seq: 2,
      type: "session.closed",
      projectId: project.id,
      occurredAt: new Date().toISOString(),
      recordedAt: new Date().toISOString(),
      actor: owner,
      payload: { sessionId: session.id, reason: "written by main @ 0baea57" },
    };
    await appendFile(file, encodeLine(2, legacy));
    store = await openStore(root);
    expect((await store.getSession(project.id, session.id))?.status).toBe("closed");
  });
});
