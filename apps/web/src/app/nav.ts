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

export interface NavGroup {
  id: string;
  label?: string;
  adminOnly?: boolean;
  items: readonly NavItem[];
}

/**
 * Top workspace sections in the desktop rail (5 items).
 * The phone tab bar shows the `tab: true` entries plus "More".
 */
export const sections = [
  { to: "/chats", label: "Chats", icon: Icon.Chats, tab: true },
  { to: "/routines", label: "Automations", icon: Icon.Routines, tab: true },
  { to: "/library", label: "Knowledge", icon: LibraryIcon, tab: false },
  { to: "/marketplace", label: "Marketplace", icon: Icon.Marketplace, tab: false },
  { to: "/computers", label: "Computers", icon: Icon.Computers, tab: true },
] as const satisfies readonly NavItem[];

/** Admin hub entry pinned to the bottom of the desktop rail (Models, Usage, Workspace Settings). */
export const adminSection = { to: "/models", label: "Admin", icon: Icon.Settings, adminOnly: true } as const satisfies NavItem;

/** Workspace settings entry (admin-only, part of the Admin hub). */
export const settingsSection = { to: "/settings", label: "Workspace Settings", icon: Icon.Settings, adminOnly: true } as const satisfies NavItem;

/** The signed-in person's own page. Reached from their picture at the foot of the rail and the top of "More". */
export const accountSection = { to: "/account", label: "Account", icon: Icon.User } as const satisfies NavItem;

/** Grouped sections listed on the phone "More" page. */
export const moreGroups: readonly NavGroup[] = [
  {
    id: "workspace",
    items: [
      { to: "/approvals", label: "Approvals", icon: Icon.Shield },
      { to: "/marketplace", label: "Marketplace", icon: Icon.Marketplace },
    ],
  },
  {
    id: "knowledge",
    label: "Knowledge",
    items: [
      { to: "/library", label: "Library", icon: LibraryIcon },
      { to: "/memory", label: "Memory", icon: Icon.Brain },
    ],
  },
  {
    id: "admin",
    label: "Admin",
    adminOnly: true,
    items: [
      { to: "/models", label: "Models", icon: ModelsIcon, adminOnly: true },
      { to: "/usage", label: "Usage", icon: UsageIcon, adminOnly: true },
      { to: "/settings", label: "Workspace Settings", icon: Icon.Settings, adminOnly: true },
    ],
  },
];

/** Flat list of every entry on the phone "More" page. */
export const moreSections: readonly NavItem[] = moreGroups.flatMap((group) => group.items);

/** The entries a viewer may see: everything for admins, no `adminOnly` entries for members. */
export function visibleNav<T extends NavItem>(items: readonly T[], isAdmin: boolean): T[] {
  return items.filter((item: NavItem) => isAdmin || item.adminOnly !== true);
}

export type RailSection = (typeof sections)[number]["to"] | typeof adminSection.to | typeof accountSection.to;
export type TabSection = "/chats" | "/routines" | "/computers" | "/more";

const prefixed = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/**
 * The rail item to highlight for a path:
 * - Bots and Approvals live under Chats
 * - Webhooks live under Automations (/routines)
 * - Memory lives under Knowledge (/library)
 * - Models, Routing, Usage and Settings live under Admin (/models)
 */
export function railSectionFor(pathname: string): RailSection | null {
  if (prefixed(pathname, "/bots") || prefixed(pathname, "/approvals")) return "/chats";
  if (prefixed(pathname, "/webhooks")) return "/routines";
  if (prefixed(pathname, "/memory")) return "/library";
  if (
    prefixed(pathname, "/models") ||
    prefixed(pathname, "/routing") ||
    prefixed(pathname, "/usage") ||
    prefixed(pathname, "/settings")
  ) {
    return adminSection.to;
  }
  if (prefixed(pathname, accountSection.to)) return accountSection.to;
  return sections.find((s) => prefixed(pathname, s.to))?.to ?? null;
}

/** The phone tab to highlight: the tab bar's own sections, else "More" for anything reached from More. */
export function tabSectionFor(pathname: string): TabSection | null {
  if (prefixed(pathname, "/bots")) return "/chats";
  if (prefixed(pathname, "/webhooks")) return "/routines";
  for (const s of sections) if (s.tab && prefixed(pathname, s.to)) return s.to;
  if (
    prefixed(pathname, "/more") ||
    prefixed(pathname, "/routing") ||
    prefixed(pathname, accountSection.to) ||
    moreSections.some((s) => prefixed(pathname, s.to))
  ) {
    return "/more";
  }
  return null;
}
