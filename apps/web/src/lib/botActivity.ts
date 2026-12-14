import { useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "./storage.ts";

/**
 * Per-device: whether chats leave out how a bot got to its answer (commands, tool calls, reasoning).
 * Hidden unless this device chose to see it, so only that choice is stored.
 */
const KEY = "botyard.botActivity";
const listeners = new Set<() => void>();
/**
 * Read once and kept: every streaming message re-renders many times a second and asks. Changed only
 * by the setter here, or by another tab (the storage event).
 */
let cached: boolean | undefined;

export function getHideBotActivity(): boolean {
  if (cached === undefined) cached = readLocal(KEY) !== "show";
  return cached;
}

export function setHideBotActivity(hide: boolean): void {
  writeLocal(KEY, hide ? null : "show");
  cached = hide;
  for (const l of listeners) l();
}

let watching = false;
function watchOtherTabs() {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener("storage", (event) => {
    // `key` is null when another tab cleared all of storage.
    if (event.key !== null && event.key !== KEY) return;
    const before = cached;
    cached = undefined;
    if (getHideBotActivity() !== before) for (const l of listeners) l();
  });
}

function subscribe(l: () => void) {
  watchOtherTabs();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useHideBotActivity(): boolean {
  return useSyncExternalStore(subscribe, getHideBotActivity, () => true);
}
