/* Botyard minimal Web Push Service Worker for pending approval & human takeover alerts. */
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

      const exact = sameOriginClients.find((client) => client.url === target.href);
      if (exact && "focus" in exact) {
        return exact.focus();
      }

      const reusable = sameOriginClients[0];
      if (reusable) {
        let targetClient = reusable;
        if ("navigate" in reusable) {
          try {
            const navigated = await reusable.navigate(target.href);
            if (navigated) targetClient = navigated;
          } catch {
            // Fall through to focus existing client if navigate fails.
          }
        }
        if ("focus" in targetClient) {
          return targetClient.focus();
        }
      }

      if (self.clients.openWindow) {
        return self.clients.openWindow(target.href);
      }
      return undefined;
    }),
  );
});
