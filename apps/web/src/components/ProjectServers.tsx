import type { BrowseResult, BrowseTarget, CodeActionResult, CodeStatus, ContainerLink, ImportFromWorkspaceResult, ProjectContainerRow, ProjectContainersView, WorkspaceDiscovery } from "@aicommander/contracts";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/endpoints";
import { errText, Field, fieldClass, Panel, when } from "./OpsKit";
import { Badge, Button, Card, Icon, Loading, type Tone } from "./ui";

/*
 * The parts of a project that live outside Commander, made visible:
 * - WhereThingsLive: what is kept in Commander, on the project's server and on GitHub.
 * - FolderBrowser: pick the project's folder on this machine or on its server (sub-folder names only).
 * - CodeOnServer: is the code there; clone it the first time, pull it afterwards.
 * - ProjectContainers: which Docker containers are this project's, with suggestions.
 * - FolderDiscovery: what is already in the folder; copy its agent files into Commander.
 */

const Row = ({ children }: { children: React.ReactNode }) => (
  <li className="flex items-start gap-gutter-xs font-body text-body-sm">
    <Icon name="check_circle" size={16} className="mt-0.5 text-on-surface-variant shrink-0" />
    <span>{children}</span>
  </li>
);

/** What is kept where. Shown in the new-project wizard and on Project setup. */
export function WhereThingsLive() {
  return (
    <div className="grid gap-gutter-sm md:grid-cols-3" aria-label="What is kept where">
      <Card className="p-gutter-md flex flex-col gap-gutter-xs">
        <h3 className="flex items-center gap-gutter-xs font-title text-title-sm"><Icon name="menu_book" size={18} /> In Commander</h3>
        <p className="font-body text-body-sm text-on-surface-variant">The project's steering: what guides the work. Kept on the Commander server, never written into the code.</p>
        <ul className="flex flex-col gap-1">
          <Row>Project memory, agent notes, plans and decisions</Row>
          <Row>Conversations, tasks and their logs</Row>
          <Row>Which GitHub account and repository, which server and folder, which containers</Row>
          <Row>A read-only copy of CLAUDE.md and the project's agents</Row>
        </ul>
      </Card>
      <Card className="p-gutter-md flex flex-col gap-gutter-xs">
        <h3 className="flex items-center gap-gutter-xs font-title text-title-sm"><Icon name="dns" size={18} /> On the project's server</h3>
        <p className="font-body text-body-sm text-on-surface-variant">The real work. Commander only points at it; it does not copy, move or arrange these files.</p>
        <ul className="flex flex-col gap-1">
          <Row>The code: a git checkout of the repository, in the folder you choose</Row>
          <Row>Each edit task's own branch, inside that checkout (.aicommander-work)</Row>
          <Row>Builds, deploys and the Docker containers</Row>
        </ul>
      </Card>
      <Card className="p-gutter-md flex flex-col gap-gutter-xs">
        <h3 className="flex items-center gap-gutter-xs font-title text-title-sm"><Icon name="merge" size={18} /> On GitHub</h3>
        <p className="font-body text-body-sm text-on-surface-variant">The shared history of the code.</p>
        <ul className="flex flex-col gap-1">
          <Row>The repository and its branches</Row>
          <Row>Branches you approve, sent as pull requests</Row>
        </ul>
      </Card>
      <p className="md:col-span-3 font-body text-body-sm text-on-surface-variant">
        <span className="font-label text-label-md text-on-surface">How the code gets to the server: with git. </span>
        The first time, Commander runs <span className="font-mono" dir="ltr">git clone</span> of the repository into the folder you pick, with the server's own access to GitHub (a deploy key there). After that, <span className="font-mono" dir="ltr">Pull</span> brings it up to date (fast-forward only, it never merges or deletes), and every edit task works on its own branch until you send it to GitHub.
      </p>
    </div>
  );
}

