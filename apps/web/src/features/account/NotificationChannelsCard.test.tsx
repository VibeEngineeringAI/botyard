import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicNotificationChannel } from "@botyard/core";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { NotificationChannelsCard } from "./NotificationChannelsCard.tsx";
import { getDevicePushChannelId, setDevicePushChannelId } from "./webPush.ts";

// Valid 65-byte uncompressed P-256 point encoded as base64url (matches VAPID publicKey format).
const TEST_VAPID_PUBLIC_KEY = Buffer.from(new Uint8Array(65).fill(4)).toString("base64url");

interface EnvOverrides {
  isSecureContext?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  permission?: NotificationPermission;
  requestPermission?: () => Promise<NotificationPermission>;
  hasNotification?: boolean;
  hasPushManager?: boolean;
  serviceWorker?: Partial<ServiceWorkerContainer> | null;
}

const restorers: Array<() => void> = [];

function stubProp(obj: object, key: PropertyKey, descriptor: PropertyDescriptor) {
  const prev = Object.getOwnPropertyDescriptor(obj, key);
  Object.defineProperty(obj, key, { configurable: true, ...descriptor });
  restorers.push(() => {
    if (prev) Object.defineProperty(obj, key, prev);
    else Reflect.deleteProperty(obj, key);
  });
}

function stubPushEnv(overrides: EnvOverrides = {}) {
  const requestPermission = vi.fn(overrides.requestPermission ?? (async () => "granted" as NotificationPermission));
  let currentPermission: NotificationPermission = overrides.permission ?? "default";

  stubProp(window, "isSecureContext", { value: overrides.isSecureContext ?? true, writable: true });
  stubProp(navigator, "userAgent", {
    value: overrides.userAgent ?? "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
    writable: true,
  });
  stubProp(navigator, "platform", { value: overrides.platform ?? "Linux armv8l", writable: true });
  stubProp(navigator, "maxTouchPoints", { value: overrides.maxTouchPoints ?? 5, writable: true });
  stubProp(navigator, "standalone", { value: overrides.standalone ?? false, writable: true });

  if (overrides.hasNotification === false) {
    stubProp(window, "Notification", { value: undefined, writable: true });
  } else {
    const FakeNotification = {
      get permission() {
        return currentPermission;
      },
      requestPermission: () => {
        const result = requestPermission();
        void Promise.resolve(result).then((p) => {
          currentPermission = p;
        });
        return result;
      },
    };
    stubProp(window, "Notification", { value: FakeNotification, writable: true });
  }

  if (overrides.hasPushManager === false) {
    stubProp(window, "PushManager", { value: undefined, writable: true });
  } else {
    stubProp(window, "PushManager", { value: function PushManager() {}, writable: true });
  }

  const unsubscribe = vi.fn(async () => true);
  const subscription = {
    options: { applicationServerKey: null as ArrayBuffer | null },
    unsubscribe,
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/device-token-123",
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
  };
  const getSubscription = vi.fn(async () => null as typeof subscription | null);
  const subscribe = vi.fn(async () => subscription);
  const registration = {
    pushManager: { getSubscription, subscribe },
  };
  const register = vi.fn(async () => registration);
  const getRegistration = vi.fn(async () => registration);

  if (overrides.serviceWorker === null) {
    stubProp(navigator, "serviceWorker", { value: undefined, writable: true });
  } else {
    stubProp(navigator, "serviceWorker", {
      value: {
        register,
        getRegistration,
        ready: Promise.resolve(registration),
        ...overrides.serviceWorker,
      },
      writable: true,
    });
  }

  return { requestPermission, unsubscribe, getSubscription, subscribe, register, getRegistration, subscription };
}

