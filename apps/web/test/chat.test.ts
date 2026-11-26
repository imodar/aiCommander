import { describe, expect, it } from "vitest";
import { mergeServerMessages, PendingDelivery, replaceSnapshot, setDelivery, upsertLocal, type ChatItem } from "../src/lib/chat";
import { message } from "./fixtures";

describe("chat state", () => {
  it("server copy replaces a local placeholder with the same id", () => {
    const m = message();
    let items: ChatItem[] = upsertLocal([], { local: true, status: "sending", message: m });
    items = mergeServerMessages(items, [{ ...m, deliveryState: "persisted" }]);
    expect(items).toHaveLength(1);
    expect(items[0]!.local).toBe(false);
  });

  it("a late local failure never overwrites a confirmed server copy", () => {
    const m = message();
    const items = mergeServerMessages([], [m]);
    expect(upsertLocal(items, { local: true, status: "failed", error: "x", message: m })).toBe(items);
  });

  it("snapshot refresh keeps unsent local messages and orders by timestamp", () => {
    const a = message({ timestamp: "2026-11-26T10:00:00.000Z" });
    const b = message({ timestamp: "2026-11-26T10:00:01.000Z" });
    const local = message({ timestamp: "2026-11-26T10:00:02.000Z" });
    let items: ChatItem[] = upsertLocal([], { local: true, status: "failed", message: local });
    items = replaceSnapshot(items, [b, a]);
    expect(items.map((i) => i.message.id)).toEqual([a.id, b.id, local.id]);
  });

  it("applies delivery changes", () => {
    const m = message();
    const items = setDelivery(mergeServerMessages([], [m]), m.id, "unknown");
    expect(items[0]!.message.deliveryState).toBe("unknown");
  });

  it("a snapshot that was in flight does not drop messages received live meanwhile", () => {
    const old = message({ timestamp: "2026-11-26T10:00:00.000Z" });
    const live = message({ timestamp: "2026-11-26T10:00:05.000Z" });
    // SSE delivers `live` while the snapshot request (taken before it) is still loading.
    let items = mergeServerMessages([], [live]);
    items = replaceSnapshot(items, [old]);
    expect(items.map((i) => i.message.id)).toEqual([old.id, live.id]);
  });

  it("an older snapshot or event never downgrades delivery state", () => {
    const m = message({ deliveryState: "persisted" });
    let items = mergeServerMessages([], [m]);
    items = setDelivery(items, m.id, "delivered"); // live event
    items = replaceSnapshot(items, [m]); // stale snapshot still says persisted
    expect(items[0]!.message.deliveryState).toBe("delivered");
    items = setDelivery(items, m.id, "dispatched"); // late, older event
    expect(items[0]!.message.deliveryState).toBe("delivered");
    // unknown can still resolve after reconciliation
    const u = message({ deliveryState: "unknown" });
    expect(setDelivery(mergeServerMessages([], [u]), u.id, "failed")[0]!.message.deliveryState).toBe("failed");
  });

  it("parks a delivery change for a message not loaded yet and applies it when the message arrives", () => {
    const m = message({ deliveryState: "persisted" });
    const pending = new PendingDelivery();
    let items: ChatItem[] = [];
    items = pending.apply(items, m.id, "dispatched");
    items = pending.apply(items, m.id, "delivered");
    expect(items).toHaveLength(0);
    expect(pending.size).toBe(1);
    items = pending.flush(replaceSnapshot(items, [m])); // snapshot still says persisted
    expect(items[0]!.message.deliveryState).toBe("delivered");
    expect(pending.size).toBe(0);
  });

  it("parks a delivery change that races ahead of the send acknowledgement", () => {
    const m = message();
    const pending = new PendingDelivery();
    let items = upsertLocal([], { local: true, status: "sending", message: m });
    items = pending.apply(items, m.id, "dispatched");
    items = pending.flush(mergeServerMessages(items, [{ ...m, deliveryState: "persisted" }]));
    expect(items[0]).toMatchObject({ local: false, message: { deliveryState: "dispatched" } });
  });
});
