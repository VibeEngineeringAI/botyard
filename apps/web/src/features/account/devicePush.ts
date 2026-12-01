/**
 * Push notifications for this browser as one switch (the bot page), next to the full channel list on /account.
 *
 * A device's push channel is an ordinary notification channel. The server keeps one channel per push endpoint and
 * person, and never returns the endpoint, so which channel is this browser's is remembered here (`webPush.ts`).
 *
 * A browser has one push subscription for the whole site, whoever is signed in. Who it was made for is remembered
 * too, so the next person on this browser never inherits the last one's notifications.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PublicNotificationChannel, PushSubscriptionInput } from "@botyard/core";
import { api, ApiError } from "../../lib/api.ts";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { qk } from "../../lib/queryKeys.ts";
import { readLocal, writeLocal } from "../../lib/storage.ts";
import { useViewer } from "../../lib/viewer.tsx";
import {
  classifyWebPushSupport,
  getDevicePushChannelId,
  readWebPushEnvironment,
  setDevicePushChannelId,
  useDevicePushChannelId,
  type DevicePushScope,
} from "./webPush.ts";

/** Who this browser's push subscription was made for: one person on one server. */
const OWNER_KEY = "botyard.pushOwner";
const ownerOf = (scope: DevicePushScope) => JSON.stringify([scope.server, scope.userId]);

const deviceKey = (scope: DevicePushScope) => [...qk.notifications.all, "device", scope.server, scope.userId] as const;

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i++) output[i] = rawData.charCodeAt(i);
  return output;
}

/**
 * One at a time across this browser's tabs: the subscription and its owner are shared by all of them, and a
 * clean-up that started in one tab must not undo a subscription another tab has made since.
 */
function withPushLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? (locks.request("botyard.push", work) as Promise<T>) : work();
}

/** This browser's push subscription, if it has one. Never asks for permission and never registers anything. */
async function currentSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

/**
 * This browser's push subscription for the server's key and for the person in `scope`, subscribing when there is
 * none. Call it once notification permission is granted. A subscription made for another key or another person is
 * replaced, which cuts that person's channel off from this browser.
 */
export function ensurePushSubscription(scope: DevicePushScope): Promise<PushSubscriptionInput> {
  return withPushLock(async () => {
    const { publicKey } = await api.notifications.vapidKey();
    const expectedKey = urlBase64ToUint8Array(publicKey);
    if (!(await navigator.serviceWorker.getRegistration("/"))) await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub) {
      const current = sub.options?.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
      const sameKey = current !== null && current.length === expectedKey.length && current.every((byte, i) => byte === expectedKey[i]);
      const owner = readLocal(OWNER_KEY);
      // With no owner on record (made before owners were), it is this person's only if this browser remembers a
      // channel of theirs; otherwise it may be the last person's, and reusing it would deliver to both.
      const theirs = owner === null ? getDevicePushChannelId(scope) !== null : owner === ownerOf(scope);
      if (!sameKey || !theirs) {
        await sub.unsubscribe();
        sub = null;
      }
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: expectedKey });
    writeLocal(OWNER_KEY, ownerOf(scope));
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("Could not read the browser push subscription keys.");
    return { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
  });
}

/**
 * Called once someone is signed in: a push subscription made for a different person is dropped, so their approvals
 * stop arriving on a browser someone else now uses. The server removes their channel when the push service next
 * reports the subscription gone.
 */
export function releaseForeignPush(scope: DevicePushScope): Promise<void> {
  return withPushLock(async () => {
    // Read inside the lock: this person may have turned push on (and become the owner) while this waited.
    const owner = readLocal(OWNER_KEY);
    if (owner === null || owner === ownerOf(scope)) return;
    await (await currentSubscription())?.unsubscribe();
    writeLocal(OWNER_KEY, null);
  });
}

/**
 * Before the person in `scope` signs out here: removes this browser's channel from their account and drops the
 * subscription. Dropping the subscription is what stops delivery, so it happens even when the channel can't be
 * removed (offline, session already ended); that failure is then thrown.
 *
 * `stillTheirs` is asked before each step that changes something: requests go out as whoever is signed in at that
 * moment, so once someone else is, nothing more is touched (the subscription may by then be theirs).
 */
export function endDevicePush(scope: DevicePushScope, stillTheirs: () => boolean = () => true): Promise<void> {
  return withPushLock(async () => {
    const id = getDevicePushChannelId(scope);
    const owner = readLocal(OWNER_KEY);
    try {
      if (id && stillTheirs()) {
        try {
          await api.notifications.removeChannel(id);
        } catch (error) {
          // Already removed on /account or from another tab.
          if (!(error instanceof ApiError && error.isNotFound)) throw error;
        }
        setDevicePushChannelId(scope, null);
      }
    } finally {
      // Not when the subscription is on record as someone else's.
      if (stillTheirs() && (owner === null || owner === ownerOf(scope))) {
        await (await currentSubscription())?.unsubscribe();
        writeLocal(OWNER_KEY, null);
      }
    }
  });
}

/** "Chrome on Linux": tells this device apart from the person's others in the channel list. */
export function deviceLabel(userAgent: string = typeof navigator === "undefined" ? "" : navigator.userAgent): string {
  const browser = /Edg\//.test(userAgent) ? "Edge" : /Firefox\//.test(userAgent) ? "Firefox" : /Chrome\//.test(userAgent) ? "Chrome" : /Safari\//.test(userAgent) ? "Safari" : "";
  const system = /Android/.test(userAgent)
    ? "Android"
    : /iPhone|iPad|iPod/.test(userAgent)
      ? "iOS"
      : /Windows/.test(userAgent)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(userAgent)
          ? "macOS"
          : /Linux/.test(userAgent)
            ? "Linux"
            : "";
  if (browser && system) return `${browser} on ${system}`;
  return browser || system ? `${browser || system} browser` : "This browser";
}

