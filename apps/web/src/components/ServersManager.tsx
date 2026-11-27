import { useEffect, useState, type FormEvent } from "react";
import { ApiRequestError, del, get, post, seg } from "../api/client";
import { Badge, Button, Card, Icon } from "./ui";

/*
 * Add or remove monitored servers (owner only, /api/monitoring/servers).
 * Each server runs its own read-only host bridge; Commander only reads from
 * it. The bridge token is checked against the bridge before it is saved,
 * then kept encrypted on the server and never shown again. Servers from the
 * server's config file are listed but managed there.
 */

interface ManagedServer {
  id: string;
  displayName: string;
  bridge: string;
  managedBy: "config" | "ui";
}
interface ServersView {
  canManage: boolean;
  servers: ManagedServer[];
}

const input = "px-gutter-sm py-gutter-xs rounded bg-surface-container-lowest border border-outline-variant font-body text-body-md min-w-0";
const errText = (e: unknown) => (e instanceof ApiRequestError ? e.error.message : String(e));

export function ServersManager({ onChanged }: { onChanged?: () => void }) {
  const [view, setView] = useState<ServersView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ id: "", displayName: "", bridge: "", token: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = (signal?: AbortSignal) =>
    get<{ data: ServersView }>("/api/monitoring/servers", signal)
      .then((r) => {
        setView(r.data);
        setLoadError(null);
      })
      .catch((e: unknown) => {
        if (!signal?.aborted) setLoadError(errText(e));
      });

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, []);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post("/api/monitoring/servers", { ...form, id: form.id.trim().toLowerCase() });
      setForm({ id: "", displayName: "", bridge: "", token: "" });
      setOpen(false);
      await load();
      onChanged?.();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await del<{ data: ServersView }>(`/api/monitoring/servers/${seg(id)}`);
      setView(r.data.data);
      onChanged?.();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return null; // older server without management routes: the read-only view still works
  if (!view) return null;
  return (
    <Card aria-label="Manage servers">
      <div className="flex items-center justify-between gap-gutter-sm flex-wrap">
        <h2 className="font-headline text-title-md flex items-center gap-gutter-xs">
          <Icon name="dns" /> Optional: live metrics (host bridge)
        </h2>
        {view.canManage && !open && (
          <Button variant="primary" onClick={() => setOpen(true)}>
            <Icon name="add" size={16} /> Add server
          </Button>
        )}
      </div>
      <p className="mt-gutter-xs font-body text-body-sm text-on-surface-variant">You can skip this. It is only for live CPU, memory, disk and container health graphs, and needs a small extra program (the host bridge) installed on the server. Projects, folders, git and Docker containers work with the SSH server above alone.</p>
      <ul className="mt-gutter-sm flex flex-col divide-y divide-outline-variant">
        {view.servers.map((s) => (
          <li key={s.id} className="py-gutter-xs flex items-center gap-gutter-sm flex-wrap font-body text-body-md">
            <span className="font-medium">{s.displayName}</span>
            <span className="font-mono text-body-sm text-on-surface-variant">{s.bridge}</span>
            <Badge tone={s.managedBy === "ui" ? "primary" : "neutral"}>{s.managedBy === "ui" ? "added here" : "config file"}</Badge>
            {s.managedBy === "ui" && (
              <Button variant="ghost" className="ms-auto" disabled={busy} onClick={() => void remove(s.id)} aria-label={`Remove ${s.displayName}`}>
                Remove
              </Button>
            )}
          </li>
        ))}
        {view.servers.length === 0 && <li className="py-gutter-xs text-on-surface-variant">No servers yet.</li>}
      </ul>
      {!view.canManage && <p className="mt-gutter-xs text-body-sm text-on-surface-variant">Adding servers needs the secret store on the server (AICOMMANDER_SECRETS_DIR), which keeps each bridge token encrypted.</p>}
      {open && (
        <form onSubmit={add} className="mt-gutter-sm grid gap-gutter-sm sm:grid-cols-2">
          <label className="flex flex-col gap-1 font-label text-label-md">
            Name
            <input className={input} value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="Production" required maxLength={100} />
          </label>
          <label className="flex flex-col gap-1 font-label text-label-md">
            Id (lowercase, digits, -)
            <input className={`${input} font-mono`} value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} placeholder="prod" required pattern="[a-z][a-z0-9-]{0,39}" />
          </label>
          <label className="flex flex-col gap-1 font-label text-label-md">
            Bridge address
            <input className={`${input} font-mono`} value={form.bridge} onChange={(e) => setForm({ ...form, bridge: e.target.value })} placeholder="tcp:10.0.0.5:9300 or unix:/run/bridge/bridge.sock" required />
          </label>
          <label className="flex flex-col gap-1 font-label text-label-md">
            Bridge token
            <input className={`${input} font-mono`} type="password" autoComplete="off" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} required minLength={32} />
          </label>
          <p className="sm:col-span-2 text-body-sm text-on-surface-variant">
            Read-only: Commander only reads metrics and containers through the server's host bridge. Use a private or VPN address (WireGuard, Tailscale) or an SSH tunnel; public addresses and hostnames are refused. The token is checked first, then stored encrypted and never shown again.
          </p>
          {error && (
            <p role="alert" className="sm:col-span-2 text-error">
              {error}
            </p>
          )}
          <div className="sm:col-span-2 flex gap-gutter-xs">
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? "Checking…" : "Check and add"}
            </Button>
            <Button onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {!open && error && (
        <p role="alert" className="mt-gutter-xs text-error">
          {error}
        </p>
      )}
    </Card>
  );
}
