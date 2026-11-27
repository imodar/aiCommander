import http from "node:http";
import type { AddressInfo } from "node:net";
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CommanderStore } from "@aicommander/filestore";
import { afterEach, describe, expect, it } from "vitest";
import { EndpointService } from "../src/ops/endpoints";
import { applyPendingRestore, RecoveryService } from "../src/ops/recovery";
import { registerOps } from "../src/ops/routes";
import { readinessAlerts, WritePause } from "../src/ops/security";
import { createProject, login, openSession, ORIGIN, servicePrincipal, startServer, type TestServer } from "./helpers";

let s: TestServer | null = null;
const servers: http.Server[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const srv of servers.splice(0)) await new Promise((r) => srv.close(r));
});

let recovery!: RecoveryService;
let endpoints!: EndpointService;

async function start(opts: { principals?: (tokens: Record<string, string>) => unknown[] } = {}) {
  s = await startServer({
    ...(opts.principals ? { principals: opts.principals } : {}),
    setup: async ({ app, ctx, store }) => {
      recovery = new RecoveryService(store, { dataRoot: ctx.config.dataRoot, backupRoot: path.join(path.dirname(ctx.config.dataRoot), "backups"), keep: 3, intervalHours: 0, allowUntrustedFilesystem: true });
      endpoints = await EndpointService.load(store);
      registerOps(app, ctx, { recovery, endpoints, infra: null });
    },
  });
  return s;
}

async function say(t: TestServer, b: Awaited<ReturnType<typeof login>>, pid: string, sid: string, text: string) {
  const r = await t.app.inject({ method: "POST", url: `/api/projects/${pid}/sessions/${sid}/messages`, headers: b.headers(), payload: { kind: "chat", content: { type: "text", text } } });
  expect(r.statusCode).toBe(201);
}

