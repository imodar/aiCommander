import path from "node:path";
import { type ContainerLink, nowTimestamp, type Project, ProjectContainerLinks, type ProjectContainerRow, type ProjectContainersView, type ProjectId } from "@aicommander/contracts";
import type { CommanderStore } from "@aicommander/filestore";
import type { InfraMonitor } from "@aicommander/monitoring";
import { HttpError } from "../http/errors";
import type { WorkspaceService } from "../workspace/service";
import { type DockerRow, type SshServers, WORKSPACE_SOURCE_ID } from "./ssh-servers";

/*
 * Which Docker containers belong to a project (projects/<id>/settings/containers.json).
 *
 * Containers are read from every server Commander knows: the host bridges on
 * the Servers page and the SSH servers (docker ps over ssh, read-only), plus
 * the project's own work location when its server is not in the list. A link
 * names a Compose project (the whole stack) or one container, by name: a
 * rebuilt container gets a new id but keeps its name, so it stays linked.
 *
 * A container with the label aicommander.project=<project slug or id> counts as
 * linked without anything stored here. Everything else is a suggestion with its
 * reason, never linked automatically.
 */

const FILE = (p: ProjectId) => ["projects", p, "settings", "containers.json"];

interface Row extends DockerRow {
  source: string;
}

const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

function inside(root: string, p: string): boolean {
  const rel = path.posix.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
}

/** Why a container looks like this project's, and how strongly (0..100). Pure, for tests. */
export function hintsFor(
  c: Pick<Row, "source" | "name" | "image" | "composeProject" | "composeDir" | "aicommanderProject">,
  p: { slug: string; id: string; name: string; repo: string | null; folder: string | null; folderSource: string | null },
): { score: number; hints: string[] } {
  const out: { score: number; hint: string }[] = [];
  const tokens = [
    { t: norm(p.slug), what: "the project's slug" },
    { t: norm(p.name), what: "the project's name" },
    { t: norm(p.repo?.split("/")[1]), what: "the repository's name" },
  ].filter((x) => x.t.length >= 3);
  const base = p.folder ? norm(path.posix.basename(p.folder)) : "";
  if (c.composeDir && p.folder && c.source === p.folderSource && inside(p.folder, c.composeDir)) {
    out.push({ score: 95, hint: `Its Compose files are inside this project's folder (${c.composeDir})` });
  } else if (c.composeDir && p.folder && c.source === p.folderSource && inside(c.composeDir, p.folder)) {
    out.push({ score: 75, hint: `Its Compose folder (${c.composeDir}) contains this project's folder` });
  }
  const cp = norm(c.composeProject);
  if (cp && base.length >= 3 && cp === base) out.push({ score: 85, hint: "Its Compose project has the same name as the project's folder" });
  for (const { t, what } of tokens) {
    if (cp && cp === t) out.push({ score: 80, hint: `Its Compose project is named like ${what}` });
    else if (norm(c.name) === t) out.push({ score: 75, hint: `Its name is ${what}` });
    else if (norm(c.name).includes(t) || (cp && cp.includes(t))) out.push({ score: 55, hint: `Its name contains ${what}` });
    else if (norm(c.image).includes(t)) out.push({ score: 45, hint: `Its image is named like ${what}` });
  }
  out.sort((a, b) => b.score - a.score);
  const hints = [...new Set(out.map((o) => o.hint))].slice(0, 3);
  return { score: Math.min(100, out[0]?.score ?? 0), hints };
}

export class ProjectContainers {
  constructor(
    private readonly store: CommanderStore,
    private readonly workspace: WorkspaceService,
    private readonly ssh: SshServers,
    private readonly infra: () => InfraMonitor | null,
    private readonly repoOf: (project: Project) => Promise<string | null>,
    private readonly onChange?: (pid: ProjectId) => void,
  ) {}

  async links(projectId: ProjectId): Promise<ProjectContainerLinks | null> {
    return this.store.files.readJson(FILE(projectId), ProjectContainerLinks);
  }

