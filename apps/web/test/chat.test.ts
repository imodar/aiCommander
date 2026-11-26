import { describe, expect, it } from "vitest";
import { mergeServerMessages, replaceSnapshot, setDelivery, upsertLocal, type ChatItem } from "../src/lib/chat";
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
});
