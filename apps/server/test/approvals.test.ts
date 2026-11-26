import { afterEach, describe, expect, it } from "vitest";
import { argsHash, canonicalJson } from "../src/approvals/service";
import { createProject, login, servicePrincipal, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const req = (over: Record<string, unknown> = {}) => ({
  action: "github.merge",
  target: "github:imodar/aiCommander#12",
  args: { method: "merge", sha: "a".repeat(40) },
  revision: "a".repeat(40),
  risk: "high",
  reason: "Merge the reviewed PR",
  ...over,
});

async function setup() {
  s = await startServer({
    principals: (t) => [
      servicePrincipal(t, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" }),
      servicePrincipal(t, "reader", { projects: "*", scopes: ["read"], kind: "agent" }),
      servicePrincipal(t, "other", { projects: "*", scopes: ["read", "write"], kind: "agent" }),
    ],
  });
  const b = await login(s.app);
  const p = await createProject(s.app, b, "alpha");
  const bearer = (name: string) => ({ authorization: `Bearer ${s!.tokens[name]}`, "content-type": "application/json" });
  const base = `/api/projects/${p.id}/approvals`;
  return { b, p, bearer, base, s: s! };
}

describe("canonical arguments", () => {
  it("hashes equal content equally regardless of key order, and refuses non-JSON values", () => {
    expect(argsHash({ b: 1, a: { d: [1, 2], c: "x" } })).toBe(argsHash({ a: { c: "x", d: [1, 2] }, b: 1 }));
    expect(argsHash({ a: 1 })).not.toBe(argsHash({ a: "1" }));
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
  });
});

describe("approvals", () => {
  it("runs request, owner decision bound to the shown hash, one-time consumption and result", async () => {
    const { b, bearer, base, s, p } = await setup();
    const created = await s.app.inject({ method: "POST", url: base, headers: bearer("bridge"), payload: req() });
    expect(created.statusCode, created.body).toBe(201);
    const a = created.json();
    expect(a.state).toBe("pending");
    expect(a.requestedBy).toMatchObject({ kind: "agent", id: "bridge" });

    const summary = await s.app.inject({ url: "/api/approvals/summary", headers: { cookie: b.cookie } });
    expect(summary.json().data).toEqual({ pending: 1, byProject: { [p.id]: 1 } });

    // Not usable before a decision; agents cannot decide; the owner must echo the exact hash.
    const consumeBody = { action: a.action, target: a.target, argsHash: a.argsHash, revision: a.revision };
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("bridge"), payload: consumeBody })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/decision`, headers: bearer("bridge"), payload: { decision: "approve", argsHash: a.argsHash } })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/decision`, headers: b.headers(), payload: { decision: "approve", argsHash: "0".repeat(64) } })).statusCode).toBe(409);
    const ok = await s.app.inject({ method: "POST", url: `${base}/${a.id}/decision`, headers: b.headers(), payload: { decision: "approve", argsHash: a.argsHash, note: "fine" } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ state: "approved", decidedBy: { kind: "owner" } });

    // Another agent, different arguments, a different action: all refused, approval stays usable.
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("other"), payload: consumeBody })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("bridge"), payload: { ...consumeBody, argsHash: "1".repeat(64) } })).statusCode).toBe(409);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("bridge"), payload: { ...consumeBody, action: "github.close" } })).statusCode).toBe(409);
    expect((await s.app.inject({ url: `${base}/${a.id}`, headers: { cookie: b.cookie } })).json().data.state).toBe("approved");

    const used = await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("bridge"), payload: consumeBody });
    expect(used.statusCode, used.body).toBe(200);
    expect(used.json().operationId).toMatch(/^op_/);
    // Replay is refused.
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("bridge"), payload: consumeBody })).statusCode).toBe(409);
    // The operation intent is recorded and unresolved until the executor reports.
    expect((await s.store.unresolvedOperations(p.id as never)).map((o) => o.intent.payload.idempotencyKey)).toEqual([`approval:${a.id}`]);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/result`, headers: bearer("other"), payload: { outcome: "succeeded" } })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/result`, headers: bearer("bridge"), payload: { outcome: "succeeded" } })).statusCode).toBe(200);
    expect(await s.store.unresolvedOperations(p.id as never)).toEqual([]);
    expect((await s.app.inject({ method: "POST", url: `${base}/${a.id}/result`, headers: bearer("bridge"), payload: { outcome: "failed" } })).statusCode).toBe(409);
  });

  it("expires, invalidates on a changed revision, and rejects", async () => {
    const { b, bearer, base, s } = await setup();
    const mk = async (over = {}) => (await s.app.inject({ method: "POST", url: base, headers: bearer("bridge"), payload: req(over) })).json();
    const approve = (a: { id: string; argsHash: string }) => s.app.inject({ method: "POST", url: `${base}/${a.id}/decision`, headers: b.headers(), payload: { decision: "approve", argsHash: a.argsHash } });

    const short = await mk({ expiresInMinutes: 5 });
    s.clock.t += 6 * 60_000;
    expect((await s.app.inject({ url: `${base}/${short.id}`, headers: { cookie: b.cookie } })).json().data.state).toBe("expired");
    expect((await approve(short)).statusCode).toBe(409);

    const rev = await mk();
    expect((await approve(rev)).statusCode).toBe(200);
    const moved = await s.app.inject({ method: "POST", url: `${base}/${rev.id}/consume`, headers: bearer("bridge"), payload: { action: rev.action, target: rev.target, argsHash: rev.argsHash, revision: "b".repeat(40) } });
    expect(moved.statusCode).toBe(409);
    const after = (await s.app.inject({ url: `${base}/${rev.id}`, headers: { cookie: b.cookie } })).json().data;
    expect(after.state).toBe("invalidated");
    expect(after.invalidatedReason).toContain("revision changed");

    const rej = await mk();
    const r = await s.app.inject({ method: "POST", url: `${base}/${rej.id}/decision`, headers: b.headers(), payload: { decision: "reject", argsHash: rej.argsHash } });
    expect(r.json().state).toBe("rejected");
    expect((await approve(rej)).statusCode).toBe(409);
  });

  it("enforces scopes, project isolation and input limits", async () => {
    const { b, bearer, base, s } = await setup();
    expect((await s.app.inject({ method: "POST", url: base, headers: bearer("reader"), payload: req() })).statusCode).toBe(403);
    expect((await s.app.inject({ method: "POST", url: base, headers: bearer("bridge"), payload: req({ action: "Bad Action" }) })).statusCode).toBe(400);
    expect((await s.app.inject({ method: "POST", url: base, headers: bearer("bridge"), payload: req({ args: { blob: "x".repeat(20_000) } }) })).statusCode).toBe(413);
    expect((await s.app.inject({ url: `${base}/apr_${"0".repeat(24)}`, headers: { cookie: b.cookie } })).statusCode).toBe(404);
    expect((await s.app.inject({ url: `${base}/not-an-id`, headers: { cookie: b.cookie } })).statusCode).toBe(400);

    // A token scoped to another project cannot see this one.
    const s2 = await startServer({ principals: (t) => [servicePrincipal(t, "scoped", { projects: ["prj_01M8BSF1XVCTMQE4HH999H52S2"], scopes: ["read", "write"], kind: "agent" })] });
    try {
      const b2 = await login(s2.app);
      const p2 = await createProject(s2.app, b2, "beta");
      const r = await s2.app.inject({ url: `/api/projects/${p2.id}/approvals`, headers: { authorization: `Bearer ${s2.tokens.scoped}` } });
      expect(r.statusCode).toBe(404);
      expect((await s2.app.inject({ url: "/api/approvals/summary", headers: { authorization: `Bearer ${s2.tokens.scoped}` } })).json().data.pending).toBe(0);
    } finally {
      await s2.close();
    }
  });

  it("refuses consumption while the project is paused (dispatch rule) and keeps the approval", async () => {
    const { b, bearer, base, s, p } = await setup();
    const a = (await s.app.inject({ method: "POST", url: base, headers: bearer("bridge"), payload: req({ revision: undefined }) })).json();
    await s.app.inject({ method: "POST", url: `${base}/${a.id}/decision`, headers: b.headers(), payload: { decision: "approve", argsHash: a.argsHash } });
    await s.store.updateProject(p.id as never, { status: "paused" } as never, { kind: "owner", id: "owner" });
    const r = await s.app.inject({ method: "POST", url: `${base}/${a.id}/consume`, headers: bearer("bridge"), payload: { action: a.action, target: a.target, argsHash: a.argsHash } });
    expect(r.statusCode).toBe(409);
    expect((await s.app.inject({ url: `${base}/${a.id}`, headers: { cookie: b.cookie } })).json().data.state).toBe("approved");
  });
});
