import type { DeliveryState, Message } from "@aicommander/contracts";
import { describe, expect, it } from "vitest";
import { chatReducer, initialChat, type ChatAction, type ChatState } from "../src/lib/chat";
import { message } from "./fixtures";

const run = (actions: ChatAction[], from: ChatState = initialChat) => actions.reduce(chatReducer, from);
let rx = 0;
const delivery = (m: Message, to: DeliveryState, seq: number): ChatAction => ({ type: "delivery", event: { id: m.id, to, seq, rx: ++rx } });
const snapshot = (messages: Message[], startedRx: number): ChatAction => ({ type: "snapshot", messages, startedRx });
const stateOf = (s: ChatState, m: Message) => s.items.find((i) => i.message.id === m.id)?.message.deliveryState;

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

describe("chat reducer", () => {
  it("server copy replaces a local placeholder with the same id", () => {
    const m = message();
    const s = run([{ type: "local", item: { local: true, status: "sending", message: m } }, snapshot([m], rx)]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.local).toBe(false);
  });

  it("a late local failure never overwrites a confirmed server copy", () => {
    const m = message();
    const s = run([snapshot([m], rx)]);
    expect(chatReducer(s, { type: "local", item: { local: true, status: "failed", error: "x", message: m } })).toBe(s);
  });

  it("snapshot refresh keeps unsent local messages and orders by timestamp", () => {
    const a = message({ timestamp: "2026-11-26T10:00:00.000Z" });
    const b = message({ timestamp: "2026-11-26T10:00:01.000Z" });
    const local = message({ timestamp: "2026-11-26T10:00:02.000Z" });
    const s = run([{ type: "local", item: { local: true, status: "failed", message: local } }, snapshot([b, a], rx)]);
    expect(s.items.map((i) => i.message.id)).toEqual([a.id, b.id, local.id]);
  });

  it("a snapshot that was in flight does not drop messages received live meanwhile", () => {
    const old = message({ timestamp: "2026-11-26T10:00:00.000Z" });
    const live = message({ timestamp: "2026-11-26T10:00:05.000Z" });
    const started = rx;
    const s = run([{ type: "appended", message: live, seq: 7, rx: ++rx }, snapshot([old], started)]);
    expect(s.items.map((i) => i.message.id)).toEqual([old.id, live.id]);
  });

  it("an older snapshot saying failed does not overwrite a newer delivered event", () => {
    const m = message();
    const started = rx; // snapshot request begins
    let s = run([{ type: "appended", message: m, seq: 1, rx: ++rx }, delivery(m, "failed", 2), delivery(m, "delivered", 3)]);
    s = chatReducer(s, snapshot([{ ...m, deliveryState: "failed" }], started)); // stale response lands last
    expect(stateOf(s, m)).toBe("delivered");
  });

  it("follows event order, so a retry after failure shows as dispatched", () => {
    const m = message();
    const s = run([{ type: "appended", message: m, seq: 1, rx: ++rx }, delivery(m, "failed", 2), delivery(m, "dispatched", 3)]);
    expect(stateOf(s, m)).toBe("dispatched");
  });

  it("ignores a delivery event older than the one already applied", () => {
    const m = message();
    const s = run([{ type: "appended", message: m, seq: 1, rx: ++rx }, delivery(m, "delivered", 5), delivery(m, "dispatched", 4)]);
    expect(stateOf(s, m)).toBe("delivered");
  });

  it("a snapshot taken after the events wins over them", () => {
    const m = message();
    let s = run([{ type: "appended", message: m, seq: 1, rx: ++rx }, delivery(m, "dispatched", 2)]);
    s = chatReducer(s, snapshot([{ ...m, deliveryState: "delivered" }], rx));
    expect(stateOf(s, m)).toBe("delivered");
  });

  it("keeps a delivery change for a message not loaded yet and applies it when the snapshot arrives", () => {
    const m = message({ deliveryState: "persisted" });
    const started = rx;
    let s = run([delivery(m, "dispatched", 2), delivery(m, "delivered", 3)]);
    expect(s.items).toHaveLength(0);
    s = chatReducer(s, snapshot([m], started)); // snapshot still says persisted
    expect(stateOf(s, m)).toBe("delivered");
  });

  it("applies a delivery change that races ahead of the append event and the send acknowledgement", () => {
    const m = message();
    const startedRx = rx; // POST sent
    let s = run([{ type: "local", item: { local: true, status: "sending", message: m } }, delivery(m, "dispatched", 2)]);
    s = chatReducer(s, snapshot([{ ...m, deliveryState: "persisted" }], startedRx)); // POST ack
    expect(s.items[0]).toMatchObject({ local: false, message: { deliveryState: "dispatched" } });
    s = chatReducer(s, { type: "appended", message: m, seq: 1, rx: ++rx }); // late append event
    expect(stateOf(s, m)).toBe("dispatched");
  });

  it("is pure: running an action twice (React StrictMode) gives the same result and never mutates state", () => {
    const m = message();
    const base = deepFreeze(run([delivery(m, "delivered", 2)]));
    const action = { type: "appended", message: m, seq: 1, rx: ++rx } as const;
    const once = chatReducer(base, action);
    const twice = chatReducer(base, action);
    expect(twice).toEqual(once);
    expect(stateOf(once, m)).toBe("delivered");
  });
});

describe("chat reducer delivery history", () => {
  it("a snapshot still replays the event it predates after thousands of other delivery events", () => {
    const m = message();
    const started = rx; // snapshot request begins
    let s = run([{ type: "appended", message: m, seq: 1, rx: ++rx }, delivery(m, "delivered", 2)]);
    // Busy session: many delivery events for other messages arrive while the snapshot is in flight.
    for (let i = 0; i < 3000; i++) s = chatReducer(s, delivery(message(), "dispatched", 10 + i));
    s = chatReducer(s, snapshot([{ ...m, deliveryState: "persisted" }], started));
    expect(stateOf(s, m)).toBe("delivered");
  });
});
