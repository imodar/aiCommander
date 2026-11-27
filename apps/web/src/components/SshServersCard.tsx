import type { HostKeyScan, SshServerCheck, SshServersView } from "@aicommander/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { api } from "../api/endpoints";
import { errText, Field, fieldClass } from "./OpsKit";
import { Badge, Button, Card, Icon } from "./ui";

/*
 * Project servers over SSH (owner only): the simple way to add a server.
 * One SSH login per server is enough for Commander to work in the project's
 * folder, browse folders, clone and pull, and read its Docker containers.
 *
 * Adding one: 1) this machine's public key goes into authorized_keys there;
 * 2) Commander reads the server's host key and shows its fingerprint, which the
 * owner compares; only that key is trusted; 3) a check shows what works.
 */

const idFrom = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[^a-z]+/, "").slice(0, 40);

export function SshServersCard() {
  const [view, setView] = useState<SshServersView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ displayName: "", id: "", destination: "", port: "" });
  const [idTouched, setIdTouched] = useState(false);
  const [scan, setScan] = useState<HostKeyScan | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [checks, setChecks] = useState<Record<string, SshServerCheck | "running">>({});
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api.sshServers().then(setView, (e: unknown) => setError(errText(e)));
  }, []);

  const id = idTouched ? form.id : idFrom(form.displayName);
  const port = form.port ? Number(form.port) : undefined;
  const reset = () => {
    setForm({ displayName: "", id: "", destination: "", port: "" });
    setIdTouched(false);
    setScan(null);
    setConfirmed(false);
  };

  async function wrap(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const readKey = (e: FormEvent) => {
    e.preventDefault();
    void wrap(async () => {
      setConfirmed(false);
      setScan(await api.scanSshHost(form.destination.trim(), port));
    });
  };
  const add = () =>
    wrap(async () => {
      const fp = scan && !scan.known ? scan.keys.find((k) => k.type === "ssh-ed25519")?.fingerprint ?? scan.keys[0]?.fingerprint : undefined;
      const s = await api.addSshServer({ id, displayName: form.displayName.trim(), destination: form.destination.trim(), ...(port ? { port } : {}), ...(fp ? { trustHostKey: fp } : {}) });
      setView(await api.sshServers());
      reset();
      setOpen(false);
      void check(s.id);
    });
  const check = async (sid: string) => {
    setChecks((c) => ({ ...c, [sid]: "running" }));
    try {
      const r = await api.checkSshServer(sid);
      setChecks((c) => ({ ...c, [sid]: r }));
    } catch (e) {
      setChecks((c) => ({ ...c, [sid]: { ok: false, steps: [{ name: "Check", ok: false, detail: errText(e) }] } }));
    }
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the key is selectable on screen */
    }
  };

  if (!view && !error) return null;
  return (
    <Card aria-label="Project servers (SSH)">
      <div className="flex items-center justify-between gap-gutter-sm flex-wrap">
        <h2 className="font-headline text-title-md flex items-center gap-gutter-xs"><Icon name="terminal" /> Your servers (SSH): add them here</h2>
        {view && !open && <Button variant="primary" onClick={() => setOpen(true)}><Icon name="add" size={16} /> Add server</Button>}
      </div>
      <p className="mt-gutter-xs font-body text-body-sm text-on-surface-variant">
        One SSH login per server is all Commander needs: through it it works in a project's folder, browses folders, clones and pulls the code, and reads the server's Docker containers (docker ps only). Use the same login you already use to reach the server. No password is stored here: Commander uses this machine's own SSH key.
      </p>
      <ol className="mt-gutter-xs list-decimal ps-gutter-lg font-body text-body-sm flex flex-col gap-0.5" aria-label="How to add a server">
        <li>Copy this machine's public key below{view && !view.publicKey ? " (press Create one first)" : ""}.</li>
        <li>On your server, with the login you use, add it as one line to <span className="font-mono" dir="ltr">~/.ssh/authorized_keys</span>. For example, paste it after running <span className="font-mono" dir="ltr">nano ~/.ssh/authorized_keys</span>.</li>
        <li>Press <strong>Add server</strong>, give it a name and the same <span className="font-mono" dir="ltr">user@address</span> you use, read its host key, check the fingerprint and add it. A check then shows what works.</li>
      </ol>

      {view && (
        <div className="mt-gutter-sm rounded-md bg-surface-container px-gutter-md py-gutter-sm flex flex-col gap-gutter-xs">
          <p className="font-label text-label-md flex items-center gap-gutter-xs"><Icon name="key" size={16} /> This machine's public key</p>
          {view.publicKey ? (
            <>
              <code className="block font-mono text-mono-sm break-all select-all bg-surface-container-lowest rounded p-gutter-xs" dir="ltr">{view.publicKey}</code>
              <div className="flex flex-wrap items-center gap-gutter-sm">
                <Button onClick={() => void copy(view.publicKey!)}>{copied ? "Copied" : "Copy"}</Button>
                <span className="font-body text-body-sm text-on-surface-variant">On each server, add this line to <span className="font-mono" dir="ltr">~/.ssh/authorized_keys</span> of the login Commander should use.</span>
              </div>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <span className="font-body text-body-sm text-on-surface-variant">This machine has no SSH key yet.</span>
              <Button disabled={busy} onClick={() => void wrap(async () => setView(await api.createSshKey()))}>Create one</Button>
            </div>
          )}
        </div>
      )}

      <ul className="mt-gutter-sm flex flex-col divide-y divide-outline-variant" aria-label="SSH servers">
        {view?.servers.map((s) => {
          const c = checks[s.id];
          return (
            <li key={s.id} className="py-gutter-xs flex flex-col gap-gutter-xs">
              <div className="flex items-center gap-gutter-sm flex-wrap font-body text-body-md">
                <span className="font-medium">{s.displayName}</span>
                <span className="font-mono text-body-sm text-on-surface-variant" dir="ltr">{s.destination}{s.port ? `:${s.port}` : ""}</span>
                {c && c !== "running" && <Badge tone={c.ok ? "success" : "warning"} dot>{c.ok ? "ready" : "needs attention"}</Badge>}
                <Button variant="ghost" className="ms-auto" disabled={c === "running"} onClick={() => void check(s.id)}><Icon name="sensors" size={16} /> {c === "running" ? "Checking…" : "Check"}</Button>
                <Button variant="ghost" disabled={busy} onClick={() => void wrap(async () => setView(await api.removeSshServer(s.id)))} aria-label={`Remove ${s.displayName}`}>Remove</Button>
              </div>
              {c && c !== "running" && (
                <ul className="flex flex-col gap-0.5 ps-gutter-sm">
                  {c.steps.map((st) => (
                    <li key={st.name} className="flex items-start gap-gutter-xs font-body text-body-sm">
                      <Icon name={st.ok ? "check_circle" : "warning"} size={16} className={`mt-0.5 ${st.ok ? "text-success" : "text-warning"}`} />
                      <span><span className="font-label text-label-md">{st.name}: </span>{st.detail}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
        {view && view.servers.length === 0 && <li className="py-gutter-xs text-body-sm text-on-surface-variant">No SSH servers yet.</li>}
      </ul>

      {open && (
        <form onSubmit={readKey} className="mt-gutter-sm grid gap-gutter-sm sm:grid-cols-2" aria-label="Add an SSH server">
          <Field label="Name"><input className={fieldClass} required maxLength={100} value={form.displayName} onChange={(e) => (setForm({ ...form, displayName: e.target.value }), setScan(null))} placeholder="Production" /></Field>
          <Field label="Id (lowercase, digits, -)"><input className={`${fieldClass} font-mono`} required pattern="[a-z][a-z0-9-]{0,39}" value={id} onChange={(e) => (setIdTouched(true), setForm({ ...form, id: e.target.value }))} /></Field>
          <Field label="Login and address (user@host, or an ssh config name)"><input dir="ltr" className={`${fieldClass} font-mono`} required maxLength={300} value={form.destination} onChange={(e) => (setForm({ ...form, destination: e.target.value }), setScan(null))} placeholder="deploy@203.0.113.10" /></Field>
          <Field label="SSH port (optional)"><input dir="ltr" inputMode="numeric" className={`${fieldClass} font-mono`} value={form.port} onChange={(e) => (setForm({ ...form, port: e.target.value.replace(/\D/g, "").slice(0, 5) }), setScan(null))} placeholder="22" /></Field>
          {!scan && (
            <div className="sm:col-span-2 flex gap-gutter-xs">
              <Button type="submit" variant="primary" disabled={busy || !id || !form.destination.trim()}>{busy ? "Reading…" : "Read its host key"}</Button>
              <Button onClick={() => (reset(), setOpen(false))} disabled={busy}>Cancel</Button>
            </div>
          )}
          {scan && (
            <div className="sm:col-span-2 enter-up flex flex-col gap-gutter-xs rounded-md border border-outline-variant p-gutter-md">
              {scan.known ? (
                <p className="font-body text-body-sm flex items-center gap-gutter-xs"><Icon name="verified_user" size={16} className="text-success" /> This machine already knows {scan.host}:{scan.port}.</p>
              ) : (
                <>
                  <p className="font-body text-body-sm">
                    <span className="font-label text-label-md">Check that this is really your server. </span>
                    On the server, run <span className="font-mono" dir="ltr">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</span> and compare. Only this key will be trusted; a different key later is refused.
                  </p>
                  <ul className="flex flex-col gap-0.5">
                    {scan.keys.map((k) => (
                      <li key={k.fingerprint} className="font-mono text-mono-sm break-all" dir="ltr">{k.type} {k.fingerprint}</li>
                    ))}
                  </ul>
                  <label className="flex items-center gap-gutter-xs font-body text-body-sm">
                    <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> The fingerprint matches my server
                  </label>
                </>
              )}
              <div className="flex gap-gutter-xs">
                <Button variant="primary" disabled={busy || (!scan.known && !confirmed)} onClick={() => void add()}>{scan.known ? "Add server" : "Trust and add"}</Button>
                <Button onClick={() => (reset(), setOpen(false))} disabled={busy}>Cancel</Button>
              </div>
            </div>
          )}
        </form>
      )}
      {error && <p role="alert" className="mt-gutter-xs font-body text-body-sm text-error">{error}</p>}
    </Card>
  );
}
