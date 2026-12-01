import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicNotificationChannel, PublicUser } from "@botyard/core";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { deviceLabel, endDevicePush, releaseForeignPush, useDevicePush } from "./devicePush.ts";
import { getDevicePushChannelId, setDevicePushChannelId } from "./webPush.ts";

const ENDPOINT = "https://push.example/send/abc";
const KEYS = { p256dh: "p256", auth: "auth" };
const scopeOf = (person: PublicUser) => ({ server: getApiBaseUrl(), userId: person.id });

const channel = (over: Partial<PublicNotificationChannel> = {}): PublicNotificationChannel => ({
  id: "nch_1",
  userId: testMember.id,
  name: "Chrome on Linux",
  kind: "web-push",
  enabled: true,
  graceDelaySeconds: 15,
  urlHost: "push.example",
  hasUrl: false,
  hasSecret: false,
  hasSubscription: true,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});
const slack = channel({ id: "nch_slack", kind: "webhook", name: "Ops Slack", hasSubscription: false });

/**
 * A browser with push support. `answer` is what the person says when asked for permission; `subscribed` is the
 * endpoint it is already subscribed with, if any. Each new subscription gets a new endpoint, as browsers do.
 */
function stubPush({ answer = "granted", permission = "default", subscribed }: { answer?: NotificationPermission; permission?: NotificationPermission; subscribed?: string } = {}) {
  let made = 0;
  const state: { endpoint: string | null } = { endpoint: subscribed ?? null };
  const subscription = (endpoint: string) => ({
    endpoint,
    // The key the fake server hands out ("AQAB"), so an existing subscription counts as made for this server.
    options: { applicationServerKey: new Uint8Array([1, 0, 1]).buffer },
    toJSON: () => ({ endpoint, keys: KEYS }),
    unsubscribe: vi.fn(async () => {
      if (state.endpoint === endpoint) state.endpoint = null;
      return true;
    }),
  });
  const registration = {
    pushManager: {
      getSubscription: async () => (state.endpoint ? subscription(state.endpoint) : null),
      subscribe: vi.fn(async () => subscription((state.endpoint = made++ === 0 && !subscribed ? ENDPOINT : `${ENDPOINT}-${made}`))),
    },
  };
  const Notification = { permission, requestPermission: vi.fn(async () => (Notification.permission = answer)) };
  vi.stubGlobal("Notification", Notification);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { getRegistration: async () => registration, ready: Promise.resolve(registration) } });
  return { state, Notification, subscribe: registration.pushManager.subscribe };
}

function renderPush(viewer: PublicUser = testMember) {
  const onError = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ViewerProvider user={viewer}>{children}</ViewerProvider>
    </QueryClientProvider>
  );
  return { ...renderHook(() => useDevicePush(onError), { wrapper }), onError, client };
}

/** A server that keeps one push channel per endpoint for the signed-in person, as the real one does. */
function serve(initial: PublicNotificationChannel[] = [], owner: PublicUser = testMember) {
  let items = initial;
  const byEndpoint = new Map<string, string>();
  const api = mockApi({
    "GET /api/notifications/channels": () => ({ items }),
    "GET /api/notifications/vapid-key": () => ({ publicKey: "AQAB" }),
    "POST /api/notifications/channels": (body) => {
      const input = body as { name: string; enabled: boolean; pushSubscription: { endpoint: string } };
      const had = items.find((ch) => ch.id === byEndpoint.get(input.pushSubscription.endpoint));
      const saved = had ? { ...had, enabled: input.enabled } : channel({ id: `nch_${items.length + 1}`, userId: owner.id, name: input.name });
      byEndpoint.set(input.pushSubscription.endpoint, saved.id);
      items = had ? items.map((ch) => (ch === had ? saved : ch)) : [...items, saved];
      return saved;
    },
    "PATCH /api/notifications/channels/:id": (body, url) => {
      const id = url.pathname.split("/").pop();
      items = items.map((ch) => (ch.id === id ? { ...ch, ...(body as Partial<PublicNotificationChannel>) } : ch));
      return items.find((ch) => ch.id === id);
    },
    "DELETE /api/notifications/channels/:id": (_body, url) => {
      const id = url.pathname.split("/").pop();
      if (!items.some((ch) => ch.id === id)) return apiError(404, "not_found", "That notification channel doesn't exist.");
      items = items.filter((ch) => ch.id !== id);
      return { ok: true };
    },
  });
  return { api, items: () => items, set: (next: PublicNotificationChannel[]) => (items = next), endpointOf: (id: string) => [...byEndpoint].find(([, v]) => v === id)?.[0] };
}

