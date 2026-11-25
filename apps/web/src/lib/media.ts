import { useSyncExternalStore } from "react";

/** Matches the CSS breakpoints in styles.css (`shell` = 900px, `wide` = 1240px). */
export const BREAKPOINTS = { shell: "(min-width: 900px)", wide: "(min-width: 1240px)" } as const;

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      if (typeof matchMedia !== "function") return () => {};
      const m = matchMedia(query);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => (typeof matchMedia === "function" ? matchMedia(query).matches : true),
    () => true,
  );
}
