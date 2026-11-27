import { AddSshServerRequest, BrowseRequest, CodeActionRequest, HostKeyScanRequest, ImportFromWorkspaceRequest, ProjectId, ServerId, SetContainerLinks } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { HttpError } from "../http/errors";
import type { ProjectCode } from "../workspace/code";
import type { ProjectDiscovery } from "../workspace/discover";
import type { FolderBrowser } from "./browse";
import type { ProjectContainers } from "./containers";
import type { SshServers } from "./ssh-servers";

/*
 * Owner-only routes (they name servers and folders):
 *
 * GET    /api/servers/ssh                 the SSH servers and this machine's public key
 * POST   /api/servers/ssh/key             make this machine's ssh key if it has none
 * POST   /api/servers/ssh/scan            read a server's host key fingerprints (nothing is saved)
 * POST   /api/servers/ssh                 add a server (trusting the checked host key)
 * DELETE /api/servers/ssh/:id             remove it from the list
 * POST   /api/servers/ssh/:id/check       connection, git, Claude Code, Docker
 * POST   /api/servers/browse              list sub-folders, inside the allowed roots
 * GET    /api/projects/:pid/workspace/code   is the code there, and in what state
 * POST   /api/projects/:pid/workspace/code   clone (first time) or pull --ff-only
 * GET    /api/projects/:pid/containers       containers on every server, with links and suggestions
 * PUT    /api/projects/:pid/containers       set the project's links
 * GET    /api/projects/:pid/workspace/discover         what is in the folder: steering files to import, and what stays there
 * POST   /api/projects/:pid/workspace/discover/import  copy the chosen steering files into Commander (nothing is written there)
 */
