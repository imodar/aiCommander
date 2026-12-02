import { useCallback, useEffect, useState } from "react";
import { ApiRequestError } from "../api/client";
import { type PushConfig, pushApi } from "../api/push";
import { Button, Icon } from "./ui";

/*
 * "Notify me on this device": Commander pushes a signal (no message text) when an agent answers you or an
 * advisor, or a message is stuck; this device's worker asks Commander what happened and shows it.
 */

const errText = (e: unknown) => (e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e));

function keyBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function deviceLabel(ua: string): string {
  const os = /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${browser} on ${os}`;
}

export function NotifyCard() {
  const supported = typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const [cfg, setCfg] = useState<PushConfig | null>(null);
  const [mine, setMine] = useState<PushSubscription | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setCfg(await pushApi.config());
      if (supported) setMine((await (await navigator.serviceWorker.getRegistration("/"))?.pushManager.getSubscription()) ?? null);
    } catch (e) {
      setError(errText(e));
    }
  }, [supported]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    fn().then(
      () => setBusy(false),
      (e: unknown) => {
        setBusy(false);
        setError(errText(e));
      },
    );
  };

  const enable = () =>
    run(async () => {
      if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this site in the browser's settings.");
      const reg = await navigator.serviceWorker.register("/push-sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(cfg!.publicKey!) as BufferSource }));
      await pushApi.subscribe(sub.endpoint, deviceLabel(navigator.userAgent));
      setNote("This device will be notified.");
      await load();
    });
  const disable = () =>
    run(async () => {
      if (mine) {
        await pushApi.unsubscribe(mine.endpoint);
        await mine.unsubscribe();
      }
      setNote("This device will not be notified any more.");
      await load();
    });
  const test = () =>
    run(async () => {
      const r = await pushApi.test();
      setNote(r.devices.length ? `Sent to ${r.devices.filter((d) => d.ok).length} of ${r.devices.length} device(s).` : "No device is set up yet.");
      await load();
    });

  return (
    <section className="rounded-md bg-surface-container-lowest p-gutter-md flex flex-col gap-gutter-sm" aria-label="Notifications">
      <h2 className="flex items-center gap-gutter-xs font-title text-title-sm">
        <Icon name="forum" size={18} /> Notifications on this device
      </h2>
      <p className="font-body text-body-sm text-on-surface-variant">When an agent answers you or an advisor (ChatGPT), or a message is stuck. The notification carries no message text.</p>
      {!supported ? (
        <p className="font-body text-body-sm text-on-surface-variant">This browser cannot receive notifications. On an iPhone, add Commander to the Home Screen (Share, then Add to Home Screen) and open it from there.</p>
      ) : cfg && !cfg.available ? (
        <p className="font-body text-body-sm text-on-surface-variant">Not available on this server: {cfg.reason}</p>
      ) : cfg ? (
        <div className="flex flex-wrap items-center gap-gutter-sm">
          {mine ? (
            <Button onClick={disable} disabled={busy}>
              Turn off on this device
            </Button>
          ) : (
            <Button variant="primary" onClick={enable} disabled={busy}>
              Notify me on this device
            </Button>
          )}
          {cfg.devices.length > 0 && (
            <Button onClick={test} disabled={busy}>
              Send a test
            </Button>
          )}
          <span className="font-label text-label-sm text-on-surface-variant">{cfg.devices.length ? `${cfg.devices.length} device(s): ${cfg.devices.map((d) => d.label + (d.lastError ? ` (${d.lastError})` : "")).join(", ")}` : "No device yet."}</span>
        </div>
      ) : null}
      {note && <p className="font-body text-body-sm">{note}</p>}
      {error && (
        <p role="alert" className="font-body text-body-sm text-error">
          {error}
        </p>
      )}
    </section>
  );
}