function makePushChannel(overrides: Partial<PublicNotificationChannel> = {}): PublicNotificationChannel {
  return {
    id: "ch_push_1",
    userId: testMember.id,
    name: "My phone",
    kind: "web-push",
    urlHost: "fcm.googleapis.com",
    graceDelaySeconds: 15,
    enabled: true,
    hasUrl: false,
    hasSecret: false,
    hasSubscription: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

afterEach(() => {
  while (restorers.length > 0) restorers.pop()!();
  resetFetch();
  vi.restoreAllMocks();
});

describe("NotificationChannelsCard web push", () => {
  it("shows the iPhone/iPad Home Screen steps inline and disables submit on iOS Safari tabs", async () => {
    stubPushEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
      standalone: false,
      hasPushManager: false,
      hasNotification: false,
    });
    mockApi({ "GET /api/notifications/channels": () => ({ items: [] }) });

    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("No notification channels configured yet.");

    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await user.selectOptions(screen.getByLabelText("Channel type"), "web-push");

    const guidance = screen.getByText(/tap Share, then Add to Home Screen/i);
    expect(guidance.textContent).toMatch(/open Botyard from the new icon, sign in, and enable push there/i);
    const submit = screen.getByRole("button", { name: "Enable push on this device" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it("shows the blocked-permission sentence inline and disables submit when permission is denied", async () => {
    stubPushEnv({ permission: "denied" });
    mockApi({ "GET /api/notifications/channels": () => ({ items: [] }) });

    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("No notification channels configured yet.");

    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await user.selectOptions(screen.getByLabelText("Channel type"), "web-push");

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(/blocked for this site/i);
    expect(alert.textContent).toMatch(/site settings/i);
    expect((screen.getByRole("button", { name: "Enable push on this device" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("requests notification permission synchronously inside the submit handler", async () => {
    let resolvePermission!: (value: NotificationPermission) => void;
    const env = stubPushEnv({
      requestPermission: () => new Promise<NotificationPermission>((resolve) => {
        resolvePermission = resolve;
      }),
    });
    mockApi({
      "GET /api/notifications/channels": () => ({ items: [] }),
      "GET /api/notifications/vapid-key": () => ({ publicKey: TEST_VAPID_PUBLIC_KEY }),
      "POST /api/notifications/channels": () => makePushChannel(),
    });

    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("No notification channels configured yet.");

    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await user.selectOptions(screen.getByLabelText("Channel type"), "web-push");

    // Dispatch submit synchronously and assert requestPermission ran before any microtask.
    const submitBtn = screen.getByRole("button", { name: "Enable push on this device" });
    fireEvent.click(submitBtn);
    expect(env.requestPermission).toHaveBeenCalledTimes(1);

    resolvePermission("granted");
    await waitFor(() => expect(getDevicePushChannelId({ server: "", userId: testMember.id })).toBe("ch_push_1"));
  });

  it("remembers this device's channel id, shows the This device pill, and forgets it on remove", async () => {
    const env = stubPushEnv();
    let channels: PublicNotificationChannel[] = [
      makePushChannel({ id: "ch_other", name: "Work laptop", urlHost: "updates.push.services.mozilla.com" }),
    ];
    mockApi({
      "GET /api/notifications/channels": () => ({ items: channels }),
      "GET /api/notifications/vapid-key": () => ({ publicKey: TEST_VAPID_PUBLIC_KEY }),
      "POST /api/notifications/channels": () => {
        const created = makePushChannel({ id: "ch_this_phone", name: "This phone" });
        channels = [...channels, created];
        return created;
      },
      "DELETE /api/notifications/channels/ch_other": () => {
        channels = channels.filter((c) => c.id !== "ch_other");
        return {};
      },
      "DELETE /api/notifications/channels/ch_this_phone": () => {
        channels = channels.filter((c) => c.id !== "ch_this_phone");
        return {};
      },
    });

    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("Work laptop");

    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await user.selectOptions(screen.getByLabelText("Channel type"), "web-push");
    await user.type(screen.getByLabelText("Name"), "This phone");
    await user.click(screen.getByRole("button", { name: "Enable push on this device" }));

    const thisPhoneRow = (await screen.findByText("This phone")).closest("li")!;
    expect(within(thisPhoneRow).getByText("This device")).toBeTruthy();
    expect(within(thisPhoneRow).getByText("15s delay")).toBeTruthy();
    expect(within(thisPhoneRow).getByText("fcm.googleapis.com")).toBeTruthy();
    expect(getDevicePushChannelId({ server: "", userId: testMember.id })).toBe("ch_this_phone");

    // Other device's row does not show "This device", and removing it leaves this device's marker.
    const otherRow = screen.getByText("Work laptop").closest("li")!;
    expect(within(otherRow).queryByText("This device")).toBeNull();
    env.getSubscription.mockResolvedValue(env.subscription);

    await user.click(screen.getByRole("button", { name: "Remove Work laptop" }));
    await waitFor(() => expect(screen.queryByText("Work laptop")).toBeNull());
    expect(env.unsubscribe).not.toHaveBeenCalled();
    expect(getDevicePushChannelId({ server: "", userId: testMember.id })).toBe("ch_this_phone");

    // Removing this device's row forgets it, but leaves the browser subscribed: another account
    // signed in on this browser may be using the same subscription.
    await user.click(screen.getByRole("button", { name: "Remove This phone" }));
    await waitFor(() => expect(screen.queryByText("This phone")).toBeNull());
    expect(env.unsubscribe).not.toHaveBeenCalled();
    expect(getDevicePushChannelId({ server: "", userId: testMember.id })).toBeNull();
  });

  it("remembers the channel under the account the server saved it for, not the one the page was opened with", async () => {
    stubPushEnv();
    mockApi({
      "GET /api/notifications/channels": () => ({ items: [] }),
      "GET /api/notifications/vapid-key": () => ({ publicKey: TEST_VAPID_PUBLIC_KEY }),
      // Someone else signed in from another tab while the permission prompt was open.
      "POST /api/notifications/channels": () => makePushChannel({ id: "ch_theirs", name: "Their phone", userId: "usr_someone_else" }),
    });

    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("No notification channels configured yet.");
    await user.click(screen.getByRole("button", { name: "Add channel" }));
    await user.selectOptions(screen.getByLabelText("Channel type"), "web-push");
    await user.click(screen.getByRole("button", { name: "Enable push on this device" }));

    await waitFor(() => expect(getDevicePushChannelId({ server: "", userId: "usr_someone_else" })).toBe("ch_theirs"));
    expect(getDevicePushChannelId({ server: "", userId: testMember.id })).toBeNull();
    expect(screen.queryByText("Their phone")).toBeNull();
  });

  it("shows no This device pill for a remembered channel the server no longer lists", async () => {
    setDevicePushChannelId({ server: "", userId: testMember.id }, "ch_stale");
    mockApi({
      "GET /api/notifications/channels": () => ({
        items: [makePushChannel({ id: "ch_other", name: "Other browser" })],
      }),
    });

    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("Other browser");
    expect(screen.queryByText("This device")).toBeNull();
  });

  it("refreshes the channel list after a failed Test and shows the server's message", async () => {
    let channels: PublicNotificationChannel[] = [
      makePushChannel({ id: "ch_expired", name: "Old phone" }),
    ];
    let listFetches = 0;
    mockApi({
      "GET /api/notifications/channels": () => {
        listFetches += 1;
        return { items: channels };
      },
      "POST /api/notifications/channels/ch_expired/test": () => {
        channels = [];
        return { ok: false, message: "This browser push subscription expired and was removed." };
      },
    });

    const user = userEvent.setup();
    renderWithProviders(<NotificationChannelsCard email={testMember.email} />, undefined, { viewer: testMember });
    await screen.findByText("Old phone");
    expect(listFetches).toBe(1);

    await user.click(screen.getByRole("button", { name: "Test Old phone" }));

    expect(await screen.findByText("This browser push subscription expired and was removed.")).toBeTruthy();
    await waitFor(() => expect(listFetches).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByText("Old phone")).toBeNull());
  });
});
