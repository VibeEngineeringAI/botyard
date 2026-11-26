import { describe, expect, it } from "vitest";
import { railSectionFor, tabSectionFor } from "./nav.ts";

describe("active navigation section", () => {
  it.each([
    ["/chats", "/chats", "/chats"],
    ["/chats/c_1", "/chats", "/chats"],
    ["/bots", "/bots", "/bots"],
    ["/bots/new", "/bots", "/bots"],
    ["/bots/b_1", "/bots", "/bots"],
    ["/computers", "/computers", "/computers"],
    ["/routines/r_1", "/routines", "/more"],
    ["/webhooks", "/routines", "/more"],
    ["/webhooks/wh_1", "/routines", "/more"],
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
