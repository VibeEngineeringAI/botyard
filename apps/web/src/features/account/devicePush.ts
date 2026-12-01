/**
 * Push notifications for this browser as one switch.
 *
 * A device's push channel is an ordinary notification channel (see NotificationChannelsCard on /account). The server
 * never returns a channel's push endpoint, only its SHA-256 (`pushEndpointHash`), so this browser finds its own
 * channel by hashing the endpoint of its own subscription. The server keeps one channel per endpoint and person.
 *
 * A browser has one push subscription for the whole site, whoever is signed in. Who it was made for is remembered
 * here, so the next person on this browser never inherits the last one's notifications.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PublicNotificationChannel, PushSubscriptionInput } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { readLocal, writeLocal } from "../../lib/storage.ts";
import { useViewer } from "../../lib/viewer.tsx";

/** The id of the person this browser's push subscription was made for. */
const OWNER_KEY = "botyard.pushOwner";

const deviceKey = (userId: string) => [...qk.notifications.all, "device", userId] as const;

/** Why this browser can't receive push notifications, or undefined when it can. */
export function pushUnsupportedReason(): string | undefined {
  if (typeof window === "undefined" || !window.isSecureContext) return "Push notifications need a secure (HTTPS) connection.";
  if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) return "This browser doesn't support push notifications.";
  return undefined;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i++) output[i] = rawData.charCodeAt(i);
  return output;
}

/** A channel's `pushEndpointHash` for a push endpoint, as the server computes it. */
export async function pushEndpointHash(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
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
  if (pushUnsupportedReason()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** `pushEndpointHash` of this browser's subscription when it is `userId`'s (or from before owners were recorded). */
async function deviceEndpointHash(userId: string): Promise<string | null> {
  const owner = readLocal(OWNER_KEY);
  if (owner && owner !== userId) return null;
  const subscription = await currentSubscription();
  return subscription ? pushEndpointHash(subscription.endpoint) : null;
}

/**
 * Asks for permission if needed and returns this browser's push subscription for the server's key and for `userId`,
 * subscribing when there is none. A subscription made for another key or another person is replaced, which cuts that
 * person's channel off from this browser. Throws a plain sentence when the browser or the person says no.
 */
export async function subscribeThisBrowser(userId: string): Promise<PushSubscriptionInput> {
  const unsupported = pushUnsupportedReason();
  if (unsupported) throw new Error(unsupported);
  // Outside the lock: the browser's prompt can stay open for as long as the person likes.
  const permission = await window.Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notification permission was not granted.");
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
      let theirs = sameKey && owner === userId;
      if (sameKey && owner === null) {
        // From before owners were recorded. It is this person's only if their account has a channel for it;
        // otherwise it may be the last person's, and reusing it would deliver to both.
        const hash = await pushEndpointHash(sub.endpoint);
        theirs = (await api.notifications.channels()).items.some((ch) => ch.pushEndpointHash === hash);
      }
      if (!theirs) {
        await sub.unsubscribe();
        sub = null;
      }
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: expectedKey });
    writeLocal(OWNER_KEY, userId);
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error("Could not read the browser push subscription keys.");
    return { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } };
  });
}

/**
 * Called once someone is signed in: a push subscription made for a different person is dropped, so their approvals
 * stop arriving on a browser someone else now uses. Their channel stays on the server, pointing at a dead endpoint.
 */
export function releaseForeignPush(userId: string): Promise<void> {
  return withPushLock(async () => {
    // Read inside the lock: this person may have turned push on (and become the owner) while this waited.
    const owner = readLocal(OWNER_KEY);
    if (owner === null || owner === userId) return;
    await (await currentSubscription())?.unsubscribe();
    writeLocal(OWNER_KEY, null);
  });
}

/**
 * Before `userId` signs out here: removes this browser's channel from their account and drops the subscription.
 * Dropping the subscription is what stops delivery, so it happens even when the channel can't be removed
 * (offline, session already ended); that failure is then thrown, and leaves only a dead channel in their list.
 *
 * `stillTheirs` is asked before each step that changes something: requests go out as whoever is signed in at that
 * moment, so once someone else is, nothing more is touched (the subscription may by then be theirs).
 */
