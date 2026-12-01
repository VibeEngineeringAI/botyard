import { useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "../../lib/storage.ts";

export type WebPushSupportStatus =
  | "supported"
  | "ios-install-required"
  | "insecure-context"
  | "permission-denied"
  | "unsupported";

export interface WebPushEnvironment {
  isSecureContext: boolean;
  hasNotification: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  notificationPermission?: NotificationPermission;
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
}

export interface WebPushSupport {
  status: WebPushSupportStatus;
  supported: boolean;
  message: string;
}

function isIosOrIpadOs(env: Pick<WebPushEnvironment, "userAgent" | "platform" | "maxTouchPoints">): boolean {
  if (/iPhone|iPad|iPod/i.test(env.userAgent)) return true;
  // iPadOS Safari in desktop mode reports itself as a Mac with touch points.
  const looksLikeMac = env.platform === "MacIntel" || /Macintosh/i.test(env.userAgent);
  return looksLikeMac && (env.maxTouchPoints ?? 0) > 1;
}

/**
 * Classifies whether this browser can subscribe to Web Push and gives a plain
 * sentence explaining what to do if it cannot.
 */
export function classifyWebPushSupport(env: WebPushEnvironment): WebPushSupport {
  if (!env.isSecureContext) {
    return {
      status: "insecure-context",
      supported: false,
      message: "Browser push notifications require a secure (HTTPS) connection.",
    };
  }
  if (isIosOrIpadOs(env) && !env.standalone) {
    return {
      status: "ios-install-required",
      supported: false,
      message:
        "On iPhone and iPad, tap Share, then Add to Home Screen, open Botyard from the new icon, sign in, and enable push there.",
    };
  }
  if (!env.hasNotification || !env.hasServiceWorker || !env.hasPushManager) {
    return {
      status: "unsupported",
      supported: false,
      message: "This browser does not support Web Push notifications.",
    };
  }
  if (env.notificationPermission === "denied") {
    return {
      status: "permission-denied",
      supported: false,
      message: "Notifications are blocked for this site. Allow them in your browser's site settings, then try again.",
    };
  }
  return {
    status: "supported",
    supported: true,
    message: "Subscribes this browser with your permission using VAPID Web Push.",
  };
}

/** Reads browser globals into the pure `WebPushEnvironment` shape. */
export function readWebPushEnvironment(): WebPushEnvironment {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return {
      isSecureContext: false,
      hasNotification: false,
      hasServiceWorker: false,
      hasPushManager: false,
      userAgent: "",
      platform: "",
      maxTouchPoints: 0,
      standalone: false,
    };
  }
  const win = window as unknown as Record<string, unknown>;
  const nav = navigator as Navigator & { standalone?: boolean };
  const hasNotification = "Notification" in window && Boolean(win.Notification);
  const hasServiceWorker = "serviceWorker" in navigator && Boolean(navigator.serviceWorker);
  const hasPushManager = "PushManager" in window && Boolean(win.PushManager);
  const displayModeStandalone =
    typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches;
  return {
    isSecureContext: Boolean(window.isSecureContext),
    hasNotification,
    hasServiceWorker,
    hasPushManager,
    notificationPermission: hasNotification ? window.Notification.permission : undefined,
    userAgent: navigator.userAgent ?? "",
    platform: navigator.platform ?? "",
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    standalone: nav.standalone === true || displayModeStandalone,
  };
}

export interface DevicePushScope {
  server: string;
  userId: string;
}

const DEVICE_PUSH_KEY_PREFIX = "botyard.pushChannel.";
const listeners = new Set<() => void>();

function devicePushKey(scope: DevicePushScope): string {
  return DEVICE_PUSH_KEY_PREFIX + JSON.stringify([scope.server, scope.userId]);
}

export function getDevicePushChannelId(scope: DevicePushScope): string | null {
  return readLocal(devicePushKey(scope));
}

export function setDevicePushChannelId(scope: DevicePushScope, id: string | null): void {
  writeLocal(devicePushKey(scope), id);
  for (const listener of listeners) listener();
}

function subscribeDevicePush(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDevicePushChannelId(scope: DevicePushScope): string | null {
  return useSyncExternalStore(
    subscribeDevicePush,
    () => getDevicePushChannelId(scope),
    () => null,
  );
}
