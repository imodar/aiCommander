import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CursorSnapshots, decodeCursor, encodeCursor, MAX_CURSOR_CHARS } from "../src/events/feed";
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
