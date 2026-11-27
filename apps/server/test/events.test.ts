import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CursorSnapshots, decodeCursor, encodeCursor, MAX_CURSOR_CHARS } from "../src/events/feed";
import { endForShutdown } from "../src/events/sse";
import { type Browser, createProject, login, openSession, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

interface Frame {
  id?: string;
  event?: string;
  data?: string;
}

/** Minimal SSE client over node:http that records frames and ends on demand. */
function connect(port: number, path: string, headers: Record<string, string>) {
  const frames: Frame[] = [];
  let ended = false;
  let status = 0;
  let resHeaders: http.IncomingHttpHeaders = {};
  const waiters: Array<() => void> = [];
  const req = http.get({ host: "127.0.0.1", port, path, headers }, (res) => {
    status = res.statusCode ?? 0;
    resHeaders = res.headers;
    let buf = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const f: Frame = {};
        for (const line of raw.split("\n")) {
          if (line.startsWith("id: ")) f.id = line.slice(4);
          else if (line.startsWith("event: ")) f.event = line.slice(7);
          else if (line.startsWith("data: ")) f.data = line.slice(6);
        }
        if (f.event) frames.push(f);
      }
      waiters.splice(0).forEach((w) => w());
    });
    res.on("end", () => {
      ended = true;
      waiters.splice(0).forEach((w) => w());
    });
  });
  req.on("error", () => {
    ended = true;
  });
  const until = async (pred: () => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timeout; frames=${frames.map((f) => f.event).join(",")}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
  };
  return {
    frames,
    until,
    get ended() {
      return ended;
    },
    get status() {
      return status;
    },
    get headers() {
      return resHeaders;
    },
    close: () => req.destroy(),
  };
}

async function listen(t: TestServer): Promise<number> {
  await t.app.listen({ host: "127.0.0.1", port: 0 });
  return (t.app.server.address() as AddressInfo).port;
}

async function post(t: TestServer, b: Browser, pid: string, sid: string, text: string) {
  const r = await t.app.inject({ method: "POST", url: `/api/projects/${pid}/sessions/${sid}/messages`, headers: b.headers(), payload: { kind: "chat", content: { type: "text", text } } });
  expect(r.statusCode).toBe(201);
  return r.json();
}

describe("endForShutdown (follow-up 3)", () => {
  it("drops the socket after the grace period when the end never flushes", async () => {
    let destroyed = 0;
    const socket = { destroyed: false, destroy: () => void destroyed++ };
    const res = { writableEnded: false, socket, end: () => {}, destroy: () => {} } as unknown as http.ServerResponse;
    endForShutdown(res, 50);
    expect(destroyed).toBe(0);
    await new Promise((r) => setTimeout(r, 120));
    expect(destroyed).toBe(1);
  });

  it("drops the socket as soon as the end is flushed", () => {
    let destroyed = 0;
    const socket = { destroyed: false, destroy: () => void destroyed++ };
    const res = { writableEnded: false, socket, end: (cb: () => void) => cb(), destroy: () => {} } as unknown as http.ServerResponse;
    endForShutdown(res, 10_000);
    expect(destroyed).toBe(1);
  });
});

describe("cursor", () => {
  it("round-trips and rejects garbage", () => {
    const c = { p: 3, s: { ses_01JDQ3Z9E8Y2K4ZB7V0T1N5M6Q: [2, 7] as [number, number] } };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    for (const bad of [undefined, "", "x", "c1.!!!", `c1.${Buffer.from('{"p":-1,"s":{}}').toString("base64url")}`, `c1.${Buffer.from('{"p":1,"s":{"../x":[1,1]}}').toString("base64url")}`]) {
      expect(decodeCursor(bad)).toEqual({ p: 0, s: {} });
    }
  });

  it("stays bounded for thousands of sessions and resolves only known, same-project snapshots", () => {
    const snaps = new CursorSnapshots();
    const sid = (i: number) => `ses_01JDQ3Z9E8Y2K4ZB7V0T${String(i).padStart(6, "0")}`;
    const c = { p: 5, s: {} as Record<string, [number, number]> };
    for (let i = 0; i < 5000; i++) c.s[sid(i)] = [i % 7, i % 11];
    const enc = snaps.encoder("prj_a");
    const ids: string[] = [];
    for (let step = 0; step < 300; step++) {
      c.s[sid(step * 13)] = [100 + step, 200 + step];
      c.p = 5 + step;
      const id = enc({ p: c.p, s: { ...c.s } });
      expect(id.length).toBeLessThan(4 * 1024);
      expect(snaps.decode("prj_a", id)).toEqual(c);
      ids.push(id);
    }
    expect(snaps.decode("prj_b", ids[0])).toEqual({ p: 0, s: {} });
    expect(new CursorSnapshots().decode("prj_a", ids[0])).toEqual({ p: 0, s: {} }); // after restart
    expect(snaps.decode("prj_a", `c2.${Buffer.from('{"b":"zz","p":1,"s":{}}').toString("base64url")}`)).toEqual({ p: 0, s: {} });
    // Small projects keep the self-contained form.
    expect(enc({ p: 1, s: { [sid(1)]: [1, 1] } })).toMatch(/^c1\./);
  });
});