  async set(projectId: ProjectId, links: ContainerLink[], by: string): Promise<ProjectContainersView> {
    const project = await this.store.getProject(projectId);
    if (!project) throw new HttpError(404, "not_found", "project not found");
    if (project.status === "archived") throw new HttpError(409, "conflict", "project is archived");
    const seen = new Set<string>();
    const clean = links.filter((l) => {
      const k = `${l.source}|${l.kind}|${l.name}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    await this.store.files.mutex.run(`containers:${projectId}`, () =>
      this.store.files.writeJson(FILE(projectId), ProjectContainerLinks, { version: 1, links: clean, updatedAt: nowTimestamp(), updatedBy: by.slice(0, 120) }),
    );
    this.onChange?.(projectId);
    return this.view(project);
  }

  /** All containers Commander can see, with this project's links and suggestions. Read-only on every server. */
  async view(project: Project): Promise<ProjectContainersView> {
    const stored = await this.links(project.id);
    const links = stored?.links ?? [];
    const ws = await this.workspace.get(project.id);
    const loc = ws?.location.kind === "ssh" ? ws.location : null;
    const sources: ProjectContainersView["sources"] = [];
    const rows: Row[] = [];

    const monitor = this.infra();
    if (monitor) {
      for (const s of monitor.listServers().data ?? []) {
        const source = `bridge:${s.id}`;
        if (!s.reachable || !s.capabilities.docker) {
          sources.push({ source, kind: "bridge", displayName: s.displayName, ok: false, detail: s.reachable ? "Its host bridge does not read Docker." : "Its host bridge cannot be reached right now." });
          continue;
        }
        const list = monitor.containers(s.id).data ?? [];
        sources.push({ source, kind: "bridge", displayName: s.displayName, ok: true, detail: `${list.length} container(s), read through its host bridge.` });
        for (const c of list) {
          rows.push({ source, id: c.id, name: c.name, image: c.image, state: c.state, status: c.statusText, composeProject: c.labels.composeProject, composeService: c.labels.composeService, composeDir: null, aicommanderProject: c.labels.aicommanderProject });
        }
      }
    }

    const targets = this.ssh.list().map((s) => ({ source: `ssh:${s.id}`, displayName: s.displayName, t: { destination: s.destination, port: s.port } }));
    let folderSource: string | null = null;
    if (loc) {
      const known = this.ssh.find(loc);
      folderSource = known ? `ssh:${known.id}` : `ssh:${WORKSPACE_SOURCE_ID}`;
      if (!known) targets.push({ source: folderSource, displayName: `This project's server (${loc.destination})`, t: { destination: loc.destination, port: loc.port } });
    }
    const results = await Promise.all(targets.map(async (x) => ({ x, r: await this.ssh.containers(x.t).catch((e: unknown) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) })) })));
    for (const { x, r } of results) {
      if (!r.ok) {
        sources.push({ source: x.source, kind: "ssh", displayName: x.displayName, ok: false, detail: r.reason });
        continue;
      }
      sources.push({ source: x.source, kind: "ssh", displayName: x.displayName, ok: true, detail: `${r.rows.length} container(s), read with docker ps over ssh.` });
      for (const c of r.rows) rows.push({ ...c, source: x.source });
    }

    const repo = await this.repoOf(project).catch(() => null);
    const facts = { slug: project.slug, id: project.id, name: project.name, repo, folder: loc?.path ?? null, folderSource };
    const containers: ProjectContainerRow[] = rows.map((c) => {
      const label = c.aicommanderProject && (c.aicommanderProject === project.slug || c.aicommanderProject === project.id);
      const linked = links.some((l) => l.source === c.source && l.kind === "stack" && c.composeProject === l.name)
        ? "stack"
        : links.some((l) => l.source === c.source && l.kind === "container" && c.name === l.name)
          ? "container"
          : label
            ? "label"
            : null;
      const h = hintsFor(c, facts);
      if (label) h.hints.unshift(`Labelled aicommander.project=${c.aicommanderProject} on the server`);
      return { source: c.source, name: c.name, image: c.image, state: c.state, status: c.status, composeProject: c.composeProject, composeService: c.composeService, linked, hints: h.hints.slice(0, 3), score: label ? 100 : h.score };
    });
    containers.sort((a, b) => Number(b.linked !== null) - Number(a.linked !== null) || b.score - a.score || a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
    return { sources, containers, links, updatedAt: stored?.updatedAt ?? null };
  }
}