/** Pick a folder: sub-folders only, inside the allowed roots. `allowNew` offers a folder that does not exist yet (for a clone). */
export function FolderBrowser({ target, start, allowNew, onPick, onClose }: { target: BrowseTarget; start?: string | undefined; allowNew?: boolean; onPick: (path: string) => void; onClose: () => void }) {
  const [res, setRes] = useState<BrowseResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const targetKey = JSON.stringify(target);

  async function open(path?: string) {
    setBusy(true);
    setError(null);
    try {
      setRes(await api.browse({ target, ...(path ? { path } : {}) }));
    } catch (e) {
      setError(errText(e));
      // Keep the roots on screen so there is always a way on.
      if (!res) setRes(await api.browse({ target }).catch(() => null));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void open(start || undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  const validNew = /^[A-Za-z0-9._-]{1,100}$/.test(newName) && newName !== "." && newName !== "..";
  const join = (dir: string, name: string) => `${dir === "/" ? "" : dir}/${name}`;
  const items = res ? (res.path ? res.entries.map((e) => ({ label: e.name, path: join(res.path!, e.name), git: e.git })) : res.roots.map((r) => ({ label: r, path: r, git: false }))) : [];
  return (
    <div className="enter-up rounded-md border border-outline-variant bg-surface-container-low p-gutter-md flex flex-col gap-gutter-sm" role="dialog" aria-label="Choose a folder">
      <div className="flex items-center gap-gutter-xs flex-wrap">
        <Icon name="folder_open" />
        <span className="font-mono text-body-sm break-all" dir="ltr">{res?.path ?? "Allowed folders"}</span>
        {res?.isGit && <Badge tone="success">git checkout</Badge>}
        {res?.path && res.empty && <Badge tone="primary">empty</Badge>}
        <Button variant="ghost" className="ms-auto" onClick={onClose}>Close</Button>
      </div>
      <p className="font-label text-label-sm text-on-surface-variant">Only folder names are read. Files and their contents are never opened, and only the allowed folders can be browsed.</p>
      {busy && !res && <Loading />}
      {res && (
        <ul className="flex flex-col max-h-72 overflow-y-auto rounded bg-surface-container-lowest divide-y divide-outline-variant" aria-label="Folders">
          {res.path && (
            <li>
              <button type="button" className="w-full text-start px-gutter-sm py-1.5 hover:bg-surface-container font-body text-body-sm flex items-center gap-gutter-xs" onClick={() => void open(res.parent ?? undefined)} disabled={busy}>
                <Icon name="arrow_back" size={16} className="flip-rtl" /> {res.parent ? "Up one level" : "Back to the allowed folders"}
              </button>
            </li>
          )}
          {items.map((e) => (
            <li key={e.path}>
              <button type="button" className="w-full text-start px-gutter-sm py-1.5 hover:bg-surface-container font-body text-body-sm flex items-center gap-gutter-xs" onClick={() => void open(e.path)} disabled={busy}>
                <Icon name="folder" size={16} /> <span className="font-mono truncate" dir="ltr">{e.label}</span>
                {e.git && <Badge tone="success">git</Badge>}
              </button>
            </li>
          ))}
          {res.path && res.entries.length === 0 && <li className="px-gutter-sm py-1.5 font-body text-body-sm text-on-surface-variant">No sub-folders.</li>}
          {!res.path && res.roots.length === 0 && <li className="px-gutter-sm py-1.5 font-body text-body-sm text-on-surface-variant">No allowed folders exist there.</li>}
          {res.truncated && <li className="px-gutter-sm py-1.5 font-label text-label-sm text-on-surface-variant">Only the first 300 folders are shown.</li>}
        </ul>
      )}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      {res?.path && (
        <div className="flex flex-wrap items-end gap-gutter-sm">
          <Button variant="primary" onClick={() => onPick(res.path!)}><Icon name="check_circle" size={16} /> Use this folder</Button>
          {allowNew && (
            <>
              <Field label="…or a new folder inside it (the clone makes it)">
                <input dir="ltr" className={`${fieldClass} font-mono`} value={newName} onChange={(e) => setNewName(e.target.value.trim())} placeholder="my-project" maxLength={100} />
              </Field>
              <Button disabled={!validNew} onClick={() => onPick(join(res.path!, newName))}>Use new folder</Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const codeTone: Record<CodeStatus["state"], Tone> = { "no-location": "neutral", unreachable: "error", missing: "warning", empty: "warning", git: "success", other: "warning" };
const codeLabel: Record<CodeStatus["state"], string> = { "no-location": "No location", unreachable: "Cannot reach", missing: "Not there yet", empty: "Empty folder", git: "Git checkout", other: "Not a checkout" };

/** Is the project's code in its folder, and the two git steps the owner can press. */
export function CodeOnServer({ projectId, refreshKey = 0 }: { projectId: string; refreshKey?: number }) {
  const [st, setSt] = useState<CodeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"load" | "clone" | "pull" | null>("load");
  const [via, setVia] = useState<"ssh" | "https">("ssh");
  const [result, setResult] = useState<CodeActionResult | null>(null);

  const load = async () => {
    setBusy("load");
    setError(null);
    try {
      setSt(await api.codeStatus(projectId));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => {
    setResult(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, refreshKey]);

  async function act(action: "clone" | "pull") {
    setBusy(action);
    setError(null);
    setResult(null);
    try {
      const r = await api.codeAction(projectId, action === "clone" ? { action, via } : { action });
      setResult(r);
      setSt(r.status);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel title="The code in that folder" actions={st && <Badge tone={codeTone[st.state]} dot>{codeLabel[st.state]}</Badge>}>
      <p className="font-body text-body-sm text-on-surface-variant">Commander looks at the folder with git (read-only). It changes it only when you press Clone or Pull.</p>
      {busy === "load" && !st && <Loading />}
      {st && (
        <>
          <p className="font-body text-body-sm" data-testid="code-detail">{st.detail}</p>
          {st.git && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-gutter-sm gap-y-0.5 font-body text-body-sm">
              <dt className="text-on-surface-variant">origin</dt>
              <dd className="font-mono break-all" dir="ltr">{st.git.origin ?? "not set"} {st.git.matchesRepo === true && <Badge tone="success">this project's repository</Badge>}{st.git.matchesRepo === false && <Badge tone="error">another repository</Badge>}</dd>
              <dt className="text-on-surface-variant">branch</dt>
              <dd className="font-mono" dir="ltr">{st.git.branch ?? "detached"}{st.git.head ? ` @ ${st.git.head.slice(0, 7)}` : ""}</dd>
              <dt className="text-on-surface-variant">changes</dt>
              <dd>{st.git.changes === 0 ? "none (clean)" : `${st.git.changes} uncommitted`}</dd>
              {st.git.otherOwner && (
                <>
                  <dt className="text-on-surface-variant">owner</dt>
                  <dd><Badge tone="warning">another user</Badge></dd>
                </>
              )}
            </dl>
          )}
          {!st.repo && (st.state === "missing" || st.state === "empty") && <p className="font-body text-body-sm text-warning">Choose the project's GitHub repository to clone it here.</p>}
          {st.canClone && (
            <div className="flex flex-wrap items-end gap-gutter-sm">
              <Field label="How the server reaches GitHub">
                <select className={fieldClass} value={via} onChange={(e) => setVia(e.target.value as "ssh" | "https")}>
                  <option value="ssh">ssh: a deploy key on the server (recommended)</option>
                  <option value="https">https: a credential helper on the server</option>
                </select>
              </Field>
              <Button variant="primary" disabled={busy !== null} onClick={() => void act("clone")}><Icon name="deployed_code" size={16} /> {busy === "clone" ? "Cloning…" : `Clone ${st.repo}`}</Button>
            </div>
          )}
          {st.canClone && via === "ssh" && (
            <p className="font-label text-label-sm text-on-surface-variant">
              The server clones with its own key. On the server, run <span className="font-mono" dir="ltr">ssh-keygen -t ed25519</span> once, then add <span className="font-mono" dir="ltr">~/.ssh/id_ed25519.pub</span> as a deploy key on the repository in GitHub (Settings, Deploy keys; allow write access if tasks should push their branches from there). On its first clone the server learns github.com's host key and refuses a changed one afterwards.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-gutter-sm">
            {st.state === "git" && <Button disabled={busy !== null || !st.canPull} onClick={() => void act("pull")}><Icon name="sync" size={16} /> {busy === "pull" ? "Pulling…" : "Pull (fast-forward only)"}</Button>}
            <Button variant="ghost" disabled={busy !== null} onClick={() => void load()}>Check again</Button>
          </div>
        </>
      )}
      {result && (
        <pre className={`enter-up whitespace-pre-wrap break-words rounded bg-surface-container-lowest p-gutter-sm font-mono text-mono-sm ${result.ok ? "" : "text-error"}`} dir="ltr" role="status">{result.output}</pre>
      )}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Panel>
  );
}

const stateTone = (s: string): Tone => (s === "running" ? "success" : s === "exited" || s === "dead" ? "error" : s === "restarting" || s === "paused" ? "warning" : "neutral");
const same = (a: ContainerLink, b: ContainerLink) => a.source === b.source && a.kind === b.kind && a.name === b.name;

/** Which containers belong to this project: every known server's containers, suggestions first, linked by name. */
export function ProjectContainers({ projectId }: { projectId: string }) {
  const [v, setV] = useState<ProjectContainersView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      setV(await api.projectContainers(projectId));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  async function save(links: ContainerLink[]) {
    setBusy(true);
    setError(null);
    try {
      setV(await api.setProjectContainers(projectId, links));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }
  const has = (l: ContainerLink) => v?.links.some((x) => same(x, l)) ?? false;
  const toggle = (l: ContainerLink) => {
    if (v) void save(has(l) ? v.links.filter((x) => !same(x, l)) : [...v.links, l]);
  };

  // Grouped by server, then by Compose project (a stack is linked as one).
  const groups = useMemo(() => {
    const shown = (v?.containers ?? []).filter((c) => all || c.linked || c.score >= 50);
    const out: { source: string; stacks: { stack: string | null; rows: ProjectContainerRow[] }[] }[] = [];
    for (const c of shown) {
      let g = out.find((x) => x.source === c.source);
      if (!g) out.push((g = { source: c.source, stacks: [] }));
      let st = g.stacks.find((x) => x.stack === c.composeProject);
      if (!st) g.stacks.push((st = { stack: c.composeProject, rows: [] }));
      st.rows.push(c);
    }
    return out;
  }, [v, all]);
  const nameOf = (src: string) => v?.sources.find((s) => s.source === src)?.displayName ?? src;
  const shownCount = groups.reduce((n, g) => n + g.stacks.reduce((m, s) => m + s.rows.length, 0), 0);
  const hidden = (v?.containers.length ?? 0) - shownCount;
  const missing = (v?.links ?? []).filter((l) => !v?.containers.some((c) => c.source === l.source && (l.kind === "stack" ? c.composeProject === l.name : c.name === l.name)));

  return (
    <Panel title="Docker containers of this project" actions={<Button variant="ghost" onClick={() => void load()} disabled={busy}><Icon name="sync" size={16} /> Refresh</Button>}>
      <details className="rounded-md bg-surface-container px-gutter-md py-gutter-sm font-body text-body-sm">
        <summary className="cursor-pointer font-label text-label-md">How this works</summary>
        <ol className="mt-gutter-xs list-decimal ps-gutter-lg flex flex-col gap-1">
          <li>Commander reads the containers of every server it knows: the SSH servers and host bridges on <Link className="underline" to="/infra">Servers &amp; Docker</Link>, plus this project's own server. It only reads (docker ps). It never starts, stops or changes a container.</li>
          <li>A container gets a hint when it looks like this project's: its Compose files are in the project's folder, its Compose project has the folder's name, or its name is like the project or the repository.</li>
          <li>You choose: link a whole Compose stack (all its services, also ones added later) or one container. A link is by name, so a rebuilt container stays linked.</li>
          <li>Already linked on the server: a container with the label <span className="font-mono" dir="ltr">aicommander.project=&lt;project slug&gt;</span> shows as linked by itself.</li>
          <li>The agents are told which containers are this project's.</li>
        </ol>
      </details>
      {busy && !v && <Loading label="Reading the servers…" />}
      {v && (
        <>
          <ul className="flex flex-col gap-0.5" aria-label="Servers read">
            {v.sources.length === 0 && <li className="font-body text-body-sm text-on-surface-variant">No servers yet. Add one on <Link className="underline" to="/infra">Servers &amp; Docker</Link>, or set this project's server as its work location.</li>}
            {v.sources.map((s) => (
              <li key={s.source} className="flex items-start gap-gutter-xs font-body text-body-sm">
                <Icon name={s.ok ? "check_circle" : "warning"} size={16} className={`mt-0.5 ${s.ok ? "text-success" : "text-warning"}`} />
                <span><span className="font-label text-label-md">{s.displayName}: </span>{s.detail}</span>
              </li>
            ))}
          </ul>
          {v.containers.length > 0 && (
            <label className="flex items-center gap-gutter-xs font-body text-body-sm">
              <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show every container{hidden > 0 && !all ? ` (${hidden} more without a hint)` : ""}
            </label>
          )}
          {groups.length === 0 && v.sources.length > 0 && <p className="font-body text-body-sm text-on-surface-variant">{v.containers.length ? 'Nothing looks like this project\'s. Tick "Show every container" to choose by hand.' : "No containers were found."}</p>}
          {groups.map((g) => (
            <section key={g.source} className="flex flex-col gap-gutter-xs" aria-label={nameOf(g.source)}>
              <h3 className="flex items-center gap-gutter-xs font-title text-title-sm"><Icon name="dns" size={16} /> {nameOf(g.source)}</h3>
              {g.stacks.map((st) => {
                const stackLink: ContainerLink | null = st.stack ? { source: g.source, kind: "stack", name: st.stack } : null;
                return (
                  <div key={st.stack ?? "-"} className="rounded-md border border-outline-variant">
                    <div className="flex items-center gap-gutter-xs flex-wrap px-gutter-sm py-1.5 bg-surface-container-low rounded-t-md">
                      <Icon name="stacks" size={16} />
                      <span className="font-label text-label-md">{st.stack ? <>Compose project <span className="font-mono" dir="ltr">{st.stack}</span></> : "Without Compose"}</span>
                      {stackLink && (
                        <Button variant={has(stackLink) ? "secondary" : "primary"} className="ms-auto !py-1" disabled={busy} onClick={() => toggle(stackLink)}>
                          <Icon name={has(stackLink) ? "link_off" : "link"} size={16} /> {has(stackLink) ? "Unlink stack" : "Link whole stack"}
                        </Button>
                      )}
                    </div>
                    <ul className="divide-y divide-outline-variant">
                      {st.rows.map((c) => {
                        const one: ContainerLink = { source: c.source, kind: "container", name: c.name };
                        return (
                          <li key={c.name} className="px-gutter-sm py-1.5 flex flex-wrap items-center gap-gutter-xs font-body text-body-sm">
                            <span className="font-mono" dir="ltr">{c.name}</span>
                            <Badge tone={stateTone(c.state)} dot>{c.state}</Badge>
                            {c.linked && <Badge tone="primary">{c.linked === "stack" ? "linked with its stack" : c.linked === "label" ? "linked by its label" : "linked"}</Badge>}
                            {!c.linked && c.score >= 60 && <Badge tone="tertiary">suggested</Badge>}
                            <span className="text-on-surface-variant font-mono text-mono-sm truncate max-w-full" dir="ltr">{c.image}</span>
                            {c.linked !== "stack" && c.linked !== "label" && (
                              <Button variant="ghost" className="ms-auto !py-1" disabled={busy} onClick={() => toggle(one)}>
                                <Icon name={has(one) ? "link_off" : "link"} size={16} /> {has(one) ? "Unlink" : "Link"}
                              </Button>
                            )}
                            {c.hints.length > 0 && <p className="basis-full text-on-surface-variant text-body-sm">{c.hints.join(" · ")}</p>}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </section>
          ))}
          {missing.length > 0 && (
            <div className="flex flex-col gap-0.5">
              <p className="font-label text-label-md">Linked, but not seen right now</p>
              {missing.map((l) => (
                <p key={`${l.source}|${l.kind}|${l.name}`} className="flex items-center gap-gutter-xs font-body text-body-sm">
                  <span className="font-mono" dir="ltr">{l.name}</span> <span className="text-on-surface-variant">({l.kind === "stack" ? "stack" : "container"} on {nameOf(l.source)})</span>
                  <Button variant="ghost" className="!py-1" disabled={busy} onClick={() => toggle(l)}>Unlink</Button>
                </p>
              ))}
            </div>
          )}
          {v.updatedAt && <p className="font-label text-label-sm text-on-surface-variant">Links last changed {when(v.updatedAt)}</p>}
        </>
      )}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Panel>
  );
}

const KIND_LABEL: Record<WorkspaceDiscovery["found"][number]["kind"], string> = {
  "root-instructions": "Instructions (CLAUDE.md, AGENTS.md)",
  agent: "Agents",
  skill: "Skills",
  rule: "Rules",
  command: "Commands",
  other: "Notes in .claude",
};
const KINDS = Object.keys(KIND_LABEL) as Array<keyof typeof KIND_LABEL>;
const kb = (n: number) => (n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`);

/**
 * What is already in the project's folder, read over the same login (nothing there changes).
 * The owner ticks what to copy into Commander: by default the project's own CLAUDE.md and
 * .claude files. Docs, records, settings, hooks, worktrees and branches stay on the server.
 */
export function FolderDiscovery({ projectId, refreshKey = 0, onImported }: { projectId: string; refreshKey?: number; onImported?: (r: ImportFromWorkspaceResult) => void }) {
  const [d, setD] = useState<WorkspaceDiscovery | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"scan" | "import" | null>("scan");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<ImportFromWorkspaceResult | null>(null);

  const scan = async () => {
    setBusy("scan");
    setError(null);
    try {
      const v = await api.discoverWorkspace(projectId);
      setD(v);
      setPicked(new Set(v.found.filter((f) => f.suggested).map((f) => f.path)));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => {
    setResult(null);
    void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, refreshKey]);

  async function doImport() {
    setBusy("import");
    setError(null);
    try {
      const r = await api.importFromWorkspace(projectId, [...picked]);
      setResult(r);
      onImported?.(r);
      const v = await api.discoverWorkspace(projectId).catch(() => null);
      if (v) setD(v);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  const toggle = (paths: string[], on: boolean) =>
    setPicked((cur) => {
      const n = new Set(cur);
      for (const p of paths) (on ? n.add(p) : n.delete(p));
      return n;
    });
  const hasHooks = d?.stays.some((x) => x.path === ".claude/hooks/") ?? false;
  const agents = d?.found.filter((f) => f.kind === "agent").length ?? 0;

  return (
    <Panel title="What is already in this folder" actions={d?.state === "ok" && <Badge tone={d.found.length ? "primary" : "neutral"} dot>{d.found.length ? `${d.found.length} steering file${d.found.length === 1 ? "" : "s"}${agents ? `, ${agents} agent${agents === 1 ? "" : "s"}` : ""}` : "nothing to import"}</Badge>}>
      <p className="font-body text-body-sm text-on-surface-variant">Commander reads the folder (names and sizes only) and lists what it finds. Import copies the files you tick into Commander as a snapshot; nothing in the folder is changed. Import again any time to refresh it.</p>
      {busy === "scan" && !d && <Loading />}
      {d && <p className="font-body text-body-sm" data-testid="discover-detail">{d.detail}</p>}
      {d?.state === "ok" && d.found.length > 0 && (
        <div className="flex flex-col gap-gutter-sm" aria-label="Files to import">
          <div className="flex flex-wrap items-center gap-gutter-sm">
            <Button variant="ghost" onClick={() => toggle(d.found.map((f) => f.path), true)}>Select all</Button>
            <Button variant="ghost" onClick={() => setPicked(new Set())}>Select none</Button>
            <span className="font-label text-label-sm text-on-surface-variant">{picked.size} selected</span>
          </div>
          {KINDS.map((k) => {
            const items = d.found.filter((f) => f.kind === k);
            if (!items.length) return null;
            const all = items.every((f) => picked.has(f.path));
            return (
              <fieldset key={k} className="rounded-md border border-outline-variant p-gutter-sm">
                <legend className="px-1 font-label text-label-md">
                  <label className="flex items-center gap-gutter-xs">
                    <input type="checkbox" checked={all} onChange={(e) => toggle(items.map((f) => f.path), e.target.checked)} aria-label={`All ${KIND_LABEL[k]}`} />
                    {KIND_LABEL[k]} ({items.length})
                  </label>
                </legend>
                <ul className="flex flex-col gap-0.5 max-h-64 overflow-y-auto">
                  {items.map((f) => (
                    <li key={f.path}>
                      <label className="flex items-center gap-gutter-xs font-body text-body-sm">
                        <input type="checkbox" checked={picked.has(f.path)} onChange={(e) => toggle([f.path], e.target.checked)} />
                        <span className="font-mono text-mono-sm break-all" dir="ltr">{f.path}</span>
                        <span className="text-on-surface-variant shrink-0">{kb(f.bytes)}</span>
                        {f.imported && <Badge tone="success">imported</Badge>}
                        {!f.suggested && <Badge>not ticked by default</Badge>}
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            );
          })}
          {d.found.some((f) => !f.suggested) && <p className="font-label text-label-sm text-on-surface-variant">Copies deeper in the tree (other apps, archive) are listed but not ticked: tick them only if they guide this project.</p>}
          <div className="flex flex-wrap items-center gap-gutter-sm">
            <Button variant="primary" disabled={busy !== null || picked.size === 0} onClick={() => void doImport()}><Icon name="upload_file" size={16} /> {busy === "import" ? "Importing…" : `Import ${picked.size} file${picked.size === 1 ? "" : "s"}`}</Button>
            <Button variant="ghost" disabled={busy !== null} onClick={() => void scan()}>Scan again</Button>
          </div>
          {d.lastImport && <p className="font-label text-label-sm text-on-surface-variant">Last import: {when(d.lastImport.at)}, {d.lastImport.documents} file(s){d.lastImport.commit ? ` at ${d.lastImport.commit.slice(0, 7)}` : ""}. A new import replaces it.</p>}
        </div>
      )}
      {d?.state === "ok" && d.found.length === 0 && <Button variant="ghost" disabled={busy !== null} onClick={() => void scan()}>Scan again</Button>}
      {result && (
        <p role="status" className="enter-up font-body text-body-sm text-success">
          Imported {result.documents} file{result.documents === 1 ? "" : "s"}{result.agents ? ` (${result.agents} agent${result.agents === 1 ? "" : "s"})` : ""}{result.skipped.length ? `, skipped ${result.skipped.length}` : ""}{result.redactions ? `, ${result.redactions} secret value(s) redacted` : ""}.
          {result.skipped.length > 0 && <span className="block font-mono text-mono-sm text-on-surface-variant" dir="ltr">{result.skipped.map((x) => `${x.path}: ${x.reason}`).join("; ")}</span>}
        </p>
      )}
      {d?.state === "ok" && (d.stays.length > 0 || d.git || d.worktrees.length > 0) && (
        <details className="rounded-md bg-surface-container px-gutter-md py-gutter-sm">
          <summary className="font-label text-label-md cursor-pointer">Stays on the server ({d.stays.length + (d.worktrees.length ? 1 : 0) + (d.git ? 1 : 0)})</summary>
          <ul className="mt-gutter-xs flex flex-col gap-1">
            {d.stays.map((x) => (
              <li key={x.path} className="font-body text-body-sm"><span className="font-mono" dir="ltr">{x.path}</span>{x.files !== null ? ` (${x.files} files)` : ""}: {x.what}</li>
            ))}
            {d.worktrees.length > 0 && <li className="font-body text-body-sm"><span className="font-mono" dir="ltr">.claude/worktrees/</span> ({d.worktrees.length}): the agents' own working copies. Not imported.</li>}
            {d.git && (
              <li className="font-body text-body-sm">
                git: on <span className="font-mono" dir="ltr">{d.git.branch ?? "detached"}</span>{d.git.head ? ` at ${d.git.head.slice(0, 7)}` : ""}, {d.git.local.length} local and {d.git.remote.length} remote branch(es).
                {d.git.records.length > 0 && <> Record branches, kept on GitHub: <span className="font-mono" dir="ltr">{d.git.records.slice(0, 12).join(", ")}{d.git.records.length > 12 ? ", …" : ""}</span>.</>}
              </li>
            )}
          </ul>
        </details>
      )}
      {hasHooks && (
        <p className="font-body text-body-sm flex items-start gap-gutter-xs text-warning">
          <Icon name="warning" size={16} className="mt-0.5 shrink-0" />
          <span>This project guards its own sessions with hooks and settings in .claude. Commander's sessions do not load them, so those guards do not apply to work Commander starts here: keep this project's access read-only in Commander until you decide otherwise. The project's own sessions keep working as they are.</span>
        </p>
      )}
      {d?.git?.otherOwner && <p className="font-body text-body-sm text-on-surface-variant">The folder belongs to another user than this login. Commander can read it; to pull or work there from Commander, use the login that owns it.</p>}
      {d?.truncated && <p className="font-label text-label-sm text-warning">The list was cut short: the folder is very large.</p>}
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Panel>
  );
}
