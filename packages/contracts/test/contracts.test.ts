import { describe, expect, it } from "vitest";
import {
  EventEnvelope,
  Message,
  MessageContent,
  newId,
  Observed,
  Project,
  ProjectId,
  SessionId,
  streamKind,
  streams,
  ulid,
} from "../src/index";
import { z } from "zod";

const actor = { kind: "owner" as const, id: "owner-1" };
const ts = "2026-11-26T10:00:00.000Z";

describe("ids", () => {
  it("are prefixed ULIDs, unique and time-ordered", () => {
    const a = newId("project", 1_000);
    const b = newId("project", 2_000);
    expect(a).toMatch(/^prj_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
    const many = new Set(Array.from({ length: 2000 }, () => ulid()));
    expect(many.size).toBe(2000);
  });

  it("reject the wrong prefix, lower case and traversal", () => {
    expect(ProjectId.safeParse(newId("session")).success).toBe(false);
    expect(SessionId.safeParse(newId("session").toLowerCase()).success).toBe(false);
    expect(ProjectId.safeParse("prj_../../../etc/passwd").success).toBe(false);
  });
});

describe("project", () => {
  const base = { schemaVersion: 1, id: newId("project"), name: "A", slug: "a", status: "active", sourceRefs: [], createdAt: ts, updatedAt: ts };
  it("accepts a valid project", () => expect(Project.parse(base)).toEqual(base));
  it("rejects unknown keys, wrong schema version, non-UTC timestamps", () => {
    expect(Project.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(Project.safeParse({ ...base, schemaVersion: 2 }).success).toBe(false);
    expect(Project.safeParse({ ...base, createdAt: "2026-11-26T12:00:00+02:00" }).success).toBe(false);
  });
  it("cannot express a writable source reference", () => {
    expect(Project.safeParse({ ...base, sourceRefs: [{ kind: "git", uri: "x", readOnly: false }] }).success).toBe(false);
  });
});

describe("message", () => {
  it("limits inline text by UTF-8 bytes, not characters", () => {
    expect(MessageContent.safeParse({ type: "text", text: "é".repeat(32 * 1024) }).success).toBe(true); // 64 KiB exactly
    expect(MessageContent.safeParse({ type: "text", text: "é".repeat(32 * 1024 + 1) }).success).toBe(false);
  });
  it("requires https for external ref urls", () => {
    const m = {
      schemaVersion: 1,
      id: newId("message"),
      projectId: newId("project"),
      platformSessionId: newId("session"),
      sender: actor,
      recipients: [],
      kind: "chat",
      content: { type: "text", text: "hi" },
      timestamp: ts,
      taskRefs: [{ system: "github", id: "imodar/x#1", url: "javascript:alert(1)" }],
      resourceRefs: [],
      deliveryState: "persisted",
    };
    expect(Message.safeParse(m).success).toBe(false);
    expect(Message.safeParse({ ...m, taskRefs: [{ system: "github", id: "x#1", url: "https://github.com/x/pull/1" }] }).success).toBe(true);
  });
});

describe("event envelope", () => {
  it("discriminates on type and validates the payload", () => {
    const sessionId = newId("session");
    const e = {
      schemaVersion: 1,
      id: newId("event"),
      stream: streams.sessionEvents(sessionId),
      seq: 1,
      type: "session.closed",
      projectId: newId("project"),
      occurredAt: ts,
      recordedAt: ts,
      actor,
      payload: { sessionId },
    };
    expect(EventEnvelope.parse(e).type).toBe("session.closed");
    expect(EventEnvelope.safeParse({ ...e, payload: { sessionId: "nope" } }).success).toBe(false);
    expect(EventEnvelope.safeParse({ ...e, type: "session.deleted" }).success).toBe(false);
    expect(EventEnvelope.safeParse({ ...e, seq: 0 }).success).toBe(false);
  });
  it("maps streams to kinds", () => {
    const s = newId("session");
    expect(streamKind(streams.project(newId("project")))).toBe("project");
    expect(streamKind(streams.sessionEvents(s))).toBe("sessionEvents");
    expect(streamKind(streams.sessionMessages(s))).toBe("sessionMessages");
  });
});

describe("observed wrapper", () => {
  it("lets a response say 'unknown' honestly instead of inventing data", () => {
    const schema = Observed(z.object({ cpu: z.number() }));
    const r = schema.parse({ data: null, source: "adapter:docker", observedAt: ts, freshness: "unknown", confidence: "unknown", capability: "unsupported", errors: [{ code: "unsupported", message: "no metrics", retryable: false }] });
    expect(r.data).toBeNull();
  });
});
