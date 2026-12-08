import { afterEach, describe, expect, it } from "vitest";
import { createProject, login, servicePrincipal, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const TOKENS: Record<string, string> = { ghp_tokenForAlphaAccount123456: "alpha-bot", ghp_tokenForBetaAccount1234567: "beta-bot" };
const HEAD = "e".repeat(40);

/** A fake GitHub that knows which token called which path. Any repo exists for any token. */
function fakeGitHub() {
  const calls: Array<{ who: string; method: string; path: string }> = [];
  const fetchFn: typeof globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const auth = new Headers(init.headers).get("authorization") ?? "";
    const who = TOKENS[auth.replace(/^(Bearer|token) /, "")];
    const method = init.method ?? "GET";
    const j = (status: number, b: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers });
    if (!who) return j(401, { message: "Bad credentials" });
    calls.push({ who, method, path: u.pathname });
    if (u.pathname === "/user") return j(200, { login: who }, { "x-oauth-scopes": "repo" });
    if (u.pathname === "/user/repos") return j(200, [{ full_name: `${who}/own-repo`, default_branch: "main", html_url: `https://github.com/${who}/own-repo` }]);
    const pr = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(u.pathname);
    if (method === "GET" && pr) return j(200, { state: "open", merged: false, head: { sha: HEAD, ref: "feat/x" }, base: { ref: "main" }, html_url: `https://github.com/${pr[1]}/${pr[2]}/pull/${pr[3]}` });
    if (method === "PUT" && u.pathname.endsWith("/merge")) return j(200, { sha: "f".repeat(40), merged: true });
    const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(u.pathname);
    if (repo) return j(200, { full_name: `${repo[1]}/${repo[2]}`, default_branch: "main", html_url: `https://github.com/${repo[1]}/${repo[2]}` });
    if (/\/pulls$/.test(u.pathname)) return j(200, []);
    return j(404, { message: "Not Found" });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch: fetchFn };
}