export function endDevicePush(userId: string, stillTheirs: () => boolean = () => true): Promise<void> {
  return withPushLock(async () => {
    const subscription = await currentSubscription();
    if (!subscription) return;
    const owner = readLocal(OWNER_KEY);
    try {
      if (owner === null || owner === userId) {
        const hash = await pushEndpointHash(subscription.endpoint);
        const mine = (await api.notifications.channels()).items.filter((ch) => ch.pushEndpointHash === hash);
        for (const channel of mine) if (stillTheirs()) await api.notifications.removeChannel(channel.id);
      }
    } finally {
      if (stillTheirs()) {
        await subscription.unsubscribe();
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
  /** The channel list couldn't be read; `retry` asks again. */
  | "error"
  /** This browser can't do push at all; `reason` says why. */
  | "unsupported"
  /** The person blocked notifications for this site in the browser; only they can undo that, in the browser. */
  | "blocked"
  | "off"
  | "on";

export interface DevicePush {
  status: DevicePushStatus;
  /** Set for `unsupported`, `blocked` and `error`: a sentence to show. */
  reason?: string;
  /** Subscribes this browser (asking for permission) and turns its channel on, or turns the channel off. */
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
  const unsupported = pushUnsupportedReason();
  // No live event says a channel changed, or that the browser's permission or subscription did (site settings,
  // another tab): coming back to the tab always asks again, however recently it asked.
  const channels = useQuery({ queryKey: qk.notifications.channels, queryFn: api.notifications.channels, refetchOnWindowFocus: "always" });
  const device = useQuery({
    queryKey: deviceKey(user.id),
    // The permission is read with the subscription so a change to either one re-renders the switch.
    queryFn: async () => ({ hash: await deviceEndpointHash(user.id), permission: window.Notification.permission }),
    enabled: !unsupported,
    staleTime: 0,
    refetchOnWindowFocus: "always",
  });
  const hash = device.data?.hash;
  // Usually one. The Account page used to make a channel per click, so an older account may have several.
  const isMine = (ch: PublicNotificationChannel) => !!hash && ch.kind === "web-push" && ch.pushEndpointHash === hash;
  const others = (channels.data?.items ?? []).filter((ch) => ch.enabled && !isMine(ch));

  const change = useMutation({
    mutationFn: async (on: boolean): Promise<void> => {
      if (on) {
        // The server keeps one channel per endpoint: this makes it, or turns the one this browser has back on with
        // its current subscription. Its name and delay, if the person set them on /account, are kept.
        const pushSubscription = await subscribeThisBrowser(user.id);
        await api.notifications.createChannel({ name: deviceLabel(), kind: "web-push", pushSubscription, enabled: true });
        return;
      }
      // Asked again rather than trusted from the last render: the channel may have been removed in another tab.
      const now = await deviceEndpointHash(user.id);
      if (!now) return;
      // Every channel that reaches this browser, so "off" leaves nothing sending to it.
      for (const ch of (await api.notifications.channels()).items) {
        if (ch.kind === "web-push" && ch.pushEndpointHash === now && ch.enabled) await api.notifications.updateChannel(ch.id, { enabled: false });
      }
    },
    onError: (error) => onError(error instanceof Error ? error.message : String(error)),
    // Returned, so the switch stays disabled until it shows what the server and the browser now say.
    onSettled: () => client.invalidateQueries({ queryKey: qk.notifications.all }),
  });

  const retry = () => {
    void channels.refetch();
    void device.refetch();
  };
  const base = { set: (on: boolean) => change.mutate(on), pending: change.isPending, others, retry };
  if (unsupported) return { ...base, status: "unsupported", reason: unsupported };
  // Read live as well: the person may have just answered the browser's prompt with "Block".
  if (device.data?.permission === "denied" || window.Notification.permission === "denied") {
    return { ...base, status: "blocked", reason: "Notifications are blocked for this site. Allow them in your browser's site settings, then turn this on." };
  }
  if (channels.isPending || device.isPending) return { ...base, status: "loading" };
  if (channels.isError && !channels.data) return { ...base, status: "error", reason: "Couldn't check your notification settings." };
  // An earlier answer about this browser is not shown as current once asking again has failed.
  if (device.isError) return { ...base, status: "error", reason: "Couldn't check this browser's notification settings." };
  // "On" needs all three: an enabled channel, a subscription in this browser that it points at, and permission.
  const on = device.data?.permission === "granted" && !!channels.data?.items.some((ch) => isMine(ch) && ch.enabled);
  return { ...base, status: on ? "on" : "off" };
}