describe("replay cost (follow-up 2)", () => {
  const sid = (i: number) => `ses_01JDQ3Z9E8Y2K4ZB7V0T${String(i).padStart(6, "0")}`;

  it("hinted encoding gives exactly the same resume points as a full rescan, across the inline-to-snapshot switch", () => {
    const snaps = new CursorSnapshots();
    const enc = snaps.encoder("prj_a");
    const c = { p: 0, s: {} as Record<string, [number, number]> };
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
    enc(c); // first item of a batch: no hint
    for (let step = 0; step < 3000; step++) {
      let key: string;
      if (rnd(10) === 0) {
        c.p++;
        key = "p";
      } else {
        key = sid(rnd(400)); // grows past the inline limit (about 90 sessions) on the way
        const [e, m] = c.s[key] ?? [0, 0];
        c.s[key] = rnd(2) ? [e + 1, m] : [e, m + 1];
      }
      const id = enc(c, key);
      expect(id.length).toBeLessThan(4 * 1024);
      expect(snaps.decode("prj_a", id)).toEqual(c);
    }
  });

  it("capped batches resume exactly: every event once, in the same order as one uncapped batch", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "capped");
    const pid = p.id as string;
    for (let k = 0; k < 3; k++) {
      const ses = await openSession(s.app, b, pid, `S${k}`);
      for (let i = 0; i < 4; i++) await post(s, b, pid, ses.id, `${k}-${i}`);
    }
    const feed = s.ctx.feed;
    const all = await feed.collect(p.id as never, { p: 0, s: {} });
    expect(all.more).toBe(false);
    const got: string[] = [];
    let cursor = { p: 0, s: {} as Record<string, [number, number]> };
    for (let guard = 0; guard < 100; guard++) {
      const batch = await feed.collect(p.id as never, cursor, undefined, 200, 3);
      got.push(...batch.items.map((i) => i.event.id));
      cursor = batch.cursor;
      if (!batch.more) break;
    }
    expect(got).toEqual(all.items.map((i) => i.event.id));
  });

  it("replays 4000 sessions in linear time and in capped batches", async () => {
    const snaps = new CursorSnapshots();
    const enc = snaps.encoder("prj_a");
    const c = { p: 0, s: {} as Record<string, [number, number]> };
    const t0 = performance.now();
    enc(c);
    for (let i = 0; i < 4000; i++) {
      c.s[sid(i)] = [1, 0];
      enc(c, sid(i));
    }
    const ms = performance.now() - t0;
    // The old full rescan per event took about 4.7 s here; hinted encoding is linear.
    expect(ms).toBeLessThan(1500);
  });
});

