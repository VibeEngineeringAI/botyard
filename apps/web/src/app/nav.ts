import { Icon } from "../ui/index.ts";

/** The primary sections. The desktop rail shows all of them; the phone tab bar shows `tab: true` plus "More". */
export const sections = [
  { to: "/chats", label: "Chats", icon: Icon.Chats, tab: true },
  { to: "/bots", label: "Bots", icon: Icon.Bots, tab: true },
  { to: "/computers", label: "Computers", icon: Icon.Computers, tab: true },
  { to: "/routines", label: "Routines", icon: Icon.Routines, tab: false },
  { to: "/marketplace", label: "Marketplace", icon: Icon.Marketplace, tab: false },
] as const;

/** Pinned to the bottom of the rail. */
export const settingsSection = { to: "/settings", label: "Settings", icon: Icon.Settings } as const;

/** Listed on the phone "More" page. Webhooks has no rail slot; it is reached from Routines and More. */
export const moreSections = [
  { to: "/routines", label: "Routines", icon: Icon.Routines },
  { to: "/webhooks", label: "Webhooks", icon: Icon.Webhooks },
  { to: "/marketplace", label: "Marketplace", icon: Icon.Marketplace },
  { to: "/settings", label: "Settings", icon: Icon.Settings },
] as const;

export type RailSection = (typeof sections)[number]["to"] | typeof settingsSection.to;
export type TabSection = "/chats" | "/bots" | "/computers" | "/more";

const prefixed = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/** The rail item to highlight for a path. Webhooks live under Routines (the rail has no Webhooks slot). */
export function railSectionFor(pathname: string): RailSection | null {
  if (prefixed(pathname, "/webhooks")) return "/routines";
  if (prefixed(pathname, settingsSection.to)) return settingsSection.to;
  return sections.find((s) => prefixed(pathname, s.to))?.to ?? null;
}

/** The phone tab to highlight: the tab bar's own sections, else "More" for anything reached from More. */
export function tabSectionFor(pathname: string): TabSection | null {
  for (const s of sections) if (s.tab && prefixed(pathname, s.to)) return s.to;
  if (prefixed(pathname, "/more") || moreSections.some((s) => prefixed(pathname, s.to))) return "/more";
  return null;
}
