// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const SW_SOURCE = readFileSync(resolve(import.meta.dirname, "../../../public/sw.js"), "utf8");

interface StubClient {
  url: string;
  focus?: ReturnType<typeof vi.fn>;
  navigate?: ReturnType<typeof vi.fn>;
}

function loadServiceWorker(origin = "https://botyard.example") {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const claim = vi.fn(async () => undefined);
  const matchAll = vi.fn(async () => [] as StubClient[]);
  const openWindow = vi.fn(async (_url: string) => null);
  const showNotification = vi.fn(async () => undefined);

  const swSelf = {
    location: { origin },
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    clients: {
      claim,
      matchAll,
      openWindow,
    },
    registration: {
      showNotification,
    },
  };

  const run = new Function("self", SW_SOURCE);
  run(swSelf);

  async function dispatch(type: string, extra: Record<string, unknown> = {}) {
    const waited: Promise<unknown>[] = [];
    const event = {
      ...extra,
      waitUntil(promise: Promise<unknown>) {
        waited.push(Promise.resolve(promise));
      },
    };
    for (const handler of listeners.get(type) ?? []) {
      handler(event);
    }
    return Promise.all(waited);
  }

  return { dispatch, claim, matchAll, openWindow, showNotification, listeners };
}

describe("public/sw.js", () => {
  it("claims clients on activate", async () => {
    const sw = loadServiceWorker();
    await sw.dispatch("activate");
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it("shows a push notification with renotify: true and tag", async () => {
    const sw = loadServiceWorker();
    await sw.dispatch("push", {
      data: {
        json: () => ({
          title: "Approval needed",
          body: "Atlas wants to run a command.",
          url: "/chats/c_123",
        }),
      },
    });
    expect(sw.showNotification).toHaveBeenCalledWith("Approval needed", {
      body: "Atlas wants to run a command.",
      data: { url: "/chats/c_123" },
      tag: "/chats/c_123",
      renotify: true,
    });
  });

  it("focuses an exact matching same-origin client on click", async () => {
    const sw = loadServiceWorker("https://botyard.example");
    const exactFocus = vi.fn(async () => undefined);
    const otherNavigate = vi.fn(async () => undefined);
    sw.matchAll.mockResolvedValue([
      { url: "https://botyard.example/account", navigate: otherNavigate, focus: vi.fn() },
      { url: "https://botyard.example/chats/c_1", focus: exactFocus },
    ]);

    const close = vi.fn();
    await sw.dispatch("notificationclick", {
      notification: { close, data: { url: "/chats/c_1" } },
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(exactFocus).toHaveBeenCalledTimes(1);
    expect(otherNavigate).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("navigates and focuses a reusable same-origin client on click", async () => {
    const sw = loadServiceWorker("https://botyard.example");
    const navigatedFocus = vi.fn(async () => undefined);
    const oldFocus = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => ({ url: "https://botyard.example/chats/c_42", focus: navigatedFocus }));
    sw.matchAll.mockResolvedValue([
      { url: "https://botyard.example/account", navigate, focus: oldFocus },
    ]);

    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { url: "/chats/c_42" } },
    });

    expect(navigate).toHaveBeenCalledWith("https://botyard.example/chats/c_42");
    expect(navigatedFocus).toHaveBeenCalledTimes(1);
    expect(oldFocus).not.toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("falls back to openWindow instead of focusing the old page when navigate rejects", async () => {
    const sw = loadServiceWorker("https://botyard.example");
    const oldFocus = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => {
      throw new TypeError("This service worker is not the client's active service worker.");
    });
    sw.matchAll.mockResolvedValue([
      { url: "https://botyard.example/account", navigate, focus: oldFocus },
    ]);

    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { url: "/chats/c_99" } },
    });

    expect(navigate).toHaveBeenCalledWith("https://botyard.example/chats/c_99");
    expect(oldFocus).not.toHaveBeenCalled();
    expect(sw.openWindow).toHaveBeenCalledWith("https://botyard.example/chats/c_99");
  });

  it("opens the page when the window that was sent there cannot be focused", async () => {
    const sw = loadServiceWorker("https://botyard.example");
    const focus = vi.fn(async () => {
      throw new TypeError("Not allowed to focus a window.");
    });
    const navigate = vi.fn(async () => ({ url: "https://botyard.example/chats/c_7", focus }));
    sw.matchAll.mockResolvedValue([{ url: "https://botyard.example/account", navigate, focus: vi.fn() }]);

    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { url: "/chats/c_7" } },
    });

    expect(focus).toHaveBeenCalledTimes(1);
    expect(sw.openWindow).toHaveBeenCalledWith("https://botyard.example/chats/c_7");
  });

  it("opens the page when navigating a window gives back no window", async () => {
    const sw = loadServiceWorker("https://botyard.example");
    const oldFocus = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => null);
    sw.matchAll.mockResolvedValue([{ url: "https://botyard.example/account", navigate, focus: oldFocus }]);

    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { url: "/chats/c_8" } },
    });

    expect(oldFocus).not.toHaveBeenCalled();
    expect(sw.openWindow).toHaveBeenCalledWith("https://botyard.example/chats/c_8");
  });

  it("never navigates or opens a cross-origin URL", async () => {
    for (const badUrl of [
      "https://evil.example/phish",
      "//evil.example/phish",
      "javascript:alert(1)",
    ]) {
      const sw = loadServiceWorker("https://botyard.example");
      sw.matchAll.mockResolvedValue([]);
      await sw.dispatch("notificationclick", {
        notification: { close: vi.fn(), data: { url: badUrl } },
      });
      expect(sw.openWindow).toHaveBeenCalledWith("https://botyard.example/approvals");
    }
  });
});
