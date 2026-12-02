import type { Project, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import type { Observer } from "./observer";

/*
 * Read-only views of what the observer sees: the agents that actually run, the open and recently
 * resolved incidents with the rules' coverage, and the waits that can be measured. Owner only. No
 * route here changes anything: incidents are evaluated and acted on by the server loop alone.
 */
export function registerObserve(app: FastifyInstance, ctx: AppContext, observer: Observer): void {
  const owner = (req: FastifyRequest) => {
    const p = ctx.requireScope(req, "admin");
    if (p.actor.kind !== "owner") throw new HttpError(403, "forbidden", "owner only");
    return p;
  };
  const project = async (req: FastifyRequest): Promise<Project> => {
    const p = await ctx.store.getProject((req.params as { pid: string }).pid as ProjectId);
    if (!p) throw new HttpError(404, "not_found", "no such project");
    return p;
  };

  app.get("/api/observe/projects/:pid/agents", async (req) => {
    owner(req);
    return observer.agentsView(await project(req));
  });

  app.get("/api/observe/projects/:pid/incidents", async (req) => {
    owner(req);
    return observer.incidentsView((await project(req)).id);
  });

  app.get("/api/observe/projects/:pid/metrics", async (req) => {
    owner(req);
    return observer.metricsView(await project(req));
  });
}
