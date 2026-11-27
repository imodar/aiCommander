import type { AgentsMode, CentralAgentMeta, ProjectTeamView } from "@aicommander/contracts";
import { useState, type FormEvent, type ReactNode } from "react";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { useObserved } from "../lib/hooks";
import { Badge, Button, Card, ErrorState, Icon, Loading, StateBox } from "./ui";

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));

const MODES: { mode: AgentsMode; title: string; text: string }[] = [
  { mode: "central", title: "Central agents", text: "The agents kept in Commander's central library, plus your Agent Studio team members." },
  { mode: "project", title: "The project's own agents", text: "The agents in the project's .claude/agents files, from its last import. Commander never edits them." },
  { mode: "none", title: "No agents", text: "The orchestrator works alone." },
];

export const modeLabel: Record<ProjectTeamView["agents"]["effective"], string> = {
  central: "Central agents",
  project: "The project's own agents",
  none: "No agents",
  legacy: "Not chosen yet (team members and the project's agents)",
};

/**
 * Which agents the orchestrator may use in this project: exactly one place. When an import
 * finds agents in the project's files that the owner has not decided about, this asks.
 */
export function AgentsChoice({ projectId, compact, onChanged }: { projectId: string; compact?: boolean; onChanged?: (v: ProjectTeamView) => void }) {
  const [load, reload] = useObserved((s) => api.team(projectId, s), [projectId]);
  const [busy, setBusy] = useState<AgentsMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (load.state === "loading") return <Loading />;
  if (load.state === "error") return <ErrorState error={load.error} onRetry={reload} what="the project's agents choice" />;
  if (!load.data) return null;
  const a = load.data.agents;

  async function choose(mode: AgentsMode) {
    setBusy(mode);
    setError(null);
    try {
      const v = await api.setAgentsMode(projectId, mode);
      reload();
      onChanged?.(v);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="rounded-3xl p-gutter-lg flex flex-col gap-gutter-md" aria-label="Agents for this project">
      <div className="flex flex-wrap items-baseline gap-gutter-sm">
        <h2 className="font-title text-title-md">Agents for this project</h2>
        <Badge tone={a.mode ? "primary" : "neutral"}>{modeLabel[a.effective]}</Badge>
      </div>
      {a.needsChoice && (
        <div role="status" className="rounded-2xl bg-tertiary-container text-on-tertiary-container p-gutter-md flex items-start gap-gutter-sm">
          <Icon name="warning" />
          <p className="font-body text-body-md">
            The project's files define {a.projectAgentsFound} agent{a.projectAgentsFound === 1 ? "" : "s"}. Choose which ones work on it: the central agents or the project's own. Only one set is used, so they never mix.
          </p>
        </div>
      )}
      {!compact && (
        <p className="font-body text-body-sm text-on-surface-variant">
          Commander starts Claude Code with no settings files, so a project's own agents folder is never loaded unless you choose it here. Nothing in the project's repository is renamed or changed.
        </p>
      )}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-gutter-sm" role="radiogroup" aria-label="Agents source">
        {MODES.map((m) => {
          const disabled = m.mode === "project" && a.projectAgentsFound === 0;
          const on = a.mode === m.mode;
          const count = m.mode === "central" ? `${a.centralAgents} in the library` : m.mode === "project" ? `${a.projectAgentsFound} found` : "";
          return (
            <button
              key={m.mode}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled || busy !== null}
              onClick={() => void choose(m.mode)}
              className={`press text-start rounded-2xl p-gutter-md border flex flex-col gap-gutter-xs ${on ? "border-primary bg-primary-container text-on-primary-container" : "border-outline-variant bg-surface hover:bg-surface-container"} disabled:opacity-60`}
            >
              <span className="font-title text-title-sm flex items-center gap-gutter-xs">{on && <Icon name="check_circle" size={16} />}{m.title}</span>
              <span className="font-body text-body-sm">{m.text}</span>
              {count && <span className="font-label text-label-sm text-on-surface-variant">{busy === m.mode ? "Saving…" : count}</span>}
            </button>
          );
        })}
      </div>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}

// ---- tree --------------------------------------------------------------------------

export interface TreeNode<T> {
  name: string;
  folders: Map<string, TreeNode<T>>;
  items: T[];
}

/** Groups items by their folder path (everything before the file name). */
export function buildTree<T>(items: T[], pathOf: (t: T) => string[]): TreeNode<T> {
  const root: TreeNode<T> = { name: "", folders: new Map(), items: [] };
  for (const it of items) {
    let node = root;
    for (const seg of pathOf(it)) {
      let next = node.folders.get(seg);
      if (!next) node.folders.set(seg, (next = { name: seg, folders: new Map(), items: [] }));
      node = next;
    }
    node.items.push(it);
  }
  return root;
}

const countItems = <T,>(n: TreeNode<T>): number => n.items.length + [...n.folders.values()].reduce((s, f) => s + countItems(f), 0);

/** A folder tree that folds; small top-level folders open by default. */
export function FolderTree<T>({ node, render, depth = 0 }: { node: TreeNode<T>; render: (t: T) => ReactNode; depth?: number }) {
  const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="flex flex-col gap-gutter-sm">
      {node.items.length > 0 && <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-gutter-md">{node.items.map((it) => render(it))}</div>}
      {folders.map((f) => (
        <details key={f.name} open={depth === 0 && countItems(f) <= 12} className="rounded-2xl border border-outline-variant">
          <summary className="cursor-pointer px-gutter-md py-gutter-sm font-label text-label-md flex items-center gap-gutter-xs">
            <Icon name="folder" size={16} /> <span className="font-mono text-mono-sm break-all">{f.name}</span>
            <span className="text-on-surface-variant">· {countItems(f)}</span>
          </summary>
          <div className="p-gutter-md pt-0">
            <FolderTree node={f} render={render} depth={depth + 1} />
          </div>
        </details>
      ))}
    </div>
  );
}

/** Names that appear more than once: only one of them can be delegated to. */
export function duplicateNames<T>(items: T[], key: (t: T) => string): Set<string> {
  const seen = new Map<string, number>();
  for (const it of items) seen.set(key(it), (seen.get(key(it)) ?? 0) + 1);
  return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
}

// ---- central library ------------------------------------------------------------------

const TEMPLATE = "---\nname: reviewer\ndescription: Reviews changes for bugs and security issues\nmodel: sonnet\ntools: Read, Grep, Glob\n---\n\nYou review the changes you are given. Quote the file and line for every finding.\n";
const input = "px-gutter-md py-1.5 rounded-2xl bg-surface border border-outline-variant font-body text-body-md focus-visible:ring-2 focus-visible:ring-primary";

/** The central agents library: agent files kept in Commander, in folders, shared by the projects that choose them. */
export function CentralLibrary() {
  const [load, reload] = useObserved((s) => api.centralAgents(s), []);
  const [editing, setEditing] = useState<{ id: string | null; path: string; markdown: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const agents = load.state === "ready" ? (load.data ?? []) : [];
  const dups = duplicateNames(agents, (a) => a.name.toLowerCase());

  async function open(a: CentralAgentMeta) {
    setError(null);
    try {
      const doc = (await api.centralAgent(a.id)).data;
      if (!doc) throw new Error("agent not found");
      setEditing({ id: a.id, path: doc.meta.path, markdown: doc.markdown });
    } catch (e) {
      setError(errText(e));
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setBusy(true);
    setError(null);
    try {
      if (editing.id) await api.updateCentralAgent(editing.id, { path: editing.path.trim(), markdown: editing.markdown });
      else await api.createCentralAgent({ path: editing.path.trim(), markdown: editing.markdown });
      setEditing(null);
      reload();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setError(null);
    try {
      await api.deleteCentralAgent(id);
      setEditing(null);
      reload();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-gutter-sm" aria-labelledby="central-agents">
      <div className="flex flex-wrap items-baseline gap-gutter-sm">
        <h2 id="central-agents" className="font-title text-title-md">Central agents</h2>
        <span className="font-label text-label-sm text-on-surface-variant">kept in Commander · used by projects that choose central agents</span>
        <span className="flex-1" />
        {!editing && <Button className="py-0.5" onClick={() => setEditing({ id: null, path: "general/reviewer.md", markdown: TEMPLATE })}><Icon name="add" /> New agent</Button>}
      </div>
      {load.state === "loading" && <Loading />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="the central agents" />}
      {dups.size > 0 && (
        <p role="status" className="font-body text-body-sm text-on-surface-variant flex items-center gap-gutter-xs">
          <Icon name="warning" size={16} /> Some names repeat ({[...dups].join(", ")}). The orchestrator gets the first one by path; rename the others to use them.
        </p>
      )}
      {editing && (
        <Card className="rounded-3xl p-gutter-lg">
          <form onSubmit={save} className="flex flex-col gap-gutter-sm" aria-label={editing.id ? "Edit central agent" : "New central agent"}>
            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-sm text-on-surface-variant">Path in the library (folders allowed)</span>
              <input className={`${input} font-mono`} value={editing.path} maxLength={240} onChange={(e) => setEditing({ ...editing, path: e.target.value })} />
            </label>
            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-sm text-on-surface-variant">The agent file (frontmatter: name, description, model, tools; then its instructions)</span>
              <textarea className={`${input} font-mono text-mono-sm`} rows={12} dir="auto" value={editing.markdown} onChange={(e) => setEditing({ ...editing, markdown: e.target.value })} />
            </label>
            {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
            <div className="flex flex-wrap justify-end gap-gutter-sm">
              {editing.id && <Button type="button" variant="ghost" disabled={busy} onClick={() => void remove(editing.id!)}>Delete</Button>}
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={busy || !editing.path.trim() || !editing.markdown.trim()}>{busy ? "Saving…" : "Save"}</Button>
            </div>
          </form>
        </Card>
      )}
      {!editing && error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
      {load.state === "ready" && agents.length === 0 && !editing && (
        <StateBox icon="smart_toy" title="No central agents yet">Add one here, or copy a project's agents into the library from its Agent Studio page.</StateBox>
      )}
      {agents.length > 0 && (
        <FolderTree
          node={buildTree(agents, (a) => a.path.split("/").slice(0, -1))}
          render={(a) => (
            <Card as="article" key={a.id} className="rounded-3xl p-gutter-md flex flex-col gap-gutter-xs min-w-0" aria-label={`Central agent ${a.name}`}>
              <div className="flex items-start gap-gutter-sm min-w-0">
                <Icon name="smart_toy" />
                <div className="min-w-0 flex-1">
                  <h3 className="font-title text-title-sm truncate">{a.name}</h3>
                  <p className="font-mono text-mono-sm text-on-surface-variant break-all">{a.path}</p>
                </div>
                <Button className="py-0.5" onClick={() => void open(a)} aria-label={`Edit ${a.name}`}><Icon name="edit" /></Button>
              </div>
              <p className="font-body text-body-sm">{a.description || <span className="text-on-surface-variant">No description.</span>}</p>
              <div className="flex flex-wrap gap-gutter-xs">
                {a.model && <Badge>{a.model}</Badge>}
                {dups.has(a.name.toLowerCase()) && <Badge tone="warning">name repeats</Badge>}
                {a.copiedFrom && <Badge tone="neutral" title={a.copiedFrom.path}>copied from a project</Badge>}
              </div>
            </Card>
          )}
        />
      )}
    </section>
  );
}
