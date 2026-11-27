import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProject, login, servicePrincipal, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

/** A fake GitHub for one repo with PR #12; records every call. */
function fakeGitHub() {
  const st = { head: A, writes: [] as Array<{ method: string; path: string; body: unknown }>, mergeStatus: 200 as number | "throw" };
  const fetchFn: typeof globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") st.writes.push({ method, path: u.pathname, body });
    const j = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (method === "GET" && u.pathname === "/repos/imodar/aiCommander/pulls/12") return j(200, { state: "open", merged: false, head: { sha: st.head, ref: "feat/x" }, base: { ref: "main" }, html_url: "https://github.com/imodar/aiCommander/pull/12" });
    if (method === "GET" && u.pathname === "/repos/imodar/aiCommander/branches/feat/new") return j(200, { commit: { sha: C } });
    if (method === "PUT" && u.pathname.endsWith("/pulls/12/merge")) {
      if (st.mergeStatus === "throw") throw new TypeError("fetch failed");
      return st.mergeStatus === 200 ? j(200, { sha: "d".repeat(40), merged: true }) : j(st.mergeStatus, { message: "At least 1 approving review is required by reviewers with write access." });
    }
    if (method === "POST" && u.pathname.endsWith("/issues/12/comments")) return j(201, { html_url: "https://github.com/imodar/aiCommander/pull/12#issuecomment-1" });
    if (method === "POST" && u.pathname === "/repos/imodar/aiCommander/pulls") return j(201, { html_url: "https://github.com/imodar/aiCommander/pull/13" });
    return j(404, { message: "Not Found" });
  }) as unknown as typeof globalThis.fetch;
  return { st, fetch: fetchFn };
}

async function setup(writes = true) {
  const d = await mkdtemp(path.join(os.tmpdir(), "aic-ghw-"));
  dirs.push(d);
  const tokenFile = path.join(d, "token");
  await writeFile(tokenFile, "ghp_serverTokenValue123\n", { mode: 0o600 });
  const gh = fakeGitHub();
  s = await startServer({
    fetch: gh.fetch,
    config: { githubWrites: writes, github: { mode: "token", tokenFile, apiUrl: "https://api.github.com" } },
    principals: (t) => [servicePrincipal(t, "agent", { projects: "*", scopes: ["read", "write"], kind: "agent" }), servicePrincipal(t, "other", { projects: "*", scopes: ["read", "write"], kind: "agent" })],
  });
  const b = await login(s.app);
  const project = await createProject(s.app, b, "aic", [{ kind: "git", uri: "https://github.com/imodar/aiCommander.git", readOnly: true }]);
  const pid = project.id as string;
  const request = (payload: Record<string, unknown>, headers: Record<string, string> = b.headers()) => s!.app.inject({ method: "POST", url: `/api/projects/${pid}/approvals`, headers, payload: { risk: "high", reason: "test", ...payload } });
  const approve = async (a: { id: string; argsHash: string }) => (await s!.app.inject({ method: "POST", url: `/api/projects/${pid}/approvals/${a.id}/decision`, headers: b.headers(), payload: { decision: "approve", argsHash: a.argsHash } })).json();
  const execute = (id: string, headers: Record<string, string> = b.headers()) => s!.app.inject({ method: "POST", url: `/api/projects/${pid}/approvals/${id}/execute`, headers, payload: {} });
  const agent = (name: string) => ({ authorization: `Bearer ${s!.tokens[name]}`, "content-type": "application/json" });
  return { gh, b, pid, request, approve, execute, agent };
}

