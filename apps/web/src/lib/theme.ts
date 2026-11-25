import { useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "./storage.ts";

export type ThemePreference = "light" | "dark" | "system";
const KEY = "botyard.theme";
const listeners = new Set<() => void>();

function systemDark(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
}

export function getThemePreference(): ThemePreference {
  const v = readLocal(KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function apply(): void {
  const pref = getThemePreference();
  const dark = pref === "dark" || (pref === "system" && systemDark());
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  for (const l of listeners) l();
}

export function setThemePreference(pref: ThemePreference): void {
  writeLocal(KEY, pref === "system" ? null : pref);
  apply();
}

/** Call once at startup: applies the saved theme and follows the OS while on "system". */
export function initTheme(): void {
  apply();
  if (typeof matchMedia === "function") {
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (getThemePreference() === "system") apply();
    });
  }
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useTheme(): { preference: ThemePreference; resolved: "light" | "dark"; setPreference: typeof setThemePreference } {
  const preference = useSyncExternalStore(subscribe, getThemePreference, () => "system" as const);
  const resolved = useSyncExternalStore(
    subscribe,
    () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"),
    () => "light" as const,
  );
  return { preference, resolved, setPreference: setThemePreference };
}
