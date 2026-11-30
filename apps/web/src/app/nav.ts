import type { ComponentType } from "react";
import { Icon } from "../ui/index.ts";
import { LibraryIcon } from "../ui/libraryIcons.tsx";
import { ModelsIcon, UsageIcon } from "../ui/modelIcons.tsx";

/**
 * One navigation entry. `adminOnly` entries are hidden from members in the
 * rail, the tab bar and the More page (their routes should also be wrapped in
 * `<RequireAdmin>` from lib/viewer.tsx, which redirects members to Chats).
 */
export interface NavItem {
  to: string;
  label: string;
  icon: ComponentType<{ size?: number; className?: string }>;
  /** Shown in the phone tab bar (primary sections only). */
  tab?: boolean;
  adminOnly?: boolean;
}

/** The primary sections. The desktop rail shows all of them; the phone tab bar shows `tab: true` plus "More". */
export const sections = [
  { to: "/chats", label: "Chats", icon: Icon.Chats, tab: true },
  { to: "/approvals", label: "Approvals", icon: Icon.Shield, tab: false },
  { to: "/computers", label: "Computers", icon: Icon.Computers, tab: true },
  { to: "/routines", label: "Routines", icon: Icon.Routines, tab: true },
  { to: "/library", label: "Library", icon: LibraryIcon, tab: false },
  { to: "/memory", label: "Memory", icon: Icon.Brain, tab: false },
  { to: "/marketplace", label: "Marketplace", icon: Icon.Marketplace, tab: false },
  { to: "/models", label: "Models", icon: ModelsIcon, tab: false, adminOnly: true },
  { to: "/usage", label: "Usage", icon: UsageIcon, tab: false, adminOnly: true },
] as const satisfies readonly NavItem[];

/** Pinned to the bottom of the rail. */
export const settingsSection = { to: "/settings", label: "Settings", icon: Icon.Settings } as const satisfies NavItem;

/** The signed-in person's own page. Reached from their picture at the foot of the rail and the top of "More". */
export const accountSection = { to: "/account", label: "Account", icon: Icon.User } as const satisfies NavItem;

/** Listed on the phone "More" page. Webhooks has no rail slot; it is reached from Routines and More. */
export const moreSections = [
  { to: "/approvals", label: "Approvals", icon: Icon.Shield },
  { to: "/library", label: "Library", icon: LibraryIcon },
  { to: "/memory", label: "Memory", icon: Icon.Brain },
  { to: "/webhooks", label: "Webhooks", icon: Icon.Webhooks },
  { to: "/marketplace", label: "Marketplace", icon: Icon.Marketplace },
  { to: "/models", label: "Models", icon: ModelsIcon, adminOnly: true },
  { to: "/usage", label: "Usage", icon: UsageIcon, adminOnly: true },
  { to: "/settings", label: "Settings", icon: Icon.Settings },
] as const satisfies readonly NavItem[];

/** The entries a viewer may see: everything for admins, no `adminOnly` entries for members. */
export function visibleNav<T extends NavItem>(items: readonly T[], isAdmin: boolean): T[] {
  return items.filter((item: NavItem) => isAdmin || item.adminOnly !== true);
}

export type RailSection = (typeof sections)[number]["to"] | typeof settingsSection.to | typeof accountSection.to;
export type TabSection = "/chats" | "/computers" | "/routines" | "/more";

const prefixed = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/** The rail item to highlight for a path. Webhooks live under Routines (the rail has no Webhooks slot). */
export function railSectionFor(pathname: string): RailSection | null {
  if (prefixed(pathname, "/webhooks")) return "/routines";
  // Bots and chats are one section: a bot is its chat.
  if (prefixed(pathname, "/bots")) return "/chats";
  // The routing log is part of the Models section.
  if (prefixed(pathname, "/routing")) return "/models";
  if (prefixed(pathname, settingsSection.to)) return settingsSection.to;
  if (prefixed(pathname, accountSection.to)) return accountSection.to;
  return sections.find((s) => prefixed(pathname, s.to))?.to ?? null;
}

/** The phone tab to highlight: the tab bar's own sections, else "More" for anything reached from More. */
export function tabSectionFor(pathname: string): TabSection | null {
  if (prefixed(pathname, "/bots")) return "/chats";
  if (prefixed(pathname, "/webhooks")) return "/routines";
  for (const s of sections) if (s.tab && prefixed(pathname, s.to)) return s.to;
  if (prefixed(pathname, "/more") || prefixed(pathname, "/routing") || prefixed(pathname, accountSection.to) || moreSections.some((s) => prefixed(pathname, s.to))) return "/more";
  return null;
}