async function setup() {
  const gh = fakeGitHub();
  s = await startServer({ secrets: true, fetch: gh.fetch, config: { githubWrites: true }, principals: (t) => [servicePrincipal(t, "agent", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
  const b = await login(s.app);
  const addAccount = async (label: string, secret: string) => {
    const r = await s!.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "github-token", label, secret } });
    expect(r.statusCode).toBe(201);
    return r.json().data?.id ?? r.json().id;
  };
  const alpha = await addAccount("Alpha", "ghp_tokenForAlphaAccount123456");
  const beta = await addAccount("Beta", "ghp_tokenForBetaAccount1234567");
  const p1 = (await createProject(s.app, b, "one", [{ kind: "git", uri: "https://github.com/legacy/source.git", readOnly: true }])).id as string;
  const p2 = (await createProject(s.app, b, "two")).id as string;
  const bind = (pid: string, payload: Record<string, unknown>, headers = b.headers()) => s!.app.inject({ method: "PUT", url: `/api/projects/${pid}/github/binding`, headers, payload });
  const view = (pid: string) => s!.app.inject({ url: `/api/projects/${pid}/github`, headers: { cookie: b.cookie } });
  return { gh, b, alpha, beta, p1, p2, bind, view };
}

describe("per-project GitHub binding", () => {
  it("each project reads its own repository with its own account, at the same time", async () => {
    const t = await setup();
    const before = (await s!.app.inject({ url: `/api/projects/${t.p1}/github/binding`, headers: { cookie: t.b.cookie } })).json().data;
    expect(before).toMatchObject({ binding: null, effective: { repo: "legacy/source", from: "git-source" }, gitSourceRepos: ["legacy/source"] });

    expect((await t.bind(t.p1, { repo: "org-a/app", accountId: t.alpha })).statusCode).toBe(200);
    const r2 = await t.bind(t.p2, { repo: "org-b/site", accountId: t.beta });
    expect(r2.json().data.effective).toEqual({ repo: "org-b/site", from: "binding", account: { id: t.beta, label: "Beta", missing: false } });

    t.gh.calls.length = 0;
    const [v1, v2] = await Promise.all([t.view(t.p1), t.view(t.p2)]);
    expect(v1.json().data.repo.fullName).toBe("org-a/app");
    expect(v2.json().data.repo.fullName).toBe("org-b/site");
    const by = (who: string) => new Set(t.gh.calls.filter((c) => c.who === who).map((c) => c.path.split("/").slice(2, 4).join("/")));
    expect(by("alpha-bot")).toEqual(new Set(["org-a/app"]));
    expect(by("beta-bot")).toEqual(new Set(["org-b/site"]));

    // Account-wide views can pick an account.
    const repos = (await s!.app.inject({ url: `/api/github/repos?account=${t.beta}`, headers: { cookie: t.b.cookie } })).json();
    expect(repos.data.map((r: { fullName: string }) => r.fullName)).toEqual(["beta-bot/own-repo"]);
  });

  it("approvals and writes follow the binding: repo checked on request and again at execution", async () => {
    const t = await setup();
    await t.bind(t.p1, { repo: "org-a/app", accountId: t.beta });
    const req = (target: string) =>
      s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals`, headers: t.b.headers(), payload: { action: "github.pr.merge", target, args: { method: "squash" }, revision: HEAD, risk: "high", reason: "t" } });
    expect((await req("github:legacy/source#3")).statusCode).toBe(400); // the git source no longer counts once bound
    const a = (await req("github:org-a/app#3")).json();
    await s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals/${a.id}/decision`, headers: t.b.headers(), payload: { decision: "approve", argsHash: a.argsHash } });

    // Rebinding to another repo after approval voids it: execution refuses and writes nothing.
    await t.bind(t.p1, { repo: "org-a/other", accountId: t.beta });
    t.gh.calls.length = 0;
    const refused = await s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals/${a.id}/execute`, headers: t.b.headers(), payload: {} });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toContain("invalidated");
    expect(t.gh.calls.filter((c) => c.method !== "GET")).toEqual([]);

    // Binding back does not revive it. An approval given for one identity is never used as another:
    // the same repo under a different account voids the open ones too.
    await t.bind(t.p1, { repo: "org-a/app", accountId: t.beta });
    expect((await s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals/${a.id}/execute`, headers: t.b.headers(), payload: {} })).statusCode).toBe(409);
    const approve = async () => {
      const x = (await req("github:org-a/app#3")).json();
      await s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals/${x.id}/decision`, headers: t.b.headers(), payload: { decision: "approve", argsHash: x.argsHash } });
      return x;
    };
    const forBeta = await approve();
    await t.bind(t.p1, { repo: "org-a/app", accountId: t.alpha });
    const asOther = await s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals/${forBeta.id}/execute`, headers: t.b.headers(), payload: {} });
    expect(asOther.statusCode).toBe(409);
    expect(t.gh.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(JSON.stringify(await s!.ctx.security.all())).toContain("1 open GitHub approval(s) invalidated");

    // Saving the same binding again changes nothing, so an open approval stays usable.
    await t.bind(t.p1, { repo: "org-a/app", accountId: t.beta });
    const fresh = await approve();
    await t.bind(t.p1, { repo: "org-a/app", accountId: t.beta });
    const ok = (await s!.app.inject({ method: "POST", url: `/api/projects/${t.p1}/approvals/${fresh.id}/execute`, headers: t.b.headers(), payload: {} })).json();
    expect(ok.outcome).toBe("succeeded");
    expect(ok.detail).toMatch(/as Beta/);
    expect(t.gh.calls.filter((c) => c.method === "PUT")).toEqual([{ who: "beta-bot", method: "PUT", path: "/repos/org-a/app/pulls/3/merge" }]);
  });

  it("fails closed when the bound account is removed, and only the owner changes a binding", async () => {
    const t = await setup();
    await t.bind(t.p2, { repo: "org-b/site", accountId: t.beta });
    expect((await s!.app.inject({ method: "DELETE", url: `/api/accounts/${t.beta}`, headers: t.b.headers() })).statusCode).toBeLessThan(300);
    t.gh.calls.length = 0;
    const v = (await t.view(t.p2)).json();
    expect(v.capability).toBe("disabled");
    expect(v.errors[0].message).toMatch(/removed/);
    expect(t.gh.calls).toEqual([]); // never falls back to the other account

    expect((await t.bind(t.p2, { repo: "org-b/site", accountId: "acc_0000000000000000" })).statusCode).toBe(400);
    expect((await t.bind(t.p2, { repo: "not a repo" })).statusCode).toBe(400);
    const agent = { authorization: `Bearer ${s!.tokens.agent}`, "content-type": "application/json" };
    expect((await t.bind(t.p2, { repo: "org-b/site" }, agent)).statusCode).toBe(403);
    expect((await s!.app.inject({ url: `/api/projects/${t.p2}/github/binding`, headers: agent })).statusCode).toBe(200);

    expect((await s!.app.inject({ method: "DELETE", url: `/api/projects/${t.p2}/github/binding`, headers: t.b.headers() })).json().data).toMatchObject({ binding: null, effective: null });
    const audit = await s!.ctx.security.all();
    expect(audit.filter((e) => e.type === "github.binding_changed").map((e) => e.detail)).toEqual(["org-b/site via " + t.beta, "binding removed"]);
  });
});

