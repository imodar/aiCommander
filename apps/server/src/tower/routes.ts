import type { Project, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import type { TowerService } from "./service";

/*
 * The Factory Control Tower's routes. Owner only (like the observer's views): they show every agent,
 * PR and task of a project. All are reads; the only write is the owner's own Control Tower settings
 * (which branch is the plan, the deadline, the gate names), stored by Commander and never sent anywhere.
 */
export function registerTower(app: FastifyInstance, ctx: AppContext, tower: TowerService): void {
  const owner = (req: FastifyRequest, scope: "read" | "write" = "read") => {
    const p = ctx.requireScope(req, "admin");
    if (p.actor.kind !== "owner") throw new HttpError(403, "forbidden", "owner only");
    if (scope === "write") ctx.requireScope(req, "write");
    return p;
  };
  const project = async (req: FastifyRequest): Promise<Project> => {
    const pid = (req.params as { pid: string }).pid;
    if (typeof pid !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(pid)) throw new HttpError(404, "not_found", "no such project");
    const p = await ctx.store.getProject(pid as ProjectId);
    if (!p) throw new HttpError(404, "not_found", "no such project");
    return p;
  };

  app.get("/api/tower/projects/:pid", async (req) => {
    owner(req);
    return tower.snapshot(await project(req));
  });

  app.get("/api/tower/projects/:pid/tasks", async (req) => {
    owner(req);
    return tower.tasks(await project(req));
  });

  app.get("/api/tower/projects/:pid/tasks/:taskId", async (req) => {
    owner(req);
    return tower.task(await project(req), (req.params as { taskId: string }).taskId);
  });

  app.get("/api/tower/projects/:pid/pulls/:number", async (req) => {
    owner(req);
    const n = Number((req.params as { number: string }).number);
    if (!Number.isInteger(n) || n < 1 || n > 10_000_000) throw new HttpError(400, "invalid_input", "invalid pull request number");
    return tower.pull(await project(req), n);
  });

  app.get("/api/tower/projects/:pid/evidence", async (req) => {
    owner(req);
    const path = (req.query as { path?: unknown }).path;
    if (typeof path !== "string") throw new HttpError(400, "invalid_input", "path is required");
    return tower.evidence(await project(req), path);
  });

  app.get("/api/tower/projects/:pid/settings", async (req) => {
    owner(req);
    const p = await project(req);
    const snap = await tower.settings(p.id);
    const gh = await ctx.githubBindings.view(p).catch(() => null);
    return { settings: snap, effective: { planRef: snap.planRef, repo: gh?.effective?.repo ?? null } };
  });

  app.put("/api/tower/projects/:pid/settings", async (req) => {
    owner(req, "write");
    const p = await project(req);
    const settings = await tower.setSettings(p, req.body ?? {});
    const gh = await ctx.githubBindings.view(p).catch(() => null);
    return { settings, effective: { planRef: settings.planRef, repo: gh?.effective?.repo ?? null } };
  });
}
