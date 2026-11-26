import { newId, SCHEMA_VERSION, type EventEnvelope, type Message, type ProjectId, type SessionId } from "@aicommander/contracts";

export const projectId = newId("project") as ProjectId;
export const sessionId = newId("session") as SessionId;
export const owner = { kind: "owner" as const, id: "owner", displayName: "Owner" };
export const advisor = { kind: "agent" as const, id: "openai-advisor", displayName: "OpenAI Advisor" };

export function message(over: Partial<Message> = {}): Message {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: newId("message"),
    projectId,
    platformSessionId: sessionId,
    sender: owner,
    recipients: [],
    kind: "chat",
    content: { type: "text", text: "hello" },
    timestamp: new Date().toISOString(),
    taskRefs: [],
    resourceRefs: [],
    deliveryState: "persisted",
    ...over,
  };
}

let seq = 0;
export function appended(m: Message): EventEnvelope {
  const t = new Date().toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    id: newId("event"),
    stream: `session/${m.platformSessionId}/messages` as EventEnvelope["stream"],
    seq: ++seq,
    projectId: m.projectId,
    occurredAt: t,
    recordedAt: t,
    actor: m.sender,
    type: "message.appended",
    payload: { message: m },
  } as EventEnvelope;
}

/** Minimal controllable EventSource stand-in. */
export class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    this.onerror?.();
  }
  emit(type: string, data: unknown, lastEventId = "") {
    const e = { data: typeof data === "string" ? data : JSON.stringify(data), lastEventId } as MessageEvent;
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
}
