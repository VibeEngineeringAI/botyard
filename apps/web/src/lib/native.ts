/**
 * Behaviour that matters inside the Capacitor app and the installed web app.
 *
 * Nothing here imports Capacitor: the native shell injects `window.Capacitor`
 * (and `Capacitor.Plugins.App` when @capacitor/app is installed in
 * apps/mobile), so the web bundle feature-detects it and works the same in a
 * plain browser.
 */
import type { BlockerFn, HistoryLocation } from "@tanstack/react-router";
import { useEffect } from "react";
import { topModal } from "./modals.ts";

interface ListenerHandle {
  remove: () => unknown;
}
interface AppPlugin {
  addListener(event: "backButton", cb: (e: { canGoBack?: boolean }) => void): Promise<ListenerHandle> | ListenerHandle;
  addListener(event: "resume" | "pause", cb: () => void): Promise<ListenerHandle> | ListenerHandle;
  exitApp(): Promise<void> | void;
}
interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: { App?: AppPlugin };
}

export function capacitorApp(): AppPlugin | undefined {
  const cap = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
  if (!cap || (cap.isNativePlatform && !cap.isNativePlatform())) return undefined;
  return cap.Plugins?.App;
}

/** Subscribes to a Capacitor App event; returns an unsubscribe that works whether addListener resolved yet or not. */
function onApp(app: AppPlugin, event: "backButton" | "resume", cb: (e: { canGoBack?: boolean }) => void): () => void {
  let removed = false;
  let handle: ListenerHandle | undefined;
  const result = app.addListener(event as "backButton", cb);
  void Promise.resolve(result).then((h) => {
    handle = h;
    if (removed) void h.remove();
  });
  return () => {
    removed = true;
    if (handle) void handle.remove();
  };
}

// --- Visual viewport ---------------------------------------------------------

/**
 * Keeps `--app-height` on <html> equal to the visual viewport, so a shell sized
 * with it shrinks when the on-screen keyboard opens and the chat composer stays
 * above it. (Android with adjustResize resizes the layout viewport anyway; iOS
 * WebViews and Safari only shrink the visual viewport.)
 */
export function trackVisualViewport(win: Window = window): () => void {
  const vv = win.visualViewport;
  const root = win.document.documentElement;
  if (!vv) return () => {};
  let frame = 0;
  const update = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      root.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
      // iOS scrolls the layout viewport to reveal the focused field; undo it so the shell stays pinned.
      if (vv.offsetTop > 0 && win.scrollY !== 0) win.scrollTo(0, 0);
    });
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  return () => {
    cancelAnimationFrame(frame);
    vv.removeEventListener("resize", update);
    vv.removeEventListener("scroll", update);
    root.style.removeProperty("--app-height");
  };
}

// --- Android hardware Back ----------------------------------------------------

export interface BackHistory {
  canGoBack: () => boolean;
  back: () => void;
  /** The router history's current place and navigation blockers, so leaving the app asks the same questions as leaving a page. */
  location?: HistoryLocation;
  _getBlockers?: () => ReadonlyArray<{ blockerFn: BlockerFn }>;
}

/**
 * Where leaving the app "goes", for the blockers: a place outside every page,
 * so a page with unsaved changes treats it like any other way out.
 */
const outsideTheApp: HistoryLocation = { href: "/", pathname: "/", search: "", hash: "", state: { __TSR_index: -1 } };

/**
 * Asks each navigation blocker (unsaved-changes guards) whether the app may be
 * left. A blocker with a prompt waits for the answer: "Keep editing" blocks,
 * "Discard changes" lets the app close.
 */
async function mayLeaveApp(history: BackHistory): Promise<boolean> {
  const current = history.location;
  if (!current) return true;
  for (const blocker of history._getBlockers?.() ?? []) {
    if (await blocker.blockerFn({ currentLocation: current, nextLocation: outsideTheApp, action: "BACK" })) return false;
  }
  return true;
}

/**
 * What Android's Back does: close the topmost modal dialog or drawer, else go
 * back in the app's history, else leave the app, unless a page with unsaved
 * changes is asked and the person keeps editing. Only modals opened with
 * `showModalDialog` count: an inline (non-modal) `<dialog open>`, such as a
 * chart on the Usage page, is part of the page. Exported for tests.
 */
export async function handleBack(history: BackHistory, exit: () => void, doc: Document = document): Promise<void> {
  const top = topModal(doc);
  if (top) {
    // Same path as Escape: our dialogs close themselves from their `cancel` handler.
    top.dispatchEvent(new Event("cancel", { cancelable: true }));
    return;
  }
  // history.back() runs the blockers itself; only leaving the app needs asking here.
  if (history.canGoBack()) history.back();
  else if (await mayLeaveApp(history)) exit();
}

