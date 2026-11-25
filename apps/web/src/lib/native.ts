/**
 * Behaviour that matters inside the Capacitor app and the installed web app.
 *
 * Nothing here imports Capacitor: the native shell injects `window.Capacitor`
 * (and `Capacitor.Plugins.App` when @capacitor/app is installed in
 * apps/mobile), so the web bundle feature-detects it and works the same in a
 * plain browser.
 */
import { useEffect } from "react";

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
}

/**
 * What Android's Back does: close the topmost open dialog or drawer, else go
 * back in the app's history, else leave the app. Exported for tests.
 */
export function handleBack(history: BackHistory, exit: () => void, doc: Document = document): void {
  const dialogs = doc.querySelectorAll<HTMLDialogElement>("dialog[open]");
  const top = dialogs[dialogs.length - 1];
  if (top) {
    // Same path as Escape: our dialogs close themselves from their `cancel` handler.
    top.dispatchEvent(new Event("cancel", { cancelable: true }));
    return;
  }
  if (history.canGoBack()) history.back();
  else exit();
}

export function useHardwareBack(history: BackHistory): void {
  useEffect(() => {
    const app = capacitorApp();
    if (!app) return;
    return onApp(app, "backButton", () => handleBack(history, () => void app.exitApp()));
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
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      hiddenAt ??= Date.now();
      return;
    }
    const was = hiddenAt;
    hiddenAt = null;
    if (was !== null && Date.now() - was >= minHidden) onWake("visible");
  };
  const onOnline = () => onWake("online");
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) onWake("resume");
  };
  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("online", onOnline);
  win.addEventListener("pageshow", onPageShow);
  const app = capacitorApp();
  const offResume = app ? onApp(app, "resume", () => onWake("resume")) : () => {};
  return () => {
    doc.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("online", onOnline);
    win.removeEventListener("pageshow", onPageShow);
    offResume();
  };
}
