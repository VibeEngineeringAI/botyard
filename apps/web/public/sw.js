/* Botyard minimal Web Push Service Worker for pending approval & human takeover alerts. */
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = { title: "Botyard notification", body: "Action required in Botyard.", url: "/approvals" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    // Fall back to safe defaults if payload is unreadable.
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "Botyard", {
      body: payload.body || "",
      data: { url: payload.url || "/approvals" },
      tag: payload.url || "botyard-approval",
      renotify: true,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const rawUrl =
    event.notification.data && typeof event.notification.data.url === "string" && event.notification.data.url
      ? event.notification.data.url
      : "/approvals";
  const fallback = new URL("/approvals", self.location.origin);
  let target = fallback;
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (parsed.origin === self.location.origin) {
      target = parsed;
    }
  } catch {
    // Keep same-origin fallback.
  }

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const sameOriginClients = clients.filter((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });

      // A window already on the page is focused; another one is sent there first. If either step
      // fails (a window this worker does not control yet, or one that closed), open the page instead.
      const exact = sameOriginClients.find((client) => client.url === target.href);
      const reusable = exact || sameOriginClients[0];
      if (reusable) {
        try {
          const shown = exact || ("navigate" in reusable ? await reusable.navigate(target.href) : null);
          if (shown && "focus" in shown) {
            await shown.focus();
            return undefined;
          }
        } catch {
          // Fall through and open the page in a new window.
        }
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(target.href);
      }
      return undefined;
    }),
  );
});