export type DevicePushStatus =
  /** The channel list or the browser hasn't answered yet. */
  | "loading"
  /** The channel list or the browser couldn't be read; `retry` asks again. */
  | "error"
  /** Push can't work here as things are (no support, not HTTPS, an iPhone page not on the Home Screen); `reason` says what to do. */
  | "unsupported"
  /** The person blocked notifications for this site in the browser; only they can undo that, in the browser. */
  | "blocked"
  | "off"
  | "on";

export interface DevicePush {
  status: DevicePushStatus;
  /** Set for `unsupported`, `blocked` and `error`: a sentence to show. */
  reason?: string;
  /** Subscribes this browser (asking for permission) and turns its channel on, or turns the channel off. Call it from the tap itself. */
  set: (on: boolean) => void;
  /** A change is being sent; keep the switch disabled. */
  pending: boolean;
  /** The person's other enabled channels (email, Slack, other devices…), which keep delivering either way. */
  others: PublicNotificationChannel[];
  retry: () => void;
}

/** This browser's push channel as an on/off switch. Failures are handed to `onError` as plain sentences. */
export function useDevicePush(onError: (message: string) => void): DevicePush {
  const { user } = useViewer();
  const client = useQueryClient();
  const server = getApiBaseUrl();
  const scope: DevicePushScope = { server, userId: user.id };
  const support = classifyWebPushSupport(readWebPushEnvironment());
  const storedId = useDevicePushChannelId(scope);
  // No live event says a channel changed, or that the browser's permission or subscription did (site settings,
  // another tab): coming back to the tab always asks again, however recently it asked.
  const channels = useQuery({ queryKey: qk.notifications.channels, queryFn: api.notifications.channels, refetchOnWindowFocus: "always" });
  const device = useQuery({
    queryKey: deviceKey(scope),
    // The permission is read with the subscription so a change to either one re-renders the switch.
    queryFn: async () => {
      const owner = readLocal(OWNER_KEY);
      const subscribed = (owner === null || owner === ownerOf(scope)) && (await currentSubscription()) !== null;
      return { subscribed, permission: window.Notification.permission };
    },
    enabled: support.supported || support.status === "permission-denied",
    staleTime: 0,
    refetchOnWindowFocus: "always",
  });
  const mine = storedId ? channels.data?.items.find((ch) => ch.id === storedId && ch.kind === "web-push") : undefined;
  const others = (channels.data?.items ?? []).filter((ch) => ch.enabled && ch.id !== mine?.id);

  const change = useMutation({
    mutationFn: async (request: { on: true; permission: Promise<NotificationPermission> } | { on: false }): Promise<void> => {
      if (request.on) {
        if ((await request.permission) !== "granted") throw new Error("Notification permission was not granted.");
        // The server keeps one channel per endpoint: this makes it, or turns the one this browser has back on with
        // its current subscription. Its name and delay, if the person set them on /account, are kept.
        const pushSubscription = await ensurePushSubscription(scope);
        const channel = await api.notifications.createChannel({ name: deviceLabel(), kind: "web-push", pushSubscription, enabled: true });
        // Under the account the server saved it for, which after a sign-in in another tab may not be this page's.
        setDevicePushChannelId({ server, userId: channel.userId }, channel.id);
        return;
      }
      // Asked again rather than trusted from the last render: the channel may have been removed in another tab.
      const id = getDevicePushChannelId(scope);
      const existing = id ? (await api.notifications.channels()).items.find((ch) => ch.id === id) : undefined;
      if (existing?.enabled) await api.notifications.updateChannel(existing.id, { enabled: false });
    },
    onError: (error) => onError(error instanceof Error ? error.message : String(error)),
    // Returned, so the switch stays disabled until it shows what the server and the browser now say.
    onSettled: () => client.invalidateQueries({ queryKey: qk.notifications.all }),
  });

  const set = (on: boolean) => {
    if (!on) return change.mutate({ on: false });
    // Asked for inside the tap: iOS Safari refuses a permission request made any later.
    let permission: Promise<NotificationPermission>;
    try {
      permission = Promise.resolve(window.Notification.requestPermission());
    } catch (error) {
      return onError(error instanceof Error ? error.message : String(error));
    }
    change.mutate({ on: true, permission });
  };
  const retry = () => {
    void channels.refetch();
    void device.refetch();
  };
  const base = { set, pending: change.isPending, others, retry };

  if (support.status === "permission-denied" || device.data?.permission === "denied") {
    return { ...base, status: "blocked", reason: "Notifications are blocked for this site. Allow them in your browser's site settings, then turn this on." };
  }
  if (!support.supported) return { ...base, status: "unsupported", reason: support.message };
  if (channels.isPending || device.isPending) return { ...base, status: "loading" };
  if (channels.isError && !channels.data) return { ...base, status: "error", reason: "Couldn't check your notification settings." };
  // An earlier answer about this browser is not shown as current once asking again has failed.
  if (device.isError) return { ...base, status: "error", reason: "Couldn't check this browser's notification settings." };
  // "On" needs all three: an enabled channel, a subscription in this browser for this person, and permission.
  const on = !!mine?.enabled && device.data?.subscribed === true && device.data.permission === "granted";
  return { ...base, status: on ? "on" : "off" };
}
