import { createContext, useContext, useState } from "react";

/** Identifies a single message part for inline disclosures in this tab. */
export const DetailKey = createContext<string | undefined>(undefined);

export function useDetailOpen(defaultOpen: boolean) {
  const key = useContext(DetailKey);
  const [open, setOpen] = useState(() => {
    try {
      const saved = key && sessionStorage.getItem(key);
      if (saved === "open" || saved === "closed") return saved === "open";
    } catch {
      // Browsers can disable storage. The control still works in memory.
    }
    return defaultOpen;
  });

  function remember(next: boolean) {
    setOpen(next);
    if (!key) return;
    try {
      sessionStorage.setItem(key, next ? "open" : "closed");
    } catch {
      // The tab may also have exhausted its storage quota.
    }
  }

  return [open, remember] as const;
}
