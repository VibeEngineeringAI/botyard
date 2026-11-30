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
    ["/computers", "/computers", "/computers"],
    ["/library", "/library", "/more"],
    ["/memory", "/memory", "/more"],
    ["/routines/r_1", "/routines", "/routines"],
    ["/webhooks", "/routines", "/routines"],
    ["/webhooks/wh_1", "/routines", "/routines"],
    ["/marketplace/skill-x", "/marketplace", "/more"],
    ["/usage", "/usage", "/more"],
    ["/settings", "/settings", "/more"],
    ["/account", "/account", "/more"],
    ["/more", null, "/more"],
    ["/nowhere", null, null],
    ["/botsy", null, null],
  ] as const)("%s → rail %s, tab %s", (path, rail, tab) => {
    expect(railSectionFor(path)).toBe(rail);
    expect(tabSectionFor(path)).toBe(tab);
  });
});