export function registerServers(app: FastifyInstance, ctx: AppContext, deps: { ssh: SshServers; browser: FolderBrowser; code: ProjectCode; containers: ProjectContainers; discovery: ProjectDiscovery }): void {
  const { ssh, browser, code, containers, discovery } = deps;
  const project = async (req: FastifyRequest) => {
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!req.principal || !canAccessProject(req.principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    const p = await ctx.store.getProject(pid.data);
    if (!p) throw new HttpError(404, "not_found", "project not found");
    return p;
  };
  const bad = (what: string) => new HttpError(400, "invalid_input", what);

  app.get("/api/servers/ssh", async (req) => {
    ctx.requireScope(req, "admin");
    return ssh.view();
  });

  app.post("/api/servers/ssh/key", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const before = (await ssh.view()).publicKey;
    const v = await ssh.createKey();
    if (!before && v.publicKey) await ctx.security.record({ type: "servers.ssh_key_created", outcome: "succeeded", actor: p.actor, ip: req.ip, detail: v.publicKeyPath });
    return v;
  });

  app.post("/api/servers/ssh/scan", async (req) => {
    ctx.requireScope(req, "admin");
    const body = HostKeyScanRequest.safeParse(req.body);
    if (!body.success) throw bad("a server address (user@host or an ssh config name) is required");
    return ssh.scan(body.data);
  });

  app.post("/api/servers/ssh", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const body = AddSshServerRequest.safeParse(req.body);
    if (!body.success) throw bad("id (lowercase letters, digits, -), name and a server address (user@host) are required");
    const s = await ssh.add(body.data);
    await ctx.security.record({ type: "servers.ssh_added", outcome: "succeeded", actor: p.actor, ip: req.ip, detail: `${s.id} at ${s.destination}${s.port ? `:${s.port}` : ""}${body.data.trustHostKey ? `; trusted host key ${body.data.trustHostKey}` : ""}` });
    return reply.status(201).send(s);
  });

  app.delete("/api/servers/ssh/:id", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const id = ServerId.safeParse((req.params as { id?: string }).id);
    if (!id.success) throw bad("invalid server id");
    await ssh.remove(id.data);
    await ctx.security.record({ type: "servers.ssh_removed", outcome: "succeeded", actor: p.actor, ip: req.ip, detail: id.data });
    return ssh.view();
  });

  app.post("/api/servers/ssh/:id/check", async (req) => {
    ctx.requireScope(req, "admin");
    const id = ServerId.safeParse((req.params as { id?: string }).id);
    const s = id.success ? ssh.get(id.data) : null;
    if (!s) throw new HttpError(404, "not_found", "no such server");
    return ssh.check(s);
  });

  app.post("/api/servers/browse", async (req) => {
    ctx.requireScope(req, "admin");
    const body = BrowseRequest.safeParse(req.body);
    if (!body.success) throw bad("target (local, or ssh with a server address) and an absolute path without .. are required");
    return browser.browse(body.data.target, body.data.path);
  });

  app.get("/api/projects/:pid/workspace/code", async (req) => {
    ctx.requireScope(req, "admin");
    return code.status((await project(req)).id);
  });

  app.post("/api/projects/:pid/workspace/code", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const body = CodeActionRequest.safeParse(req.body);
    if (!body.success) throw bad('action must be "clone" (with via ssh or https) or "pull"');
    const pr = await project(req);
    if (pr.status === "archived") throw new HttpError(409, "conflict", "project is archived");
    try {
      const r = body.data.action === "clone" ? await code.clone(pr.id, body.data.via) : await code.pull(pr.id);
      await ctx.security.record({ type: "workspace.code", outcome: r.ok ? "succeeded" : "failed", actor: p.actor, ip: req.ip, projectId: pr.id, detail: `${body.data.action}: ${r.output.slice(0, 300)}` });
      return r;
    } catch (e) {
      if (e instanceof HttpError) await ctx.security.record({ type: "workspace.code", outcome: "refused", actor: p.actor, ip: req.ip, projectId: pr.id, detail: `${body.data.action}: ${e.message}` }).catch(() => undefined);
      throw e;
    }
  });

  app.get("/api/projects/:pid/containers", async (req) => {
    ctx.requireScope(req, "admin");
    return containers.view(await project(req));
  });

  app.put("/api/projects/:pid/containers", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const body = SetContainerLinks.safeParse(req.body);
    if (!body.success) throw bad("links: a list of { source, kind: stack or container, name }");
    const pr = await project(req);
    const v = await containers.set(pr.id, body.data.links, p.actor.displayName ?? p.actor.id);
    await ctx.security.record({ type: "containers.linked", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pr.id, detail: body.data.links.map((l) => `${l.source} ${l.kind} ${l.name}`).join(", ").slice(0, 500) || "no links" });
    return v;
  });

  app.get("/api/projects/:pid/workspace/discover", async (req) => {
    ctx.requireScope(req, "admin");
    return discovery.scan((await project(req)).id);
  });

  app.post("/api/projects/:pid/workspace/discover/import", async (req, reply) => {
    const p = ctx.requireScope(req, "admin");
    const body = ImportFromWorkspaceRequest.safeParse(req.body);
    if (!body.success) throw bad("paths: the files to import (1 to 1000), as listed by the scan");
    const pr = await project(req);
    if (pr.status === "archived") throw new HttpError(409, "conflict", "project is archived");
    try {
      const r = await discovery.import(pr, body.data.paths, p.actor);
      await ctx.security.record({ type: "brain.imported", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pr.id, detail: `from the work location: ${r.documents} document(s) (${r.agents} agent(s)), ${r.skipped.length} skipped, ${r.redactions} redaction(s)${r.commit ? `, commit ${r.commit.slice(0, 12)}` : ""}` });
      ctx.bus.notify(pr.id);
      return reply.status(201).send(r);
    } catch (e) {
      const why = e instanceof Error ? e.message : "unknown error";
      await ctx.security.record({ type: "brain.imported", outcome: "failed", actor: p.actor, ip: req.ip, projectId: pr.id, detail: `from the work location: ${why}`.slice(0, 500) }).catch(() => undefined);
      throw e;
    }
  });
}
