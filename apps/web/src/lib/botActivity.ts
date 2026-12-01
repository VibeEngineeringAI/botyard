import { useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "./storage.ts";

/**
 * Per-device: whether chats leave out how a bot got to its answer (commands, tool calls, reasoning).
 * Hidden unless this device chose to see it, so only that choice is stored.
 */
const KEY = "botyard.botActivity";
const listeners = new Set<() => void>();

export function getHideBotActivity(): boolean {
  return readLocal(KEY) !== "show";
}

export function setHideBotActivity(hide: boolean): void {
  writeLocal(KEY, hide ? null : "show");
  for (const l of listeners) l();
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useHideBotActivity(): boolean {
  return useSyncExternalStore(subscribe, getHideBotActivity, () => true);
}
