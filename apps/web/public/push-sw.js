/*
 * Commander's notification worker. A push carries nothing: on each one this worker asks Commander itself
 * (same origin, signed in) what happened and shows it; when it cannot, it shows a generic line. Message
 * text never passes through the push service.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  e.waitUntil(
    (async () => {
      let ev = null;
      let more = 0;
      try {
        const r = await fetch("/api/push/summary", { credentials: "same-origin", cache: "no-store" });
        if (r.ok) {
          const j = await r.json();
          const events = (j && j.events) || [];
          ev = events[0] || null;
          more = Math.max(0, events.length - 1);
        }
      } catch (_) {
        /* signed out or offline: generic line below */
      }
      const title = (ev && ev.title) || "Commander";
      const body = ev ? ev.body + (more ? ` (+${more} more)` : "") : "Something needs your attention. Open Commander.";
      await self.registration.showNotification(title, { body, tag: "commander", renotify: true, data: { url: (ev && ev.url) || "/" } });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin && "focus" in w) {
          if ("navigate" in w) await w.navigate(url.href).catch(() => undefined);
          return w.focus();
        }
      }
      return self.clients.openWindow(url.href);
    })(),
  );
});