async function localHttp(handler: http.RequestListener): Promise<string> {
  const srv = http.createServer(handler);
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

describe("security & audit", () => {
  it("records sign-ins, merges them with project events, filters and pages", async () => {
    const t = await start();
    const bad = await t.app.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json", origin: ORIGIN }, payload: { username: "modar", password: "wrong" } });
    expect(bad.statusCode).toBe(401);
    const b = await login(t.app);
    const p = await createProject(t.app, b, "audit-demo");
    const ses = await openSession(t.app, b, p.id);
    await say(t, b, p.id, ses.id, "secret plan text");

    const res = await t.app.inject({ url: "/api/audit?limit=500", headers: { cookie: b.cookie } });
    expect(res.statusCode).toBe(200);
    const page = res.json().data;
    const types = page.entries.map((e: { type: string }) => e.type);
    expect(types).toEqual(expect.arrayContaining(["auth.sign_in_failed", "auth.sign_in", "project.created", "session.opened", "message.appended"]));
    // Content never reaches the audit view.
    expect(JSON.stringify(page)).not.toContain("secret plan text");
    // Newest first.
    const ats = page.entries.map((e: { at: string }) => e.at);
    expect([...ats].sort().reverse()).toEqual(ats);

    const onlySec = (await t.app.inject({ url: "/api/audit?source=security", headers: { cookie: b.cookie } })).json().data;
    expect(onlySec.entries.every((e: { source: string }) => e.source === "security")).toBe(true);
    const auth = (await t.app.inject({ url: "/api/audit?type=auth", headers: { cookie: b.cookie } })).json().data;
    expect(auth.entries.length).toBeGreaterThan(0);
    expect(auth.entries.every((e: { type: string }) => e.type.startsWith("auth."))).toBe(true);

    const first = (await t.app.inject({ url: "/api/audit?limit=2", headers: { cookie: b.cookie } })).json().data;
    expect(first.entries).toHaveLength(2);
    expect(first.nextBefore).toBeTruthy();
    const second = (await t.app.inject({ url: `/api/audit?limit=2&before=${encodeURIComponent(first.nextBefore)}`, headers: { cookie: b.cookie } })).json().data;
    expect(second.entries[0].id).not.toBe(first.entries[1].id);
    expect(second.entries[0].at <= first.entries[1].at).toBe(true);
  });

  it("raises alerts from real conditions and lists principals without digests", async () => {
    const t = await start({ principals: (tk) => [servicePrincipal(tk, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
    for (let i = 0; i < 3; i++) {
      await t.app.inject({ method: "POST", url: "/api/auth/login", headers: { "content-type": "application/json", origin: ORIGIN }, payload: { username: "x", password: "y" } });
    }
    const b = await login(t.app);
    const alerts = (await t.app.inject({ url: "/api/security/alerts", headers: { cookie: b.cookie } })).json().data;
    const ids = alerts.map((a: { id: string }) => a.id);
    expect(ids).toContain("auth.failed");
    expect(ids).toContain("backup.none");
    expect(alerts.find((a: { id: string }) => a.id === "auth.failed").severity).toBe("warning");

    const pr = (await t.app.inject({ url: "/api/security/principals", headers: { cookie: b.cookie } })).json().data;
    expect(pr.map((x: { actor: { id: string } }) => x.actor.id)).toEqual(["owner", "bridge"]);
    expect(JSON.stringify(pr)).not.toMatch(/[0-9a-f]{64}/);

    // Service tokens never see platform audit.
    const svc = await t.app.inject({ url: "/api/audit", headers: { authorization: `Bearer ${t.tokens.bridge}` } });
    expect(svc.statusCode).toBe(403);
  });
});

describe("emergency write pause", () => {
  it("refuses token writes while paused, keeps reads and owner writes, survives reload", async () => {
    const t = await start({ principals: (tk) => [servicePrincipal(tk, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
    const b = await login(t.app);
    const p = await createProject(t.app, b, "pause-demo");
    const ses = await openSession(t.app, b, p.id);
    const agentWrite = () =>
      t.app.inject({ method: "POST", url: `/api/projects/${p.id}/sessions/${ses.id}/messages`, headers: { authorization: `Bearer ${t.tokens.bridge}`, "content-type": "application/json" }, payload: { kind: "chat", content: { type: "text", text: "hi" } } });
    expect((await agentWrite()).statusCode).toBe(201);

    const set = await t.app.inject({ method: "POST", url: "/api/recovery/write-pause", headers: b.headers(), payload: { paused: true, reason: "drill" } });
    expect(set.statusCode).toBe(200);
    expect(set.json().paused).toBe(true);

    const refused = await agentWrite();
    expect(refused.statusCode).toBe(423);
    expect((await t.app.inject({ url: `/api/projects/${p.id}/sessions`, headers: { authorization: `Bearer ${t.tokens.bridge}` } })).statusCode).toBe(200);
    await say(t, b, p.id, ses.id, "owner still works");

    // Persisted: a new WritePause over the same store reads it back.
    expect((await WritePause.load(t.store)).paused).toBe(true);
    const audit = (await t.app.inject({ url: "/api/audit?source=security", headers: { cookie: b.cookie } })).json().data;
    expect(audit.entries.map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(["control.write_pause", "control.write_refused"]));

    await t.app.inject({ method: "POST", url: "/api/recovery/write-pause", headers: b.headers(), payload: { paused: false } });
    expect((await agentWrite()).statusCode).toBe(201);
  });
});

describe("backup, verify and restore", () => {
  it("backs up, dry-runs, and applies a staged restore at startup", async () => {
    const t = await start();
    const b = await login(t.app);
    const a = await createProject(t.app, b, "kept");
    const ses = await openSession(t.app, b, a.id);
    await say(t, b, a.id, ses.id, "before backup");
    const settingsFile = path.join(t.ctx.config.dataRoot, "settings", "github-bindings.json");
    await mkdir(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
    await writeFile(settingsFile, '{"before":true}');

    const v = (await t.app.inject({ method: "POST", url: "/api/recovery/verify", headers: b.headers() })).json();
    expect(v.ok).toBe(true);
    expect(v.recordsChecked).toBeGreaterThan(2);

    const created = await t.app.inject({ method: "POST", url: "/api/recovery/backups", headers: b.headers() });
    expect(created.statusCode).toBe(201);
    const bk = created.json();
    expect(bk.projects).toBe(1);

    const dry = (await t.app.inject({ method: "POST", url: `/api/recovery/backups/${bk.id}/dry-run`, headers: b.headers() })).json();
    expect(dry).toMatchObject({ ok: true, checksumsOk: true, projects: 1, sessions: 1, messages: 1 });

    // Data written after the backup.
    await createProject(t.app, b, "after-backup");
    await writeFile(settingsFile, '{"after":true}');

    expect((await t.app.inject({ method: "POST", url: `/api/recovery/backups/${bk.id}/restore`, headers: b.headers(), payload: { confirm: "nope" } })).statusCode).toBe(400);
    const staged = (await t.app.inject({ method: "POST", url: `/api/recovery/backups/${bk.id}/restore`, headers: b.headers(), payload: { confirm: bk.id } })).json();
    expect(staged.pending.backupId).toBe(bk.id);
    const status = (await t.app.inject({ url: "/api/recovery", headers: { cookie: b.cookie } })).json().data;
    expect(status.pendingRestore.backupId).toBe(bk.id);
    expect(status.backups).toHaveLength(1);
    expect(status.storage.projects).toBe(2);

    // Restart: stop the server, apply, reopen.
    const dataRoot = t.ctx.config.dataRoot;
    const backupRoot = recovery.opts.backupRoot;
    await t.app.close();
    await t.store.close();
    s = null;
    try {
      const applied = await applyPendingRestore(dataRoot, backupRoot, { allowUntrustedFilesystem: true });
      expect(applied?.backupId).toBe(bk.id);
      const reopened = await CommanderStore.open(dataRoot, { filesystemPolicy: "allow-untrusted-for-tests" });
      try {
        const projects = await reopened.listProjects();
        expect(projects.map((p) => p.slug)).toEqual(["kept"]);
        expect((await reopened.listSessions(projects[0]!.id))[0]!.messageCount).toBe(1);
      } finally {
        await reopened.close();
      }
      // The previous data was moved aside, not deleted. Owner settings come back with the backup.
      expect(await readdir(path.join(dataRoot, applied!.previousDataKeptAt, "projects"))).toHaveLength(2);
      expect(await readFile(settingsFile, "utf8")).toBe('{"before":true}');
      expect(await readFile(path.join(dataRoot, applied!.previousDataKeptAt, "settings", "github-bindings.json"), "utf8")).toBe('{"after":true}');
      expect(await applyPendingRestore(dataRoot, backupRoot, { allowUntrustedFilesystem: true })).toBeNull();
    } finally {
      await rm(t.root, { recursive: true, force: true });
    }
  });

  it("restoring a backup without owner settings keeps the current settings", async () => {
    const t = await start();
    const b = await login(t.app);
    await createProject(t.app, b, "no-settings");
    const bk = (await t.app.inject({ method: "POST", url: "/api/recovery/backups", headers: b.headers() })).json();
    const settingsFile = path.join(t.ctx.config.dataRoot, "settings", "accounts.json");
    await mkdir(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
    await writeFile(settingsFile, '{"accounts":"current"}');
    expect((await t.app.inject({ method: "POST", url: `/api/recovery/backups/${bk.id}/restore`, headers: b.headers(), payload: { confirm: bk.id } })).statusCode).toBe(200);
    const dataRoot = t.ctx.config.dataRoot;
    const backupRoot = recovery.opts.backupRoot;
    await t.app.close();
    await t.store.close();
    s = null;
    try {
      expect((await applyPendingRestore(dataRoot, backupRoot, { allowUntrustedFilesystem: true }))?.backupId).toBe(bk.id);
      expect(await readFile(settingsFile, "utf8")).toBe('{"accounts":"current"}');
    } finally {
      await rm(t.root, { recursive: true, force: true });
    }
  });

  it("fails the dry-run of a tampered backup and verification of a corrupted log", async () => {
    const t = await start();
    const b = await login(t.app);
    const a = await createProject(t.app, b, "tamper");
    const bk = (await t.app.inject({ method: "POST", url: "/api/recovery/backups", headers: b.headers() })).json();
    const logRel = `projects/${a.id}/events/project.jsonl`;
    await appendFile(path.join(recovery.opts.backupRoot, bk.id, logRel), "x");
    const dry = (await t.app.inject({ method: "POST", url: `/api/recovery/backups/${bk.id}/dry-run`, headers: b.headers() })).json();
    expect(dry.ok).toBe(false);
    expect(dry.problems.join(" ")).toMatch(/checksum mismatch/);
    const stage = (await t.app.inject({ method: "POST", url: `/api/recovery/backups/${bk.id}/restore`, headers: b.headers(), payload: { confirm: bk.id } })).json();
    expect(stage.pending).toBeNull();

    // Change a byte inside a committed line of the live log.
    const live = path.join(t.ctx.config.dataRoot, logRel);
    const text = await readFile(live, "utf8");
    await writeFile(live, text.replace('"tamper"', '"tamp3r"'));
    const v = (await t.app.inject({ method: "POST", url: "/api/recovery/verify", headers: b.headers() })).json();
    expect(v.ok).toBe(false);
    expect(v.problems[0].problem).toBe("checksum mismatch");
    const alerts = (await t.app.inject({ url: "/api/security/alerts", headers: { cookie: b.cookie } })).json().data;
    expect(alerts[0].id).toBe("storage.verify");
    expect(alerts[0].severity).toBe("critical");
  });

  it("keeps only the newest backups and lists checkpoints and unresolved operations", async () => {
    const t = await start();
    const b = await login(t.app);
    const a = await createProject(t.app, b, "retention");
    for (let i = 0; i < 4; i++) expect((await t.app.inject({ method: "POST", url: "/api/recovery/backups", headers: b.headers() })).statusCode).toBe(201);
    expect(await recovery.list()).toHaveLength(3);
    await t.store.writeDocument(a.id as never, "checkpoints", "cp-1.md", "# checkpoint");
    await t.store.beginOperation(a.id as never, { action: "github.merge", payloadHash: "a".repeat(64), idempotencyKey: "k1" }, { kind: "agent", id: "bot" });
    const cps = (await t.app.inject({ url: "/api/recovery/checkpoints", headers: { cookie: b.cookie } })).json().data;
    expect(cps[0].documents.map((d: { name: string }) => d.name)).toEqual(["cp-1.md"]);
    expect(cps[0].unresolvedOperations[0]).toMatchObject({ action: "github.merge", outcome: "pending" });
  });
});

describe("endpoints and dependencies", () => {
  it("registers, probes, redacts and maps impact", async () => {
    const up = await localHttp((_req, res) => res.writeHead(200).end("ok"));
    const broken = await localHttp((_req, res) => res.writeHead(500).end("no"));
    const t = await start();
    const b = await login(t.app);
    const p = await createProject(t.app, b, "eps");
    const url = `/api/projects/${p.id}/endpoints`;

    expect((await t.app.inject({ method: "POST", url, headers: b.headers(), payload: { name: "creds", url: "http://u:p@127.0.0.1/" } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url, headers: b.headers(), payload: { name: "ftp", url: "ftp://127.0.0.1/" } })).statusCode).toBe(400);

    const api = (await t.app.inject({ method: "POST", url, headers: b.headers(), payload: { name: "API", url: `${broken}/health?token=abc`, kind: "api", probe: false } })).json();
    expect(api.url).not.toContain("abc");
    const app = (await t.app.inject({ method: "POST", url, headers: b.headers(), payload: { name: "App", url: `${up}/`, probe: false, dependsOn: [{ kind: "endpoint", ref: api.id }, { kind: "external", ref: "Stripe" }] } })).json();

    const probedApp = (await t.app.inject({ method: "POST", url: `${url}/${app.id}/probe`, headers: b.headers() })).json();
    expect(probedApp.last).toMatchObject({ status: "up", httpStatus: 200 });
    const probedApi = (await t.app.inject({ method: "POST", url: `${url}/${api.id}/probe`, headers: b.headers() })).json();
    expect(probedApi.last).toMatchObject({ status: "down", httpStatus: 500, failure: "http" });

    const g = (await t.app.inject({ url: `/api/projects/${p.id}/dependencies`, headers: { cookie: b.cookie } })).json().data;
    expect(g.nodes.find((n: { kind: string }) => n.kind === "external").status).toBe("unknown");
    expect(g.impact).toEqual([{ node: `endpoint:${api.id}`, affects: [`endpoint:${app.id}`] }]);

    const alerts = (await t.app.inject({ url: "/api/security/alerts", headers: { cookie: b.cookie } })).json().data;
    expect(alerts.some((a: { id: string }) => a.id.startsWith("endpoint.down."))).toBe(true);

    // A refused connection is classified, not reported as up.
    const dead = (await t.app.inject({ method: "POST", url, headers: b.headers(), payload: { name: "Dead", url: "http://127.0.0.1:1/", probe: false } })).json();
    const probedDead = (await t.app.inject({ method: "POST", url: `${url}/${dead.id}/probe`, headers: b.headers() })).json();
    expect(probedDead.last.failure).toBe("refused");

    // Removing an endpoint drops the edges that pointed at it.
    expect((await t.app.inject({ method: "DELETE", url: `${url}/${api.id}`, headers: b.headers() })).statusCode).toBe(204);
    const after = (await t.app.inject({ url, headers: { cookie: b.cookie } })).json().data;
    expect(after.find((e: { id: string }) => e.id === app.id).dependsOn).toEqual([{ kind: "external", ref: "Stripe" }]);
    expect((await EndpointService.load(t.store)).list(p.id)).toHaveLength(2);
  });
});

describe("analytics and live", () => {
  it("counts real events per day and actor and shows the live feed", async () => {
    const t = await start({ principals: (tk) => [servicePrincipal(tk, "bridge", { projects: "*", scopes: ["read", "write"], kind: "agent" })] });
    const b = await login(t.app);
    const p = await createProject(t.app, b, "stats");
    const ses = await openSession(t.app, b, p.id);
    await say(t, b, p.id, ses.id, "one");
    await say(t, b, p.id, ses.id, "two");
    const agent = await t.app.inject({ method: "POST", url: `/api/projects/${p.id}/sessions/${ses.id}/messages`, headers: { authorization: `Bearer ${t.tokens.bridge}`, "content-type": "application/json" }, payload: { kind: "status", content: { type: "text", text: "working" } } });
    expect(agent.statusCode).toBe(201);

    const a = (await t.app.inject({ url: `/api/projects/${p.id}/analytics?days=7`, headers: { cookie: b.cookie } })).json().data;
    expect(a.daily).toHaveLength(7);
    expect(a.totals.messages).toBe(3);
    expect(a.daily[6].messages).toBe(3);
    expect(a.daily[6].byActorKind).toEqual({ owner: 2, agent: 1 });
    expect(a.actors.find((x: { actor: { id: string } }) => x.actor.id === "bridge").messages).toBe(1);
    expect(a.operationDurations.p50Ms).toBeNull();
    expect(a.notObservable.length).toBeGreaterThan(0);

    const live = (await t.app.inject({ url: `/api/projects/${p.id}/live`, headers: { cookie: b.cookie } })).json().data;
    expect(live.recent[0].type).toBe("message.appended");
    expect(live.sessions.open).toBe(1);
    expect(JSON.stringify(live)).not.toContain("working");

    const host = await t.app.inject({ url: "/api/live", headers: { cookie: b.cookie } });
    expect(host.statusCode).toBe(200);
    expect(host.json().data.process.pid).toBe(process.pid);
    expect(host.json().data.recent.length).toBeGreaterThan(0);
    expect((await t.app.inject({ url: "/api/live", headers: { authorization: `Bearer ${t.tokens.bridge}` } })).statusCode).toBe(403);
  });
});

describe("production readiness checks", () => {
  const base = { host: "127.0.0.1", secureCookies: true, trustProxy: 1 as boolean | number | string, secretsDirConfigured: true, backupsOnDataDisk: false as boolean | null, backupRoot: "/srv/backups" };
  it("is quiet for a server that is ready", () => {
    expect(readinessAlerts({ ...base, host: "0.0.0.0" })).toEqual([]);
  });
  it("treats development settings as info on localhost and as problems elsewhere", () => {
    const local = readinessAlerts({ ...base, secureCookies: false, backupsOnDataDisk: true, trustProxy: false });
    expect(local.map((a) => [a.id, a.severity])).toEqual([["ready.cookies", "info"], ["ready.backup-disk", "info"]]);
    const remote = readinessAlerts({ ...base, host: "0.0.0.0", secureCookies: false, secretsDirConfigured: false, backupsOnDataDisk: true, trustProxy: false });
    expect(remote.map((a) => [a.id, a.severity])).toEqual([["ready.cookies", "critical"], ["ready.secrets", "warning"], ["ready.backup-disk", "warning"], ["ready.proxy", "warning"]]);
    expect(readinessAlerts({ ...base, backupsOnDataDisk: null })[0]).toMatchObject({ id: "ready.backup-disk", title: "Backup disk is Unknown" });
    expect(readinessAlerts({ ...base, orchestratorWrites: true }).map((a) => a.id)).toEqual(["ready.orchestrator-writes"]);
    // An accepted Codex host read is shown for what it is: a note on localhost, a warning on a server.
    expect(readinessAlerts({ ...base, codexHostReads: true })).toMatchObject([{ id: "ready.codex-host-reads", severity: "info" }]);
    expect(readinessAlerts({ ...base, host: "0.0.0.0", trustProxy: 1, codexHostReads: true }).find((a) => a.id === "ready.codex-host-reads")?.severity).toBe("warning");
    // A declared isolation that cannot be checked is shown as declared.
    expect(readinessAlerts({ ...base, codexDedicatedUser: true })).toMatchObject([{ id: "ready.codex-dedicated-user", severity: "info" }]);
  });
});
