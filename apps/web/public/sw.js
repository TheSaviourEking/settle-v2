// Settle's service worker: browser push and nothing else. It keeps no copy of any page or answer (this is a money
// app: nothing is read offline), and a press opens only our own pages.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let message;
  try {
    message = event.data.json();
  } catch {
    message = null;
  }
  // A browser requires every push to show something.
  const { title, body, url, tag } = message && typeof message.title === "string" ? message : { title: "Settle", body: "Open Settle to see what's new." };
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      // A later notice with the same tag replaces the earlier one, and still says so.
      renotify: Boolean(tag),
      icon: "/icon-192.png",
      badge: "/badge-96.png",
      data: { url },
    }),
  );
});

/** The page to open: ours, or Home. */
function ours(url) {
  try {
    const target = new URL(url, self.location.origin);
    if (url && target.origin === self.location.origin) return target.href;
  } catch {
    // Not an address.
  }
  return new URL("/home", self.location.origin).href;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = ours(event.notification.data && event.notification.data.url);
  event.waitUntil(
    (async () => {
      // A window already on that page is brought forward. Any other is left alone: it may hold a half-filled form.
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const there = windows.find((w) => w.url === url);
      if (there) return there.focus();
      return self.clients.openWindow(url);
    })(),
  );
});
