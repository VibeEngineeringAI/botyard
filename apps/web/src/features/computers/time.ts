import { useSyncExternalStore } from "react";

/**
 * One shared one-second clock for every countdown on screen, so a table of
 * twenty timers costs one interval and they all tick together.
 */
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let now = Date.now();

function subscribe(l: () => void) {
  listeners.add(l);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const x of listeners) x();
    }, 1000);
  }
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

const idleSubscribe = () => () => {};
const idleSnapshot = () => 0;
const clockSnapshot = () => now;

/** Idle rows do not subscribe to the clock. */
export function useNow(active = true): number {
  return useSyncExternalStore(active ? subscribe : idleSubscribe, active ? clockSnapshot : idleSnapshot);
}