export function useHardwareBack(history: BackHistory): void {
  useEffect(() => {
    const app = capacitorApp();
    if (!app) return;
    return onApp(app, "backButton", () => void handleBack(history, () => void app.exitApp()));
  }, [history]);
}

// --- Resume / network back -----------------------------------------------------

/**
 * Calls `onWake(reason)` when the app comes back: the tab becomes visible
 * after being hidden for a while, the network comes back, the page is restored
 * from the back/forward cache, or Capacitor reports `resume`. Short blips of
 * hidden time are ignored so switching tabs doesn't restart anything.
 */
export function onAppWake(onWake: (reason: "visible" | "online" | "resume") => void, opts: { minHiddenMs?: number; win?: Window } = {}): () => void {
  const win = opts.win ?? window;
  const doc = win.document;
  const minHidden = opts.minHiddenMs ?? 5_000;
  let hiddenAt: number | null = doc.visibilityState === "hidden" ? Date.now() : null;
  let lastWake = -Infinity;
  const wake = (reason: "visible" | "online" | "resume") => {
    const now = Date.now();
    if (now - lastWake < 2000) return;
    lastWake = now;
    onWake(reason);
  };
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      hiddenAt ??= Date.now();
      return;
    }
    const was = hiddenAt;
    hiddenAt = null;
    if (was !== null && Date.now() - was >= minHidden) wake("visible");
  };
  const onOnline = () => wake("online");
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) wake("resume");
  };
  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("online", onOnline);
  win.addEventListener("pageshow", onPageShow);
  const app = capacitorApp();
  const offResume = app ? onApp(app, "resume", () => wake("resume")) : () => {};
  return () => {
    doc.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("online", onOnline);
    win.removeEventListener("pageshow", onPageShow);
    offResume();
  };
}

// --- Native shells and single sign-on ---------------------------------------

interface DesktopBridge {
  openExternal(url: string): Promise<void>;
  platform?: string;
}

/** Which native shell the client runs in, if any. Single sign-on leaves the WebView in both. */
export function nativeShell(): "desktop" | "mobile" | null {
  if ((globalThis as { botyardDesktop?: DesktopBridge }).botyardDesktop) return "desktop";
  if (capacitorApp()) return "mobile";
  return null;
}

/**
 * Opens a URL in the system browser. The desktop shell has a bridge for it;
 * Capacitor already hands navigation to an outside host to the OS browser.
 */
export function openInSystemBrowser(url: string): void {
  const desktop = (globalThis as { botyardDesktop?: DesktopBridge }).botyardDesktop;
  // The bridge accepts only absolute http(s) URLs; an API on the page's own origin gives a relative one.
  const absolute = new URL(url, globalThis.location.href).href;
  if (desktop) void desktop.openExternal(absolute);
  else globalThis.location.assign(absolute);
}

/** The deep link single sign-on returns to in the desktop and mobile apps. */
export const AUTH_DEEP_LINK = "botyard://auth";

export type AuthDeepLink = { code: string } | { authError: string };

/**
 * What a single sign-on return link carries: the one-time code in
 * `botyard://auth?code=…`, or the failure in `botyard://auth?authError=…`.
 * Null for any other link. A code is only traded if this device started the
 * flow (see lib/sso.ts), so a link from anywhere else does nothing.
 */
export function parseAuthDeepLink(url: string): AuthDeepLink | null {
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== "botyard:" || parsed.host !== "auth" || parsed.username || parsed.password) return null;
  if (parsed.pathname && parsed.pathname !== "/") return null;
  const keys = [...parsed.searchParams.keys()];
  if (keys.length !== 1) return null;
  const code = parsed.searchParams.get("code");
  if (code !== null) return /^[A-Za-z0-9_-]{8,512}$/.test(code) ? { code } : null;
  const authError = parsed.searchParams.get("authError");
  if (authError !== null) return /^[a-z0-9_]{1,64}$/.test(authError) ? { authError } : null;
  return null;
}

/**
 * Mobile: Capacitor delivers `botyard://` links as `appUrlOpen`. (The desktop
 * shell turns them into an app route itself.)
 */
export function onDeepLink(cb: (url: string) => void): () => void {
  const app = capacitorApp() as (AppPlugin & { addListener(event: "appUrlOpen", cb: (e: { url: string }) => void): Promise<ListenerHandle> | ListenerHandle }) | undefined;
  if (!app) return () => {};
  let removed = false;
  let handle: ListenerHandle | undefined;
  void Promise.resolve(app.addListener("appUrlOpen", (e: { url: string }) => cb(e.url))).then((h) => {
    handle = h;
    if (removed) void h.remove();
  });
  return () => {
    removed = true;
    if (handle) void handle.remove();
  };
}
