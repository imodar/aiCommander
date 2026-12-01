import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { hintsFor } from "../src/servers/containers";
import { fingerprintOf, parseDockerPs } from "../src/servers/ssh-servers";
import { isRepoRemote } from "../src/workspace/code";
import { cleanRelPath, ProjectDiscovery } from "../src/workspace/discover";
import { readAgentFile } from "../src/agents/project-agents";
import { defaultExec, type Exec } from "../src/workspace/service";
import { createProject, login, startServer, type TestServer } from "./helpers";

const run = promisify(execFile);
let s: TestServer | undefined;
const cleanups: string[] = [];
afterEach(async () => {
  await s?.close();
  s = undefined;
  for (const d of cleanups.splice(0)) await rm(d, { recursive: true, force: true });
});

async function temp(prefix: string) {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(d);
  return d;
}

const KEY = Buffer.from("fake-ed25519-host-key-material-0123456789").toString("base64");
const FP = fingerprintOf(KEY);
// Labels (the last four fields) come JSON-quoted from docker's template.
const tab = (...f: string[]) => `AIC_C\t${[...f.slice(0, 5), ...f.slice(5).map((v) => (v === "<no value>" ? "" : JSON.stringify(v)))].join("\t")}`;
const ID1 = "a".repeat(64);
const ID2 = "b".repeat(64);
const ID3 = "c".repeat(64);

/** A pretend server: answers ssh -G, ssh-keyscan, ssh-keygen -F and the remote scripts Commander sends. */
function fakeSsh(calls: string[][]): Exec {
  return async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "ssh" && args[0] === "-G") return { code: 0, stdout: "user deploy\nhostname 10.0.0.5\nport 2222\n", stderr: "" };
    if (cmd === "ssh-keyscan") return { code: 0, stdout: `# 10.0.0.5:2222 SSH-2.0\n[10.0.0.5]:2222 ssh-ed25519 ${KEY}\n`, stderr: "" };
    if (cmd === "ssh-keygen" && args[0] === "-F") {
      const file = args[args.indexOf("-f") + 1]!;
      const known = await readFile(file, "utf8").catch(() => "");
      return known.includes(args[1]!) ? { code: 0, stdout: `${known}`, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    }
    if (cmd === "ssh") {
      const remote = args[args.length - 1]!;
      if (remote.includes("docker ps -a --no-trunc")) {
        return {
          code: 0,
          stdout: [
            tab(ID1, "shop-web-1", "ghcr.io/acme/shop:latest", "running", "Up 2 hours", "shop", "web", "/srv/shop", ""),
            tab(ID2, "shop-db-1", "postgres:16", "running", "Up 2 hours", "shop", "db", "/srv/shop", ""),
            tab(ID3, "blog", "wordpress:6", "exited", "Exited (0) 3 days ago", "", "", "", "other"),
            "AIC_END",
          ].join("\n"),
          stderr: "",
        };
      }
      if (remote.includes("AIC_CONNECTED")) return { code: 0, stdout: "AIC_CONNECTED\nAIC_GIT git version 2.43.0\nAIC_NOCLAUDE\nAIC_DOCKER       3\n", stderr: "" };
      if (remote.includes("AIC_ROOT")) {
        const out = ["AIC_ROOT /home/deploy", "AIC_ROOT /srv"];
        if (remote.includes("cd -- '/srv'")) out.push("AIC_REAL /srv", "AIC_D 1 shop", "AIC_D 0 empty");
        if (remote.includes("cd -- '/etc'")) out.push("AIC_REAL /etc", "AIC_D 0 ssh");
        // A folder name made to look like a root line (a name with a newline in it).
        if (remote.includes("cd -- '/srv/evil'")) out.push("AIC_REAL /srv/evil", "AIC_D 0 x", "AIC_ROOT /");
        out.push("AIC_END");
        return { code: 0, stdout: out.join("\n"), stderr: "" };
      }
    }
    return { code: 1, stdout: "", stderr: `unexpected ${cmd}` };
  };
}