describe("GitHub writes through approvals", () => {
  it("validates requests against the project's repository", async () => {
    const t = await setup();
    const merge = { action: "github.pr.merge", target: "github:imodar/aiCommander#12", args: { method: "squash" }, revision: A };
    expect((await t.request({ ...merge, target: "github:someone/else#12" })).statusCode).toBe(400);
    expect((await t.request({ ...merge, revision: undefined })).statusCode).toBe(400);
    expect((await t.request({ ...merge, args: { method: "force" } })).statusCode).toBe(400);
    expect((await t.request({ action: "github.pr.delete", target: "github:imodar/aiCommander#12", args: {} })).statusCode).toBe(400);
    expect((await t.request({ action: "github.pr.create", target: "github:imodar/aiCommander", args: { title: "x", head: "main", base: "main" }, revision: C })).statusCode).toBe(400);
    expect((await t.request(merge)).statusCode).toBe(201);
  });

  it("merges exactly the approved head once, and never through the generic consume", async () => {
    const t = await setup();
    const a = (await t.request({ action: "github.pr.merge", target: "github:imodar/aiCommander#12", args: { method: "squash" }, revision: A }, t.agent("agent"))).json();
    // Not approved yet: nothing runs.
    expect((await t.execute(a.id)).statusCode).toBe(409);
    await t.approve(a);
    expect((await s!.app.inject({ method: "POST", url: `/api/projects/${t.pid}/approvals/${a.id}/consume`, headers: t.agent("agent"), payload: { action: a.action, target: a.target, argsHash: a.argsHash, revision: A } })).statusCode).toBe(409);
    // Another agent cannot run someone else's approval.
    expect((await t.execute(a.id, t.agent("other"))).statusCode).toBe(403);
    const r = await t.execute(a.id, t.agent("agent"));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ outcome: "succeeded", approval: { state: "consumed", outcome: "succeeded" } });
    expect(t.gh.st.writes).toEqual([{ method: "PUT", path: "/repos/imodar/aiCommander/pulls/12/merge", body: { sha: A, merge_method: "squash" } }]);
    expect((await t.execute(a.id, t.agent("agent"))).statusCode).toBe(409);
    expect(t.gh.st.writes).toHaveLength(1);
  });

  it("invalidates the approval when the head moved, and writes nothing", async () => {
    const t = await setup();
    const a = (await t.request({ action: "github.pr.merge", target: "github:imodar/aiCommander#12", args: { method: "merge" }, revision: A })).json();
    await t.approve(a);
    t.gh.st.head = B;
    const r = await t.execute(a.id);
    expect(r.statusCode).toBe(409);
    expect(t.gh.st.writes).toEqual([]);
    const after = (await s!.app.inject({ url: `/api/projects/${t.pid}/approvals/${a.id}`, headers: { cookie: t.b.cookie } })).json().data;
    expect(after.state).toBe("invalidated");
  });

  it("records GitHub's refusal as failed and a lost answer as unknown, never retried", async () => {
    const t = await setup();
    const mk = async () => {
      const a = (await t.request({ action: "github.pr.merge", target: "github:imodar/aiCommander#12", args: { method: "merge" }, revision: A })).json();
      await t.approve(a);
      return a;
    };
    t.gh.st.mergeStatus = 405;
    const refused = (await t.execute((await mk()).id)).json();
    expect(refused).toMatchObject({ outcome: "failed", approval: { outcome: "failed" } });
    expect(refused.detail).toContain("approving review is required");
    t.gh.st.mergeStatus = "throw";
    const lost = await mk();
    expect((await t.execute(lost.id)).json()).toMatchObject({ outcome: "unknown" });
    expect((await t.execute(lost.id)).statusCode).toBe(409);
  });

  it("posts an approved comment and opens an approved pull request at the approved branch head", async () => {
    const t = await setup();
    const c = (await t.request({ action: "github.pr.comment", target: "github:imodar/aiCommander#12", args: { body: "Looks good." } })).json();
    await t.approve(c);
    expect((await t.execute(c.id)).json()).toMatchObject({ outcome: "succeeded", url: "https://github.com/imodar/aiCommander/pull/12#issuecomment-1" });
    const pr = (await t.request({ action: "github.pr.create", target: "github:imodar/aiCommander", args: { title: "New", head: "feat/new", base: "main" }, revision: C })).json();
    await t.approve(pr);
    expect((await t.execute(pr.id)).json()).toMatchObject({ outcome: "succeeded", url: "https://github.com/imodar/aiCommander/pull/13" });
    expect(t.gh.st.writes.map((w) => `${w.method} ${w.path}`)).toEqual(["POST /repos/imodar/aiCommander/issues/12/comments", "POST /repos/imodar/aiCommander/pulls"]);
  });

  it("refuses every write while AICOMMANDER_GITHUB_WRITES is off", async () => {
    const t = await setup(false);
    const a = (await t.request({ action: "github.pr.comment", target: "github:imodar/aiCommander#12", args: { body: "hi" } })).json();
    await t.approve(a);
    const r = await t.execute(a.id);
    expect(r.statusCode).toBe(409);
    expect(r.json().error.message).toContain("AICOMMANDER_GITHUB_WRITES");
    expect(t.gh.st.writes).toEqual([]);
  });
});
