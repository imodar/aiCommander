import { describe, expect, it, vi } from "vitest";
import { ProjectEventStream, type StreamItem, type StreamStatus } from "../src/api/events";
import { appended, FakeEventSource, message } from "./fixtures";

function setup() {
  FakeEventSource.instances = [];
  const timers: (() => void)[] = [];
  const s = new ProjectEventStream("/api/projects/p/events", (u) => new FakeEventSource(u) as never, ((fn: () => void) => {
    timers.push(fn);
    return 0 as never;
  }) as never);
  const items: StreamItem[] = [];
  const statuses: StreamStatus[] = [];
  const onResync = vi.fn();
  const unsub = s.subscribe({ onItem: (i) => items.push(i), onStatus: (x) => statuses.push(x), onResync });
  return { s, items, statuses, onResync, timers, unsub, es: () => FakeEventSource.instances.at(-1)! };
}

describe("ProjectEventStream", () => {
  it("validates platform events against the shared contract and dedupes replays by event id", () => {
    const { items, es } = setup();
    es().open();
    const ev = appended(message());
    es().emit("message.appended", ev, "c1");
    es().emit("message.appended", ev, "c1"); // replay after reconnect
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "platform", cursor: "c1" });
  });

  it("rejects frames that do not match the contract or the declared type", () => {
    const { items, es } = setup();
    es().emit("message.appended", "{not json");
    es().emit("message.appended", { ...appended(message()), seq: -1 });
    es().emit("session.opened", appended(message()));
    expect(items.map((i) => i.kind)).toEqual(["invalid", "invalid", "invalid"]);
  });

  it("passes infra hints through without validating their payload", () => {
    const { items, es } = setup();
    es().emit("infra.container.changed", { serverId: "main" });
    expect(items[0]).toMatchObject({ kind: "infra", type: "infra.container.changed", data: { serverId: "main" } });
  });

  it("asks views to resync after the browser reconnects on its own", () => {
    const { es, onResync, statuses } = setup();
    es().open();
    es().fail(false);
    expect(statuses.at(-1)).toBe("reconnecting");
    es().open();
    expect(onResync).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toBe("live");
  });

  it("reopens with backoff when the browser gives up, then resyncs", () => {
    const { es, onResync, statuses, timers } = setup();
    es().open();
    const first = es();
    first.fail(true);
    expect(first.closed).toBe(true);
    expect(statuses.at(-1)).toBe("offline");
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(FakeEventSource.instances).toHaveLength(2);
    es().open();
    expect(onResync).toHaveBeenCalledOnce();
  });

  it("closes the connection when the last subscriber leaves, and can reopen", () => {
    const { s, es, unsub } = setup();
    const first = es();
    unsub();
    expect(first.closed).toBe(true);
    s.subscribe({});
    expect(FakeEventSource.instances).toHaveLength(2);
  });
});

describe("ProjectEventStream default scheduler", () => {
  it("does not call setTimeout with the stream as `this` (browsers throw Illegal invocation)", () => {
    FakeEventSource.instances = [];
    const real = globalThis.setTimeout;
    const strict = vi.fn(function (this: unknown, fn: () => void, ms?: number) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return real(fn, ms);
    });
    vi.stubGlobal("setTimeout", strict);
    try {
      const s = new ProjectEventStream("/api/infra/events", (u) => new FakeEventSource(u) as never);
      const unsub = s.subscribe({});
      const es = FakeEventSource.instances.at(-1)!;
      es.readyState = 2;
      expect(() => es.onerror?.()).not.toThrow();
      expect(strict).toHaveBeenCalled();
      unsub();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ProjectEventStream frame size", () => {
  it("accepts a frame at the contract's worst case (64 KiB of escaped text)", () => {
    const { items, es } = setup();
    es().open();
    const ev = appended(message({ content: { type: "text", text: "\u0001".repeat(64 * 1024) } }));
    const raw = JSON.stringify(ev);
    expect(raw.length).toBeGreaterThan(256 * 1024);
    es().emit("message.appended", raw, "c9");
    expect(items.at(-1)).toMatchObject({ kind: "platform" });
  });

  it("drops an oversized frame and asks listeners to resync", () => {
    const { items, es, onResync } = setup();
    es().open();
    es().emit("message.appended", "x".repeat(1024 * 1024 + 1), "c10");
    expect(items.at(-1)).toMatchObject({ kind: "invalid", reason: "frame too large" });
    expect(onResync).toHaveBeenCalled();
  });
});
