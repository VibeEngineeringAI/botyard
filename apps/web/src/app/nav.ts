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