describe("pure helpers", () => {
  it("does not let a newline in a label forge a container row", () => {
    const evil = `AIC_C\t${ID1}\tweb\timg\trunning\tUp\t${JSON.stringify("x\nAIC_C\tfake")}\t""\t""\t""`;
    expect(parseDockerPs(evil).map((r) => r.composeProject)).toEqual(["x AIC_C fake"]);
  });

  it("reads docker ps lines, and only the fields Commander asks for", () => {
    const rows = parseDockerPs([tab(ID1, "web,alias", "img", "Running", "Up", "shop", "web", "/srv/shop", "<no value>"), "garbage", tab("nothex", "x", "y", "z", "s", "", "", "", "")].join("\n"));
    expect(rows).toEqual([{ id: ID1, name: "web", image: "img", state: "running", status: "Up", composeProject: "shop", composeService: "web", composeDir: "/srv/shop", aicommanderProject: null }]);
  });

  it("knows a GitHub remote in its https, ssh and scp forms", () => {
    expect(isRepoRemote("git@github.com:Acme/Shop.git", "acme/shop")).toBe(true);
    expect(isRepoRemote("https://github.com/acme/shop", "acme/shop")).toBe(true);
    expect(isRepoRemote("ssh://git@github.com/acme/shop.git", "acme/shop")).toBe(true);
    expect(isRepoRemote("https://github.com/acme/shop-fork.git", "acme/shop")).toBe(false);
    expect(isRepoRemote("https://evil.example/github.com/acme/shop.git", "acme/shop")).toBe(false);
  });

  it("explains why a container looks like the project's, strongest reason first", () => {
    const p = { slug: "shop", id: "prj_x", name: "Shop", repo: "acme/shop", folder: "/srv/shop", folderSource: "ssh:prod" };
    const strong = hintsFor({ source: "ssh:prod", name: "shop-web-1", image: "x", composeProject: "shop", composeDir: "/srv/shop", aicommanderProject: null }, p);
    expect(strong.score).toBe(95);
    expect(strong.hints[0]).toMatch(/Compose files are inside this project's folder/);
    const none = hintsFor({ source: "ssh:prod", name: "blog", image: "wordpress", composeProject: null, composeDir: null, aicommanderProject: null }, p);
    expect(none).toEqual({ score: 0, hints: [] });
    // Another server's folder with the same path is not this project's folder.
    expect(hintsFor({ source: "ssh:other", name: "x", image: "y", composeProject: null, composeDir: "/srv/shop", aicommanderProject: null }, p).score).toBe(0);
  });
});

describe("SSH servers", () => {
  it("adds a server only with the host key the owner checked, shows the public key, and checks it", async () => {
    const calls: string[][] = [];
    s = await startServer({ workspaceExec: fakeSsh(calls) });
    const b = await login(s.app);
    const sshDir = path.join(s.root, "ssh");
    await mkdir(sshDir, { recursive: true });
    await writeFile(path.join(sshDir, "id_ed25519.pub"), "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample aicommander@test\n");

    let res = await s.app.inject({ method: "GET", url: "/api/servers/ssh", headers: b.headers() });
    expect(res.json()).toMatchObject({ servers: [], publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample aicommander@test" });

    res = await s.app.inject({ method: "POST", url: "/api/servers/ssh/scan", headers: b.headers(), payload: { destination: "prod" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ host: "10.0.0.5", port: 2222, known: false, keys: [{ type: "ssh-ed25519", fingerprint: FP }] });

    // A fingerprint that does not match what the server shows is refused, and nothing is trusted.
    const wrong = `SHA256:${"A".repeat(43)}`;
    res = await s.app.inject({ method: "POST", url: "/api/servers/ssh", headers: b.headers(), payload: { id: "prod", displayName: "Production", destination: "prod", trustHostKey: wrong } });
    expect(res.statusCode).toBe(409);
    expect(await readFile(path.join(sshDir, "known_hosts"), "utf8").catch(() => "")).toBe("");

    res = await s.app.inject({ method: "POST", url: "/api/servers/ssh", headers: b.headers(), payload: { id: "prod", displayName: "Production", destination: "prod", trustHostKey: FP } });
    expect(res.statusCode).toBe(201);
    expect(await readFile(path.join(sshDir, "known_hosts"), "utf8")).toBe(`[10.0.0.5]:2222 ssh-ed25519 ${KEY}\n`);
    res = await s.app.inject({ method: "POST", url: "/api/servers/ssh/scan", headers: b.headers(), payload: { destination: "prod" } });
    expect(res.json().known).toBe(true);

    res = await s.app.inject({ method: "POST", url: "/api/servers/ssh", headers: b.headers(), payload: { id: "workspace", displayName: "X", destination: "other" } });
    expect(res.statusCode).toBe(400);

    res = await s.app.inject({ method: "POST", url: "/api/servers/ssh/prod/check", headers: b.headers() });
    const check = res.json();
    expect(check.steps.map((x: { name: string; ok: boolean }) => [x.name, x.ok])).toEqual([["Connection", true], ["git", true], ["Claude Code", false], ["Docker", true]]);
    // Every ssh call is batch mode with strict host keys.
    // ...and uses the known_hosts and key Commander shows and trusts, not ssh's own ~ (taken from the passwd entry).
    for (const c of calls.filter((c) => c[0] === "ssh" && c[1] !== "-G")) {
      expect(c.join(" ")).toContain("StrictHostKeyChecking=yes");
      expect(c).toContain(`UserKnownHostsFile="${path.join(sshDir, "known_hosts")}"`);
      expect(c).toContain(`IdentityFile="${path.join(sshDir, "id_ed25519")}"`);
    }
  });

  it("browses only folders inside the allowed roots, on a server and on this machine", async () => {
    const base = await temp("aic-browse-");
    const root = path.join(base, "work");
    await mkdir(path.join(root, "shop", ".git"), { recursive: true });
    await mkdir(path.join(root, ".hidden"));
    await mkdir(path.join(root, "empty"));
    await writeFile(path.join(root, "notes.txt"), "x");
    await mkdir(path.join(base, "outside"));
    s = await startServer({ config: { workspaceRoots: [root], remoteBrowseRoots: ["~", "/srv"] }, workspaceExec: fakeSsh([]) });
    const b = await login(s.app);
    const browse = (payload: Record<string, unknown>) => s!.app.inject({ method: "POST", url: "/api/servers/browse", headers: b.headers(), payload });

    let res = await browse({ target: { kind: "local" } });
    expect(res.json()).toMatchObject({ path: null, roots: [root] });
    res = await browse({ target: { kind: "local" }, path: root });
    expect(res.json()).toMatchObject({ path: root, parent: null, entries: [{ name: "empty", git: false }, { name: "shop", git: true }], empty: false });
    res = await browse({ target: { kind: "local" }, path: path.join(root, "empty") });
    expect(res.json()).toMatchObject({ parent: root, empty: true, entries: [] });
    expect((await browse({ target: { kind: "local" }, path: path.join(base, "outside") })).statusCode).toBe(400);
    expect((await browse({ target: { kind: "local" }, path: `${root}/../outside` })).statusCode).toBe(400);

    res = await browse({ target: { kind: "ssh", destination: "prod" }, path: "/srv" });
    expect(res.json()).toMatchObject({ path: "/srv", roots: ["/home/deploy", "/srv"], entries: [{ name: "shop", git: true }, { name: "empty", git: false }] });
    expect((await browse({ target: { kind: "ssh", destination: "prod" }, path: "/etc" })).statusCode).toBe(400);
    expect((await browse({ target: { kind: "ssh", destination: "prod" }, path: "/srv/evil" })).json().roots).toEqual(["/home/deploy", "/srv"]);
  });
});

describe("project containers", () => {
  it("lists every server's containers with suggestions, and keeps links by name", async () => {
    s = await startServer({ workspaceExec: fakeSsh([]) });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "shop");
    await s.app.inject({ method: "POST", url: "/api/servers/ssh", headers: b.headers(), payload: { id: "prod", displayName: "Production", destination: "deploy@10.0.0.5" } });
    let res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "ssh", destination: "deploy@10.0.0.5", path: "/srv/shop" } } });
    expect(res.statusCode).toBe(200);

    res = await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/containers`, headers: b.headers() });
    let v = res.json();
    expect(v.sources).toEqual([{ source: "ssh:prod", kind: "ssh", displayName: "Production", ok: true, detail: "3 container(s), read with docker ps over ssh." }]);
    expect(v.containers.map((c: { name: string; score: number; linked: unknown }) => [c.name, c.score, c.linked])).toEqual([
      ["shop-db-1", 95, null],
      ["shop-web-1", 95, null],
      ["blog", 0, null],
    ]);

    res = await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/containers`, headers: b.headers(), payload: { links: [{ source: "ssh:prod", kind: "stack", name: "shop" }] } });
    v = res.json();
    expect(v.containers.filter((c: { linked: unknown }) => c.linked === "stack").map((c: { name: string }) => c.name)).toEqual(["shop-db-1", "shop-web-1"]);
    expect(v.links).toEqual([{ source: "ssh:prod", kind: "stack", name: "shop" }]);

    // The agents are told which containers belong to the project.
    const facts = await s.ctx.steering.agentContext(p.id as never);
    expect(facts.text).toContain("Compose project shop on Production");
  });
});

