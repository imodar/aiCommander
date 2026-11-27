import { ProjectId, SetWorkspaceRequest } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { canAccessProject } from "../auth/principals";
import { fromStore, HttpError } from "../http/errors";

/*
 * Project work location API, owner only (it names folders and servers).
 *
 * GET  /api/projects/:pid/workspace        the setting and where the orchestrator runs right now
 * PUT  /api/projects/:pid/workspace        set it (location, access, allowed commands)
 * POST /api/projects/:pid/workspace/test   check that the location can really be used
 */
export function registerWorkspace(app: FastifyInstance, ctx: AppContext): void {
  const project = async (req: FastifyRequest) => {
    const pid = ProjectId.safeParse((req.params as { pid?: string }).pid);
    if (!pid.success) throw new HttpError(400, "invalid_input", "invalid project id");
    if (!req.principal || !canAccessProject(req.principal, pid.data)) throw new HttpError(404, "not_found", "project not found");
    if (!(await ctx.store.getProject(pid.data))) throw new HttpError(404, "not_found", "project not found");
    return pid.data;
  };

  app.get("/api/projects/:pid/workspace", async (req) => {
    ctx.requireScope(req, "admin");
    return fromStore(await ctx.workspace.view(await project(req)));
  });

  app.put("/api/projects/:pid/workspace", async (req) => {
    const p = ctx.requireScope(req, "admin");
    const body = SetWorkspaceRequest.parse(req.body);
    const pid = await project(req);
    try {
      const view = await ctx.workspace.set(pid, body, p.actor.displayName ?? p.actor.id);
      const w = view.workspace!;
      const where = w.location.kind === "none" ? "none" : w.location.kind === "local" ? `local ${w.location.path}` : `ssh ${w.location.destination} ${w.location.path}`;
      await ctx.security.record({ type: "workspace.changed", outcome: "succeeded", actor: p.actor, ip: req.ip, projectId: pid, detail: `${where}; access ${w.access}; ${w.allowedCommands.length} allowed commands${w.existingSession ? `; continues existing session ${w.existingSession.sessionId.slice(0, 8)}` : ""}` });
      return view;
    } catch (e) {
      // Every refused change is kept: a folder outside the allowed ones is as worth knowing as a refused work mode.
      if (e instanceof HttpError) {
        await ctx.security.record({ type: "workspace.changed", outcome: "refused", actor: p.actor, ip: req.ip, projectId: pid, detail: e.message }).catch(() => undefined);
      }
      throw e;
    }
  });

  app.post("/api/projects/:pid/workspace/test", async (req) => {
    ctx.requireScope(req, "admin");
    return ctx.workspace.test(await project(req));
  });
}
