import type { Project, ProjectId } from "@aicommander/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../app";
import { HttpError } from "../http/errors";
import type { Observer } from "./observer";
import { z } from "zod";
import { AgentThresholdInput, ProjectThresholdInput, type ThresholdStore, thresholdsInOwnerUnits } from "./thresholds";

/*
 * Read-only views of what the observer sees: the agents that actually run, the open and recently
 * resolved incidents with the rules' coverage, and the waits that can be measured. Owner only. Only
 * the owner's Retry and Dismiss change an incident; everything else is evaluated and acted on by the server loop.
 */
export function registerObserve(app: FastifyInstance, ctx: AppContext, observer: Observer, thresholds?: ThresholdStore): void {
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

  /**
   * The owner's two actions on a bottleneck. Retry: Commander's reminders start again and the project
   * is checked now. Dismiss: hidden until its state changes. Neither touches an agent directly.
   */
  for (const action of ["retry", "dismiss"] as const) {
    app.post(`/api/observe/projects/:pid/incidents/:id/${action}`, async (req) => {
      const pr = owner(req);
      const p = await project(req);
      const id = (req.params as { id: string }).id;
      const inc = observer.incident(id);
      if (!inc || inc.projectId !== p.id || inc.status !== "open") throw new HttpError(404, "not_found", "no such open bottleneck in this project");
      if (action === "retry") {
        await observer.retry(id);
        await observer.recheck(p).catch(() => undefined);
      } else await observer.dismiss(id);
      await ctx.security
        .record({ type: action === "retry" ? "incident.retried" : "incident.dismissed", outcome: "succeeded", actor: pr.actor, ip: req.ip, projectId: p.id, detail: `${inc.rule}: ${inc.title}`.slice(0, 300) })
        .catch((err: unknown) => req.log.error({ err }, "security log write failed"));
      return observer.incidentsView(p.id);
    });
  }

  /** The watchdog's thresholds: the defaults (environment), the owner's project and per-agent values, and what applies. */
  app.get("/api/observe/projects/:pid/thresholds", async (req) => {
    owner(req);
    const p = await project(req);
    if (!thresholds) throw new HttpError(404, "not_found", "the observer is not running on this server");
    const cur = thresholds.get(p.id);
    return { defaults: thresholdsInOwnerUnits(thresholds.defaults()), effective: thresholdsInOwnerUnits(thresholds.forProject(p.id)), ...cur };
  });

  /** The owner sets a project's thresholds (and per-agent ones); an omitted value falls back to the default. */
  app.put("/api/observe/projects/:pid/thresholds", async (req) => {
    const pr = owner(req);
    const p = await project(req);
    if (!thresholds) throw new HttpError(404, "not_found", "the observer is not running on this server");
    const body = z.strictObject({ values: ProjectThresholdInput.default({}), agents: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/), AgentThresholdInput).default({}) }).parse(req.body ?? {});
    if (Object.keys(body.agents).length > 50) throw new HttpError(400, "invalid_input", "at most 50 agents");
    await thresholds.set(p.id, body.values, body.agents, pr.actor.displayName ?? pr.actor.id);
    return { defaults: thresholdsInOwnerUnits(thresholds.defaults()), effective: thresholdsInOwnerUnits(thresholds.forProject(p.id)), ...thresholds.get(p.id) };
  });

  app.get("/api/observe/projects/:pid/metrics", async (req) => {
    owner(req);
    return observer.metricsView(await project(req));
  });
}
