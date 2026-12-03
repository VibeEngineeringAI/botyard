import { describe, expect, it } from "vitest";
import { railSectionFor, tabSectionFor } from "./nav.ts";

describe("active navigation section", () => {
  it.each([
    ["/chats", "/chats", "/chats"],
    ["/chats/c_1", "/chats", "/chats"],
    // A bot is its chat: its details, the new-chat form and the old Bots addresses are all Chats.
    ["/chats/new", "/chats", "/chats"],
    ["/chats/bots/b_1", "/chats", "/chats"],
    ["/bots", "/chats", "/chats"],
    ["/bots/b_1", "/chats", "/chats"],
    // Pending approvals are surfaced under Chats on desktop and in More on phones.
    ["/approvals", "/chats", "/more"],
    ["/computers", "/computers", "/computers"],
    // Knowledge hub: Library and Memory share one rail section.
    ["/library", "/library", "/more"],
    ["/memory", "/library", "/more"],
    // Automations: Routines and Webhooks share one rail section and tab.
    ["/routines", "/routines", "/routines"],
    ["/routines/r_1", "/routines", "/routines"],
    ["/webhooks", "/routines", "/routines"],
    ["/webhooks/wh_1", "/routines", "/routines"],
    ["/marketplace/skill-x", "/marketplace", "/more"],
    // Admin hub: Models, Routing, Usage and Workspace Settings share one rail section.
    ["/models", "/models", "/more"],
    ["/models/providers", "/models", "/more"],
    ["/routing", "/models", "/more"],
    ["/usage", "/models", "/more"],
    ["/settings", "/models", "/more"],
    ["/account", "/account", "/more"],
    ["/more", null, "/more"],
    ["/nowhere", null, null],
    ["/botsy", null, null],
  ] as const)("%s → rail %s, tab %s", (path, rail, tab) => {
    expect(railSectionFor(path)).toBe(rail);
    expect(tabSectionFor(path)).toBe(tab);
  });
});