import { githubRepoFromUrl } from "../src/github/bindings";
import { looksThrowaway } from "../src/direct/service";

describe("repository from a work folder's origin", () => {
  it("reads owner/name from github.com remotes only", () => {
    expect(githubRepoFromUrl("git@github.com:imodar/plusINTRANET.git")).toBe("imodar/plusINTRANET");
    expect(githubRepoFromUrl("https://github.com/imodar/plusINTRANET")).toBe("imodar/plusINTRANET");
    expect(githubRepoFromUrl("https://x-access-token:abc@github.com/imodar/plusINTRANET.git")).toBe("imodar/plusINTRANET");
    expect(githubRepoFromUrl("ssh://git@github.com/imodar/aiCommander.git")).toBe("imodar/aiCommander");
    expect(githubRepoFromUrl("https://gitlab.com/a/b.git")).toBeNull();
    expect(githubRepoFromUrl("")).toBeNull();
  });
  it("treats run-stamped containers as throwaway", () => {
    expect(looksThrowaway("pi-ci-10-1795809389-pg")).toBe(true);
    expect(looksThrowaway("lane1")).toBe(false);
    expect(looksThrowaway("glm1")).toBe(false);
  });
});

describe("project GitHub 404 explains itself", () => {
  /** A GitHub where no repository is visible: /user answers per token, /users/<owner> knows only "imodar". */
  async function hidden(secret: string, scopes: string | null, source = "imodar/aiCommander") {
    const fetchFn: typeof globalThis.fetch = (async (url: string) => {
      const u = new URL(url);
      const j = (status: number, b: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers });
      if (u.pathname === "/user") return j(200, { login: "modar-bot" }, scopes === null ? {} : { "x-oauth-scopes": scopes });
      if (u.pathname === "/users/imodar") return j(200, { login: "imodar" });
      return j(404, { message: "Not Found" });
    }) as unknown as typeof globalThis.fetch;
    s = await startServer({ secrets: true, fetch: fetchFn });
    const b = await login(s.app);
    const add = await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "github-token", label: "Main", secret } });
    expect(add.statusCode).toBe(201);
    const pid = (await createProject(s.app, b, "p")).id as string;
    const src = (await createProject(s.app, b, "src", [{ kind: "git", uri: `https://github.com/${source}.git`, readOnly: true }])).id as string;
    return { b, pid, src };
  }

  it("names the repository, its origin, the account, the login and the fine-grained hint", async () => {
    const { b, src } = await hidden("github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz", null);
    const r = await s!.app.inject({ url: `/api/projects/${src}/github`, headers: { cookie: b.cookie } });
    expect(r.statusCode).toBe(404);
    const msg: string = r.json().error.message;
    expect(msg).toContain("imodar/aiCommander");
    expect(msg).toContain("taken from the project's git source");
    expect(msg).toContain('account "server default: Main" (GitHub login modar-bot)');
    expect(msg).toContain("fine-grained token");
    expect(msg).toContain("Repository access");
    expect(msg).not.toContain("github_pat_");
  });

  it("classic token without repo scope, and an owner that does not exist", async () => {
    const { b, pid, src } = await hidden("ghp_classicTokenWithoutRepo12345", "admin:org, workflow");
    let msg: string = (await s!.app.inject({ url: `/api/projects/${src}/github`, headers: { cookie: b.cookie } })).json().error.message;
    expect(msg).toContain("classic token, scopes: admin:org, workflow");
    expect(msg).toContain('no "repo" scope');
    msg = (await s!.app.inject({ method: "PUT", url: `/api/projects/${pid}/github/binding`, headers: b.headers(), payload: { repo: "nobody-here/app", accountId: null } })).json().error.message;
    expect(msg).toContain('no GitHub user or organization named "nobody-here"');
  });

  it("the setup screen refuses a repository the chosen account cannot see, and says why", async () => {
    const { b, pid } = await hidden("github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz", null);
    const r = await s!.app.inject({ method: "PUT", url: `/api/projects/${pid}/github/binding`, headers: b.headers(), payload: { repo: "imodar/aiCommander", accountId: null } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/^Not saved\. GitHub answered 404 for imodar\/aiCommander .*server default: Main.*Repository access/);
    expect((await s!.app.inject({ url: `/api/projects/${pid}/github/binding`, headers: { cookie: b.cookie } })).json().data.binding).toBeNull();
  });
});