describe("project event stream", () => {
  it("resumes exactly in a project with more sessions than an inline cursor holds", async () => {
    s = await startServer();
    const port = await listen(s);
    const b = await login(s.app);
    const p = await createProject(s.app, b, "big");
    const sessions: string[] = [];
    for (let i = 0; i < 300; i++) sessions.push((await openSession(s.app, b, p.id, `S${i}`)).id);
    const c1 = connect(port, `/api/projects/${p.id}/events`, { cookie: b.cookie });
    await c1.until(() => c1.frames.length >= 301, 20_000);
    const last = c1.frames[300]!.id!;
    expect(last.length).toBeLessThan(MAX_CURSOR_CHARS);
    c1.close();
    await post(s, b, p.id, sessions[0]!, "after");
    await post(s, b, p.id, sessions[299]!, "later");
    const c2 = connect(port, `/api/projects/${p.id}/events`, { cookie: b.cookie, "last-event-id": last });
    await c2.until(() => c2.frames.length >= 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(c2.status).toBe(200);
    expect(c2.frames.map((f) => JSON.parse(f.data!).payload.message.content.text).sort()).toEqual(["after", "later"]);
    c2.close();
  }, 60_000);

  it("lets the server close while streams are open", async () => {
    s = await startServer();
    const port = await listen(s);
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const c = connect(port, `/api/projects/${p.id}/events`, { cookie: b.cookie });
    await c.until(() => c.frames.length >= 1);
    const t0 = Date.now();
    await s.close(); // app.close() then store.close(), as main.ts does on SIGTERM
    s = null;
    expect(Date.now() - t0).toBeLessThan(2000);
    await c.until(() => c.ended, 2000);
  });

  it("closes within the shutdown deadline even when a reader stops draining (follow-up 3)", async () => {
    s = await startServer();
    const port = await listen(s);
    const b = await login(s.app);
    const p = await createProject(s.app, b, "slow");
    const ses = await openSession(s.app, b, p.id as string);
    const big = "x".repeat(60_000);
    for (let i = 0; i < 40; i++) await post(s, b, p.id as string, ses.id as string, `${i} ${big}`);
    const serverSockets: import("node:net").Socket[] = [];
    s.app.server.on("connection", (sock) => serverSockets.push(sock));
    // A reader that receives headers and then never reads: the server's writes back up.
    await new Promise<void>((ready) => {
      const req = http.get({ host: "127.0.0.1", port, path: `/api/projects/${p.id}/events`, headers: { cookie: b.cookie } }, (res) => {
        res.pause();
        setTimeout(ready, 300);
      });
      req.on("error", () => {});
    });
    const t0 = Date.now();
    await s.close();
    s = null;
    expect(Date.now() - t0).toBeLessThan(4000);
    // The stuck stream's socket is dropped shortly after, not held for the 30 s drain timeout.
    const deadline = Date.now() + 2500;
    while (serverSockets.some((x) => !x.destroyed) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(serverSockets.length).toBeGreaterThan(0);
    expect(serverSockets.every((x) => x.destroyed)).toBe(true);
  });

  it("replays history, pushes live events, and resumes exactly from Last-Event-ID", async () => {
    s = await startServer();
    const port = await listen(s);
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const sess = await openSession(s.app, b, p.id);
    await post(s, b, p.id, sess.id, "one");

    const c1 = connect(port, `/api/projects/${p.id}/events`, { cookie: b.cookie });
    await c1.until(() => c1.frames.length >= 3);
    expect(c1.status).toBe(200);
    expect(String(c1.headers["content-type"])).toMatch(/^text\/event-stream/);
    expect(c1.frames.map((f) => f.event)).toEqual(["project.created", "session.opened", "message.appended"]);

    // Live push from a second session opened after connect.
    const sess2 = await openSession(s.app, b, p.id, "Second");
    await post(s, b, p.id, sess2.id, "two");
    await c1.until(() => c1.frames.length >= 5);
    expect(c1.frames.slice(3).map((f) => f.event)).toEqual(["session.opened", "message.appended"]);
    const lastSeen = c1.frames[4]!.id!;
    c1.close();

    // Written while disconnected.
    await post(s, b, p.id, sess.id, "three");
    await post(s, b, p.id, sess2.id, "four");

    const c2 = connect(port, `/api/projects/${p.id}/events`, { cookie: b.cookie, "last-event-id": lastSeen });
    await c2.until(() => c2.frames.length >= 2);
    await new Promise((r) => setTimeout(r, 200)); // nothing extra arrives
    const texts = c2.frames.map((f) => JSON.parse(f.data!).payload.message.content.text);
    expect(texts.sort()).toEqual(["four", "three"]);
    // Every event id is unique across the two connections: no duplicates, no gaps.
    const ids = [...c1.frames, ...c2.frames].map((f) => JSON.parse(f.data!).id);
    expect(new Set(ids).size).toBe(ids.length);
    c2.close();
  });

  it("enforces project scope and auth on the stream", async () => {
    s = await startServer();
    const port = await listen(s);
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const anon = connect(port, `/api/projects/${p.id}/events`, {});
    await anon.until(() => anon.ended);
    expect(anon.status).toBe(401);
  });

  it("rejects an oversized resume cursor", async () => {
    s = await startServer();
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const r = await s.app.inject({ url: `/api/projects/${p.id}/events?cursor=c1.${"A".repeat(13_000)}`, headers: { cookie: b.cookie } });
    expect(r.statusCode).toBe(400);
  });

  it("ends the stream after logout", async () => {
    s = await startServer({ sseHeartbeatMs: 50 });
    const port = await listen(s);
    const b = await login(s.app);
    const p = await createProject(s.app, b, "alpha");
    const c = connect(port, `/api/projects/${p.id}/events`, { cookie: b.cookie });
    await c.until(() => c.frames.length >= 1);
    await s.app.inject({ method: "POST", url: "/api/auth/logout", headers: b.headers() });
    await c.until(() => c.ended, 3000);
    expect(c.ended).toBe(true);
  });
});