afterEach(() => {
  resetFetch();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("useDevicePush", () => {
  it("says what is wrong when push can't work here, and only reads the channel list", async () => {
    const { api } = serve();
    const { result } = renderPush();
    expect(result.current.status).toBe("unsupported");
    expect(result.current.reason).toMatch(/secure|support/);
    await waitFor(() => expect(api.calls.length).toBe(1));
    expect(api.writes()).toEqual([]);
  });

  it("turning on asks for permission in the tap, subscribes this browser and saves its channel; off disables it; on again reuses it", async () => {
    const push = stubPush();
    const server = serve([slack]);
    const { result, onError } = renderPush();
    await waitFor(() => expect(result.current.status).toBe("off"));
    // A channel that is not this browser's is named as another way they are reached.
    expect(result.current.others.map((ch) => ch.name)).toEqual(["Ops Slack"]);

    act(() => result.current.set(true));
    // Asked synchronously, before anything was awaited: iOS Safari refuses a later request.
    expect(push.Notification.requestPermission).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.status).toBe("on"));
    expect(server.api.writes()).toEqual([
      { method: "POST", path: "/api/notifications/channels", body: { name: deviceLabel(), kind: "web-push", pushSubscription: { endpoint: ENDPOINT, keys: KEYS }, enabled: true } },
    ]);
    expect(getDevicePushChannelId(scopeOf(testMember))).toBe("nch_2");
    expect(result.current.others.map((ch) => ch.name)).toEqual(["Ops Slack"]);

    act(() => result.current.set(false));
    await waitFor(() => expect(result.current.status).toBe("off"));
    expect(server.api.writes()[1]).toEqual({ method: "PATCH", path: "/api/notifications/channels/nch_2", body: { enabled: false } });

    act(() => result.current.set(true));
    await waitFor(() => expect(result.current.status).toBe("on"));
    expect(push.subscribe).toHaveBeenCalledTimes(1);
    expect(server.items().filter((ch) => ch.kind === "web-push")).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("is off once the browser is no longer subscribed, whatever the server still has", async () => {
    const push = stubPush({ permission: "granted", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    serve([channel({ name: "Laptop" })]);
    const { result, client } = renderPush();
    await waitFor(() => expect(result.current.status).toBe("on"));
    expect(result.current.others).toEqual([]);

    // Unsubscribed in the browser while permission stays granted: the server's channel can't reach it.
    push.state.endpoint = null;
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(result.current.status).toBe("off"));
  });

  it("is off when the channel was removed elsewhere, and turning off then writes nothing", async () => {
    stubPush({ permission: "granted", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    const server = serve([channel()]);
    const { result, client } = renderPush();
    await waitFor(() => expect(result.current.status).toBe("on"));
    server.set([]);
    // Pressed before this tab has heard: it asks again instead of patching a channel that is gone.
    act(() => result.current.set(false));
    await waitFor(() => expect(result.current.status).toBe("off"));
    expect(server.api.writes()).toEqual([]);
    await act(() => client.invalidateQueries());
    expect(result.current.status).toBe("off");
  });

  it("stays off and reports the reason when the person refuses permission or the server refuses the channel", async () => {
    const { Notification } = stubPush({ answer: "default" });
    const api = mockApi({
      "GET /api/notifications/channels": () => ({ items: [] }),
      "GET /api/notifications/vapid-key": () => ({ publicKey: "AQAB" }),
      "POST /api/notifications/channels": () => apiError(409, "too_many_channels", "You can configure at most 20 notification channels."),
    });
    const { result, onError } = renderPush();
    await waitFor(() => expect(result.current.status).toBe("off"));
    act(() => result.current.set(true));
    await waitFor(() => expect(onError).toHaveBeenCalledWith("Notification permission was not granted."));
    expect(api.writes()).toEqual([]);

    Notification.requestPermission.mockImplementation(async () => (Notification.permission = "granted"));
    act(() => result.current.set(true));
    await waitFor(() => expect(onError).toHaveBeenCalledWith("You can configure at most 20 notification channels."));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.status).toBe("off");
  });

  it("says it couldn't check, with a retry, rather than keep showing an old answer about this browser", async () => {
    const push = stubPush({ permission: "granted", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    serve([channel()]);
    const { result, client } = renderPush();
    await waitFor(() => expect(result.current.status).toBe("on"));

    const working = navigator.serviceWorker.getRegistration;
    navigator.serviceWorker.getRegistration = async () => {
      throw new Error("The service worker is unavailable.");
    };
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.reason).toBe("Couldn't check this browser's notification settings.");

    navigator.serviceWorker.getRegistration = working;
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe("on"));
    expect(push.state.endpoint).toBe(ENDPOINT);
  });

  it("is blocked, not on, when the browser has notifications denied for the site", async () => {
    stubPush({ permission: "denied", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    serve([channel()]);
    const { result } = renderPush();
    expect(result.current.status).toBe("blocked");
    expect(result.current.reason).toContain("blocked for this site");
  });
});

describe("one browser, more than one person", () => {
  it("the next person never sees or reuses the last person's subscription", async () => {
    // Mo turns push on.
    const push = stubPush();
    serve();
    const mo = renderPush(testMember);
    await waitFor(() => expect(mo.result.current.status).toBe("off"));
    act(() => mo.result.current.set(true));
    await waitFor(() => expect(mo.result.current.status).toBe("on"));
    mo.unmount();
    expect(push.state.endpoint).toBe(ENDPOINT);

    // Mo's session ends without a sign-out and Ada signs in: Mo's subscription is dropped.
    await releaseForeignPush(scopeOf(testAdmin));
    expect(push.state.endpoint).toBeNull();

    // Ada's switch is off, and turning it on makes a subscription of her own.
    const server = serve([], testAdmin);
    const ada = renderPush(testAdmin);
    await waitFor(() => expect(ada.result.current.status).toBe("off"));
    act(() => ada.result.current.set(true));
    await waitFor(() => expect(ada.result.current.status).toBe("on"));
    expect(push.state.endpoint).not.toBe(ENDPOINT);
    expect(server.endpointOf(getDevicePushChannelId(scopeOf(testAdmin))!)).toBe(push.state.endpoint);
    // Coming back as the same person changes nothing.
    await releaseForeignPush(scopeOf(testAdmin));
    expect(push.state.endpoint).not.toBeNull();
  });

  it("replaces a subscription that is still the last person's when the new person turns push on", async () => {
    // Mo turned push on here and his session ended; nothing has dropped his subscription yet.
    const push = stubPush();
    serve();
    const mo = renderPush(testMember);
    await waitFor(() => expect(mo.result.current.status).toBe("off"));
    act(() => mo.result.current.set(true));
    await waitFor(() => expect(mo.result.current.status).toBe("on"));
    mo.unmount();

    const server = serve([], testAdmin);
    const ada = renderPush(testAdmin);
    // Mo's subscription is in the browser, but it is not Ada's.
    await waitFor(() => expect(ada.result.current.status).toBe("off"));
    act(() => ada.result.current.set(true));
    await waitFor(() => expect(ada.result.current.status).toBe("on"));
    expect(push.state.endpoint).not.toBe(ENDPOINT);
    expect(server.endpointOf(getDevicePushChannelId(scopeOf(testAdmin))!)).toBe(push.state.endpoint);
  });

  it("a subscription with no recorded owner is reused only by the person this browser remembers a channel for", async () => {
    // Made before owners were recorded, by Mo. Ada signs in: nothing here says it is hers, so she gets her own.
    const push = stubPush({ permission: "granted", subscribed: ENDPOINT });
    serve([], testAdmin);
    const ada = renderPush(testAdmin);
    await waitFor(() => expect(ada.result.current.status).toBe("off"));
    act(() => ada.result.current.set(true));
    await waitFor(() => expect(ada.result.current.status).toBe("on"));
    expect(push.state.endpoint).not.toBe(ENDPOINT);
    ada.unmount();

    // Mo, on a browser of his own with the same kind of old subscription and his channel remembered: kept.
    localStorage.clear();
    const own = stubPush({ permission: "granted", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    serve([channel({ enabled: false })]);
    const mo = renderPush(testMember);
    await waitFor(() => expect(mo.result.current.status).toBe("off"));
    act(() => mo.result.current.set(true));
    await waitFor(() => expect(own.subscribe).not.toHaveBeenCalled());
    await waitFor(() => expect(mo.result.current.pending).toBe(false));
    expect(own.state.endpoint).toBe(ENDPOINT);
  });

  it("signing out removes this browser's channel and drops the subscription, even when the server can't be reached", async () => {
    const push = stubPush({ permission: "granted", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    const server = serve([channel(), slack]);
    await endDevicePush(scopeOf(testMember));
    expect(server.items().map((ch) => ch.id)).toEqual(["nch_slack"]);
    expect(push.state.endpoint).toBeNull();
    expect(getDevicePushChannelId(scopeOf(testMember))).toBeNull();

    // Already removed on /account: that is not a failure.
    push.state.endpoint = ENDPOINT;
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    await endDevicePush(scopeOf(testMember));
    expect(push.state.endpoint).toBeNull();

    push.state.endpoint = ENDPOINT;
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    mockApi({ "DELETE /api/notifications/channels/:id": () => apiError(503, "unavailable", "The server is restarting.") });
    await expect(endDevicePush(scopeOf(testMember))).rejects.toThrow("The server is restarting.");
    expect(push.state.endpoint).toBeNull();
  });

  it("a sign-out overtaken by someone else signing in touches nothing of theirs", async () => {
    const push = stubPush({ permission: "granted", subscribed: ENDPOINT });
    setDevicePushChannelId(scopeOf(testMember), "nch_1");
    const server = serve([channel()]);
    await endDevicePush(scopeOf(testMember), () => false);
    expect(server.api.writes()).toEqual([]);
    expect(push.state.endpoint).toBe(ENDPOINT);
  });
});

describe("deviceLabel", () => {
  it.each([
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", "Chrome on Linux"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0", "Edge on Windows"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1", "Safari on iOS"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox on macOS"],
    ["Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
    ["", "This browser"],
  ])("names %s", (ua, label) => expect(deviceLabel(ua)).toBe(label));
});
