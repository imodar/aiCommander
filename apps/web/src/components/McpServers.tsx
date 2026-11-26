import type { McpServer } from "@aicommander/contracts";
import { useState, type FormEvent } from "react";
import { ApiRequestError } from "../api/client";
import { api } from "../api/endpoints";
import { relativeTime } from "../lib/format";
import { useObserved, useOwnerEvents } from "../lib/hooks";
import { Badge, Button, Card, ErrorState, Icon, Loading, type Tone } from "./ui";

const tone: Record<McpServer["status"]["state"], Tone> = { ok: "success", failing: "error", unknown: "neutral" };
const input = "px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md min-w-0";
const errText = (e: unknown) => (e instanceof ApiRequestError ? e.error.message : String(e));
const ROLE_CHOICES = ["advisor", "orchestrator", "worker"];

/** "NAME=value" lines to a record. Values are secrets and never displayed again. */
function parsePairs(text: string, sep: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(sep);
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + sep.length).trim();
  }
  return out;
}

function ServerRow({ s, onChanged }: { s: McpServer; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = (fn: () => Promise<unknown>) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const toggleRole = (r: string) => act(() => api.updateMcpServer(s.id, { roles: s.roles.includes(r) ? s.roles.filter((x) => x !== r) : [...s.roles, r] }));
  return (
    <Card as="article" className="p-gutter-md flex flex-col gap-gutter-xs border border-outline-variant">
      <div className="flex flex-wrap items-center justify-between gap-gutter-sm">
        <h3 className="font-title text-title-sm flex items-center gap-gutter-xs"><Icon name={s.transport === "http" ? "language" : "terminal"} className="text-on-surface-variant" /> {s.name}</h3>
        <div className="flex flex-wrap gap-gutter-xs">
          <Badge>{s.transport}</Badge>
          {!s.enabled && <Badge tone="warning">disabled</Badge>}
          <Badge tone={tone[s.status.state]} dot>{s.status.state}</Badge>
        </div>
      </div>
      <dl className="grid gap-gutter-xs font-body text-body-sm sm:grid-cols-[8rem_1fr]">
        <dt className="text-on-surface-variant">{s.transport === "http" ? "URL" : "Command"}</dt>
        <dd className="font-mono text-mono-sm break-all">{s.transport === "http" ? s.url : [s.command, ...(s.args ?? [])].join(" ")}</dd>
        {(s.headerNames.length > 0 || s.envNames.length > 0) && (
          <>
            <dt className="text-on-surface-variant">Secrets</dt>
            <dd className="flex flex-wrap gap-gutter-xs">{[...s.headerNames, ...s.envNames].map((n) => <Badge key={n}>{n}</Badge>)}</dd>
          </>
        )}
        <dt className="text-on-surface-variant">Last test</dt>
        <dd>
          {s.status.detail ?? "Unknown"}
          {s.status.serverName ? ` (${s.status.serverName}${s.status.serverVersion ? ` ${s.status.serverVersion}` : ""})` : ""}
          {s.status.checkedAt ? `, ${relativeTime(s.status.checkedAt)}` : ""}
        </dd>
        {s.status.tools && s.status.tools.length > 0 && (
          <>
            <dt className="text-on-surface-variant">Tools</dt>
            <dd className="flex flex-wrap gap-gutter-xs">{s.status.tools.slice(0, 20).map((t) => <Badge key={t}>{t}</Badge>)}{s.status.tools.length > 20 && <Badge>+{s.status.tools.length - 20}</Badge>}</dd>
          </>
        )}
        <dt className="text-on-surface-variant">Used by</dt>
        <dd className="flex flex-wrap gap-gutter-xs">
          {ROLE_CHOICES.map((r) => (
            <label key={r} className="flex items-center gap-gutter-xs font-label text-label-md">
              <input type="checkbox" checked={s.roles.includes(r)} disabled={busy} onChange={() => void toggleRole(r)()} /> {r}
            </label>
          ))}
        </dd>
      </dl>
      <div className="flex flex-wrap gap-gutter-xs">
        <Button disabled={busy} onClick={() => void act(() => api.testMcpServer(s.id))()}><Icon name="sync" /> {busy ? "Working…" : "Test"}</Button>
        <Button disabled={busy} onClick={() => void act(() => api.updateMcpServer(s.id, { enabled: !s.enabled }))()}>{s.enabled ? "Disable" : "Enable"}</Button>
        <Button disabled={busy} onClick={() => window.confirm?.(`Remove MCP server “${s.name}”?`) !== false && void act(() => api.removeMcpServer(s.id))()}>Remove</Button>
      </div>
      {error && <p role="alert" className="font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}

function AddServer({ allowedCommands, disabled, onAdded }: { allowedCommands: string[]; disabled: boolean; onAdded: () => void }) {
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState(allowedCommands[0] ?? "");
  const [args, setArgs] = useState("");
  const [secrets, setSecrets] = useState("");
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setState({ busy: true, error: null });
    try {
      await api.createMcpServer(
        transport === "http"
          ? { name, transport, url, headers: parsePairs(secrets, ":") }
          : { name, transport, command, args: args.split(" ").filter(Boolean), env: parsePairs(secrets, "=") },
      );
      setName("");
      setUrl("");
      setArgs("");
      setSecrets("");
      setState({ busy: false, error: null });
      onAdded();
    } catch (err) {
      setState({ busy: false, error: errText(err) });
    }
  };
  return (
    <form className="flex flex-col gap-gutter-xs border-t border-outline-variant pt-gutter-sm" onSubmit={(e) => void submit(e)}>
      <div className="flex flex-wrap items-end gap-gutter-sm">
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Type</span>
          <select className={input} value={transport} onChange={(e) => setTransport(e.target.value as "http" | "stdio")}>
            <option value="http">Remote (HTTP)</option>
            <option value="stdio" disabled={allowedCommands.length === 0}>Local command (stdio)</option>
          </select>
        </label>
        <label className="flex flex-col gap-gutter-xs">
          <span className="font-label text-label-sm text-on-surface-variant">Name</span>
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. github-docs" maxLength={80} />
        </label>
        {transport === "http" ? (
          <label className="flex flex-col gap-gutter-xs grow">
            <span className="font-label text-label-sm text-on-surface-variant">URL</span>
            <input className={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/mcp" />
          </label>
        ) : (
          <>
            <label className="flex flex-col gap-gutter-xs">
              <span className="font-label text-label-sm text-on-surface-variant">Command</span>
              <select className={input} value={command} onChange={(e) => setCommand(e.target.value)}>
                {allowedCommands.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-gutter-xs grow">
              <span className="font-label text-label-sm text-on-surface-variant">Arguments</span>
              <input className={input} value={args} onChange={(e) => setArgs(e.target.value)} />
            </label>
          </>
        )}
      </div>
      <label className="flex flex-col gap-gutter-xs">
        <span className="font-label text-label-sm text-on-surface-variant">
          {transport === "http" ? "Secret headers, one per line (Authorization: Bearer …)" : "Secret environment, one per line (NAME=value)"}
        </span>
        <textarea className={`${input} font-mono text-mono-sm`} rows={2} value={secrets} onChange={(e) => setSecrets(e.target.value)} autoComplete="off" spellCheck={false} />
      </label>
      <div>
        <Button type="submit" variant="primary" disabled={disabled || state.busy || !name.trim() || (transport === "http" ? !url : !command)}><Icon name="add" /> Add MCP server</Button>
      </div>
      <p className="font-label text-label-sm text-on-surface-variant">
        Secret values are stored encrypted and never shown again. Local commands can only be ones the server owner listed in mcpCommands of AICOMMANDER_RUNTIMES_FILE.
      </p>
      {state.error && <p role="alert" className="font-body text-body-sm text-error">{state.error}</p>}
    </form>
  );
}

/** MCP servers Commander's own agents may use (not the endpoint published to ChatGPT). */
export function McpServers() {
  const [load, reload] = useObserved((s) => api.mcpServers(s), []);
  useOwnerEvents((t) => (t === "ready" || t === "mcp.changed") && reload());
  const v = load.state === "ready" ? load.data : null;
  return (
    <Card className="p-gutter-lg flex flex-col gap-gutter-sm">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-md"><Icon name="hub" className="text-on-surface-variant" /> MCP servers for agents</h2>
      <p className="font-body text-body-sm text-on-surface-variant">Tools the advisor, orchestrator and workers may use. Each server is tested with an MCP handshake before you rely on it.</p>
      {load.state === "loading" && <Loading label="Reading MCP servers…" />}
      {load.state === "error" && <ErrorState error={load.error} onRetry={reload} what="MCP servers" />}
      {v && !v.storeConfigured && <p className="font-body text-body-sm text-warning">The secret store is not set up (AICOMMANDER_SECRETS_DIR), so servers cannot be added yet.</p>}
      {v && v.servers.length === 0 && <p className="font-body text-body-sm text-on-surface-variant">No MCP servers yet.</p>}
      {v && v.servers.map((s) => <ServerRow key={`${s.id}:${s.updatedAt}:${s.status.checkedAt ?? ""}`} s={s} onChanged={reload} />)}
      {v && <AddServer allowedCommands={v.allowedCommands} disabled={!v.storeConfigured} onAdded={reload} />}
    </Card>
  );
}