describe("project code on its server", () => {
  it("clones into an empty folder, pulls fast-forward only, and refuses a checkout of another repository", async () => {
    const base = await temp("aic-code-");
    const root = path.join(base, "work");
    const folder = path.join(root, "shop");
    await mkdir(folder, { recursive: true });
    // The "GitHub" repository: a local one with one commit.
    const upstream = path.join(base, "upstream");
    await mkdir(upstream);
    const git = (cwd: string, ...a: string[]) => run("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd });
    await git(upstream, "init", "-q", "-b", "main");
    await writeFile(path.join(upstream, "README.md"), "v1\n");
    await git(upstream, "add", ".");
    await git(upstream, "commit", "-q", "-m", "v1");
    // Real git on this machine; only the github.com URL is pointed at the local repository.
    const exec: Exec = (cmd, args, opts) => defaultExec(cmd, args.map((a) => a.replace("'git@github.com:acme/shop.git'", `'${upstream}'`)), { ...opts, env: { ...opts.env, GIT_CONFIG_NOSYSTEM: "1", HOME: base } });
    s = await startServer({ config: { workspaceRoots: [root] }, workspaceExec: exec });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "shop");
    const url = `/api/projects/${p.id}/workspace/code`;
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: folder } } });

    let st = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json();
    expect(st).toMatchObject({ state: "empty", repo: null, canClone: false });
    expect((await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { action: "clone" } })).statusCode).toBe(409);

    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/github/binding`, headers: b.headers(), payload: { repo: "acme/shop" } });
    st = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json();
    expect(st).toMatchObject({ state: "empty", repo: "acme/shop", canClone: true });

    let res = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { action: "clone", via: "ssh" } });
    expect(res.json()).toMatchObject({ ok: true, status: { state: "git", git: { branch: "main", changes: 0, matchesRepo: false } } });
    expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe("v1\n");
    // origin is the local stand-in, not github.com/acme/shop: Commander will not pull into it.
    expect(res.json().status.canPull).toBe(false);
    await run("git", ["remote", "set-url", "origin", "git@github.com:acme/shop.git"], { cwd: folder });
    await run("git", ["config", `url.${upstream}.insteadOf`, "git@github.com:acme/shop.git"], { cwd: folder });
    st = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json();
    expect(st).toMatchObject({ canPull: true, git: { matchesRepo: true } });

    await writeFile(path.join(upstream, "README.md"), "v2\n");
    await git(upstream, "commit", "-qam", "v2");
    res = await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { action: "pull" } });
    expect(res.json().ok).toBe(true);
    expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe("v2\n");

    // A local change blocks pull.
    await writeFile(path.join(folder, "README.md"), "edited\n");
    st = (await s.app.inject({ method: "GET", url, headers: b.headers() })).json();
    expect(st).toMatchObject({ canPull: false, git: { changes: 1 } });
    expect((await s.app.inject({ method: "POST", url, headers: b.headers(), payload: { action: "pull" } })).statusCode).toBe(409);
  });
});

describe("what is already in the project's folder", () => {
  it("reads Agent(...) tools, skills and effort from an agent file", () => {
    const f = readAgentFile(".claude/agents/orchestrator.md", "---\nname: orchestrator\ntools: Agent(architect, reviewer), Read, Grep\nmodel: opus\neffort: high\nskills:\n  - work-loop\n  - handoff\n---\nYou plan.\n");
    expect(f).toMatchObject({ name: "orchestrator", tools: ["Agent(architect, reviewer)", "Read", "Grep"], skills: ["work-loop", "handoff"], effort: "high", model: "opus" });
  });

  it("accepts only plain relative steering paths", () => {
    expect(cleanRelPath(".claude/agents/a.md")).toBe(".claude/agents/a.md");
    for (const bad of ["/etc/CLAUDE.md", "../CLAUDE.md", ".claude/../x/CLAUDE.md", ".claude/settings.json", ".env", "a//CLAUDE.md", ".claude/agents/a\nb.md", ".claude/worktrees/x/CLAUDE.md"]) expect(cleanRelPath(bad)).toBeNull();
  });

  it("scans the folder read-only, says what stays there, and imports the chosen files", async () => {
    const base = await temp("aic-disc-");
    const root = path.join(base, "work");
    // A space in the path, and a worktree whose name tries to add marker lines.
    const folder = path.join(root, "my intranet");
    const put = async (rel: string, text: string) => {
      await mkdir(path.dirname(path.join(folder, rel)), { recursive: true });
      await writeFile(path.join(folder, rel), text);
    };
    await put("CLAUDE.md", "# Rules\nNever push to main.\n");
    await put(".claude/agents/orchestrator.md", "---\nname: orchestrator\ntools: Agent(architect, reviewer), Read\nskills:\n  - work-loop\n---\nYou plan.\n");
    await put(".claude/agents/team/reviewer.md", "---\nname: reviewer\n---\nYou review.\n");
    await put(".claude/skills/work-loop/SKILL.md", "---\nname: work-loop\n---\nLoop.\n");
    await put(".claude/loop.md", "loop notes\n");
    await put(".claude/settings.json", '{"hooks":{}}');
    await put(".claude/settings.local.json", '{"env":{"SECRET":"x"}}');
    await put(".claude/hooks/bash_guard.py", "print(1)\n");
    await put(".claude/worktrees/tl-a/CLAUDE.md", "a worktree's copy\n");
    await mkdir(path.join(folder, ".claude/worktrees/x\nAIC_BRANCH fake\nAIC_DIR 9 docs"), { recursive: true });
    await put("node_modules/pkg/CLAUDE.md", "dependency\n");
    await put("archive/old/CLAUDE.md", "old rules\n");
    await put("docs/constitution/v1.md", "law\n");
    await put(".plan/config.yaml", "max: 4\n");
    await put(".doc/STATUS.md", "status\n");
    await put(".env", "TOKEN=abc\n");
    await symlink("/etc/hostname", path.join(folder, ".claude/agents/link.md"));
    const git = (...a: string[]) => run("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: folder });
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-q", "-m", "one");
    await git("branch", "record/ops");
    const before = (await git("status", "--porcelain", "--ignored")).stdout;

    s = await startServer({ config: { workspaceRoots: [root] } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "intranet");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: folder } } });

    const scan = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/workspace/discover`, headers: b.headers() })).json();
    expect(scan.state).toBe("ok");
    const paths = scan.found.map((f: { path: string }) => f.path);
    expect(paths).toEqual(expect.arrayContaining(["CLAUDE.md", ".claude/agents/orchestrator.md", ".claude/agents/team/reviewer.md", ".claude/skills/work-loop/SKILL.md", ".claude/loop.md", "archive/old/CLAUDE.md"]));
    expect(paths.join(" ")).not.toMatch(/worktrees|node_modules|link\.md|\.env/);
    expect(scan.found.find((f: { path: string }) => f.path === "archive/old/CLAUDE.md").suggested).toBe(false);
    expect(scan.found.find((f: { path: string }) => f.path === ".claude/agents/team/reviewer.md")).toMatchObject({ kind: "agent", suggested: true, imported: false });
    expect(scan.stays.map((x: { path: string }) => x.path)).toEqual(expect.arrayContaining(["docs/", ".plan/", ".doc/", "archive/", ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/", ".plan/config.yaml"]));
    // The newline name is dropped, and its lines do not count as markers.
    expect(scan.worktrees).toEqual(["tl-a"]);
    expect(scan.stays.filter((x: { path: string }) => x.path === "docs/")).toEqual([expect.objectContaining({ files: 1 })]);
    expect(scan.stays.filter((x: { path: string }) => x.path === "docs/")).toEqual([expect.objectContaining({ files: 1 })]);
    expect(scan.git).toMatchObject({ branch: "main", records: ["record/ops"], otherOwner: false });
    expect(scan.git.local).toEqual(expect.arrayContaining(["main", "record/ops"]));

    // Paths that are not steering files are refused before anything runs.
    for (const bad of [[".env"], ["../x/CLAUDE.md"], [".claude/settings.local.json"]]) {
      expect((await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/workspace/discover/import`, headers: b.headers(), payload: { paths: bad } })).statusCode).toBe(400);
    }
    const chosen = scan.found.filter((f: { suggested: boolean }) => f.suggested).map((f: { path: string }) => f.path);
    const res = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/workspace/discover/import`, headers: b.headers(), payload: { paths: [...chosen, ".claude/agents/link.md"] } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ documents: chosen.length, agents: 2, skipped: [{ path: ".claude/agents/link.md", reason: "not_regular_file" }] });
    expect(res.json().commit).toMatch(/^[0-9a-f]{40}$/);

    const agents = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/agents`, headers: b.headers() })).json().data;
    const orch = agents.agents.find((a: { name: string }) => a.name === "orchestrator");
    expect(orch).toMatchObject({ tools: ["Agent(architect, reviewer)", "Read"], skills: ["work-loop"], path: ".claude/agents/orchestrator.md" });
    const again = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/workspace/discover`, headers: b.headers() })).json();
    expect(again.lastImport.documents).toBe(chosen.length);
    expect(again.found.find((f: { path: string }) => f.path === "CLAUDE.md").imported).toBe(true);
    // The orchestrator is told where the project's own instructions are (Claude Code does not load them for it).
    expect((await s.ctx.steering.agentContext(p.id as never)).text).toContain("The project's own instructions are in CLAUDE.md at the root of the work folder");
    // Nothing in the folder changed.
    expect((await git("status", "--porcelain", "--ignored")).stdout).toBe(before);

    // The owner edits an agent, adds one and deletes another in the folder: Commander's copy follows by itself.
    const discovery = new ProjectDiscovery(s.ctx.workspace, s.ctx.brain);
    const project = (await s.ctx.store.getProject(p.id as never))!;
    const actor = { kind: "service" as const, id: "steering-sync" };
    expect(await discovery.sync(project, actor)).toBeNull();
    await put(".claude/agents/orchestrator.md", "---\nname: orchestrator\ntools: Agent(architect, reviewer), Read\nskills:\n  - work-loop\n---\nYou PLAN.\n");
    await put(".claude/agents/architect.md", "---\nname: architect\n---\nYou design.\n");
    await rm(path.join(folder, ".claude/agents/team/reviewer.md"));
    const synced = await discovery.sync(project, actor);
    expect(synced).toMatchObject({ added: [".claude/agents/architect.md"], changed: [".claude/agents/orchestrator.md"], removed: [".claude/agents/team/reviewer.md"], agents: 2 });
    const names = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/agents`, headers: b.headers() })).json().data.agents.map((a: { name: string }) => a.name).sort();
    expect(names).toEqual(["architect", "orchestrator"]);
    const index = await s.ctx.brain.getIndex(p.id as never);
    const orchDoc = index!.documents.find((d) => d.path === ".claude/agents/orchestrator.md")!;
    expect((await s.ctx.brain.getDocument(p.id as never, orchDoc.id))!.markdown).toContain("You PLAN.");
    // An archived copy the owner never ticked is not added; with nothing new, nothing is imported again.
    expect(index!.documents.some((d) => d.path === "archive/old/CLAUDE.md")).toBe(false);
    expect(await discovery.sync(project, actor)).toBeNull();
    // The Brain page's Re-import works for a project that has a work folder and no import source.
    const re = await s.app.inject({ method: "POST", url: `/api/projects/${p.id}/brain/import`, headers: b.headers(), payload: {} });
    expect(re.statusCode).toBe(201);
    expect(re.json().documents.map((d: { path: string }) => d.path)).toContain(".claude/agents/architect.md");
  });

  it.runIf(process.getuid?.() === 0)("reads a checkout owned by another user without running its filters, and offers no pull", async () => {
    const base = await temp("aic-own-");
    const root = path.join(base, "work");
    const folder = path.join(root, "theirs");
    await mkdir(folder, { recursive: true });
    const git = (...a: string[]) => run("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: folder });
    await git("init", "-q", "-b", "main");
    await writeFile(path.join(folder, "a.txt"), "1\n");
    await writeFile(path.join(folder, "CLAUDE.md"), "rules\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "one");
    const marker = path.join(base, "filter-ran");
    await git("config", "filter.x.clean", `touch ${marker}; cat`);
    await writeFile(path.join(folder, ".gitattributes"), "* filter=x\n");
    await run("chown", ["-R", "65534:65534", folder]);
    s = await startServer({ config: { workspaceRoots: [root] } });
    const b = await login(s.app);
    const p = await createProject(s.app, b, "theirs");
    await s.app.inject({ method: "PUT", url: `/api/projects/${p.id}/workspace`, headers: b.headers(), payload: { location: { kind: "local", path: folder } } });
    const st = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/workspace/code`, headers: b.headers() })).json();
    expect(st).toMatchObject({ state: "git", canPull: false, git: { branch: "main", otherOwner: true } });
    const d = (await s.app.inject({ method: "GET", url: `/api/projects/${p.id}/workspace/discover`, headers: b.headers() })).json();
    expect(d.git).toMatchObject({ branch: "main", otherOwner: true });
    await expect(readFile(marker)).rejects.toThrow();
  });
});
