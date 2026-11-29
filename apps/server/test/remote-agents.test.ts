import { afterEach, describe, expect, it } from "vitest";
import { createProject, login, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** A fake GitHub: issue 93 has 55 comments (two pages), m2's account wrote the last one. */
function fakeGitHub() {
  const searches: string[] = [];
  const comment = (i: number) => ({ id: i, user: { login: i % 2 ? "imodar" : "modar-bot-2" }, created_at: new Date(Date.UTC(2026, 10, 29, 20, i)).toISOString(), body: `comment ${i}`, html_url: `https://github.com/imodar/plusINTRANET/issues/93#c${i}` });
  const all = Array.from({ length: 55 }, (_, k) => comment(k + 1));
  const fetchFn = (async (url: string) => {
    const u = new URL(url);
    const j = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (u.pathname === "/search/issues") {
      searches.push(u.searchParams.get("q") ?? "");
      return j(200, { items: [{ number: 93, title: "Owner decisions (m2)", state: "open", html_url: "https://github.com/imodar/plusINTRANET/issues/93", updated_at: "2026-11-29T21:00:00Z" }, { number: 12, title: "Old", state: "closed", html_url: "x", updated_at: "2026-11-01T00:00:00Z" }] });
    }
    if (u.pathname === "/repos/imodar/plusINTRANET/issues/93") return j(200, { number: 93, title: "Owner decisions (m2)", state: "open", comments: all.length, html_url: "https://github.com/imodar/plusINTRANET/issues/93", updated_at: "2026-11-29T21:00:00Z" });
    if (u.pathname === "/repos/imodar/plusINTRANET/issues/93/comments") {
      const per = Number(u.searchParams.get("per_page"));
      const page = Number(u.searchParams.get("page"));
      return j(200, all.slice((page - 1) * per, page * per));
    }
    if (u.pathname === "/repos/imodar/plusINTRANET") return j(200, { full_name: "imodar/plusINTRANET", default_branch: "main", html_url: "x" });
    return j(404, { message: "Not Found" });
  }) as unknown as typeof globalThis.fetch;
  return { searches, fetch: fetchFn };
}

describe("agents on other computers (through GitHub issues)", () => {
  it("shows what the agent's GitHub account writes in the project's issues, read-only", async () => {
    const gh = fakeGitHub();
    s = await startServer({ secrets: true, fetch: gh.fetch });
    const b = await login(s.app);
    const acct = await s.app.inject({ method: "POST", url: "/api/accounts", headers: b.headers(), payload: { kind: "github-token", label: "Main", secret: "ghp_tokenForMainAccount1234567" } });
    expect(acct.statusCode).toBe(201);
    const p = await createProject(s.app, b, "plus");
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/github/binding`, headers: b.headers(), payload: { repo: "imodar/plusINTRANET", accountId: acct.json().data?.id ?? acct.json().id } })).statusCode).toBe(200);

    const empty = await s.app.inject({ url: `/api/projects/${p.id}/remote-agents`, headers: { cookie: b.cookie } });
    expect(empty.json()).toEqual({ agents: [] });
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/remote-agents`, headers: b.headers(), payload: { agents: [{ name: "m2", login: "bad login!" }] } })).statusCode).toBe(400);
    expect((await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/remote-agents`, headers: b.headers(), payload: { agents: [{ name: "m2", login: "modar-bot-2" }] } })).statusCode).toBe(200);

    const v = (await s.app.inject({ url: `/api/projects/${p.id}/remote-agents`, headers: { cookie: b.cookie } })).json().agents[0];
    expect(gh.searches).toEqual(["repo:imodar/plusINTRANET is:issue involves:modar-bot-2"]);
    expect(v).toMatchObject({ name: "m2", login: "modar-bot-2", error: null, issues: [{ number: 93 }, { number: 12 }] });
    // The latest open issue's last 30 comments, across the page boundary, oldest first.
    expect(v.thread.comments.map((c: { body: string }) => c.body)).toEqual(Array.from({ length: 30 }, (_, k) => `comment ${k + 26}`));
    expect(v.lastAt).toBe(new Date(Date.UTC(2026, 10, 29, 20, 54)).toISOString());

    const one = await s.app.inject({ url: `/api/projects/${p.id}/remote-agents/m2/issues/93`, headers: { cookie: b.cookie } });
    expect(one.json().comments).toHaveLength(55);
    expect((await s.app.inject({ url: `/api/projects/${p.id}/remote-agents/nobody/issues/93`, headers: { cookie: b.cookie } })).statusCode).toBe(404);
  });
});
