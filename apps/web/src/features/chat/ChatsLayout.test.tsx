import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Conversation } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { botChats, ChatsLayout, sharedDirectChats } from "./ChatsLayout.tsx";

afterEach(resetFetch);

const ME = testAdmin.id;
const bot = (id: string, createdAt: number, extra: Partial<Bot> = {}): Bot => ({ ...fixtureBots[0]!, id, name: id, createdAt, createdBy: ME, connectedBots: [], ...extra });
const direct = (id: string, botId: string, lastMessageAt?: number, ownerId: string | null = ME): Conversation => {
  const { ownerId: _owner, ...base } = fixtureConversations[0]!;
  return { ...base, id, kind: "direct", botIds: [botId], title: `old ${botId}`, lastMessageAt, ...(ownerId ? { ownerId } : {}) };
};

describe("botChats", () => {
  it("gives every bot one row, most recent chat first, then bots never chatted with, newest first", () => {
    const rows = botChats([bot("quiet_old", 1), bot("busy", 2), bot("quiet_new", 3), bot("recent", 4)], [direct("c_recent", "recent", 900), direct("c_busy", "busy", 500)], ME);
    expect(rows.map((r) => [r.bot?.id, r.conversation?.id])).toEqual([
      ["recent", "c_recent"],
      ["busy", "c_busy"],
      ["quiet_new", undefined],
      ["quiet_old", undefined],
    ]);
  });

  it("keeps a chat whose bot was deleted, and ignores groups", () => {
    const group = { ...fixtureConversations[5]! };
    const rows = botChats([bot("live", 1)], [direct("c_gone", "gone", 10), group], ME);
    expect(rows.map((r) => [r.bot?.id, r.conversation?.id])).toEqual([
      [undefined, "c_gone"],
      ["live", undefined],
    ]);
  });

  it("never takes a newer ownerless chat from before accounts for yours; it is listed as shared", () => {
    const legacy = direct("c_legacy", "b", 99, null);
    const mine = direct("c_mine", "b", 10);
    const rows = botChats([bot("b", 1)], [legacy, mine], ME);
    expect(rows.map((r) => r.conversation?.id)).toEqual(["c_mine"]);
    expect(sharedDirectChats([legacy, mine], ME).map((c) => c.id)).toEqual(["c_legacy"]);
    // An empty one (older servers seeded one per bot) would list the bot twice: left out.
    expect(sharedDirectChats([direct("c_seeded", "b", undefined, null)], ME)).toEqual([]);
    // With only the shared one, the bot has no chat of yours yet: opening it starts your own.
    expect(botChats([bot("b", 1)], [legacy], ME)[0]!.conversation).toBeUndefined();
  });

  it("lists your bots and workspace bots; other people's only once you chat with one", () => {
    const theirs = bot("theirs", 5, { createdBy: "u_mo" });
    const talked = bot("talked", 4, { createdBy: "u_mo" });
    const rows = botChats([bot("mine", 1), bot("workspace", 2, { createdBy: undefined }), theirs, talked], [direct("c_talked", "talked", 50)], ME);
    expect(rows.map((r) => r.bot?.id)).toEqual(["talked", "workspace", "mine"]);
  });

  it("counts other people's bots asking to talk with a bot you manage", () => {
    const mine = bot("mine", 1, { connectedBots: ["connected"] });
    const askers = [bot("asks", 2, { createdBy: "u_mo", connectedBots: ["mine"] }), bot("connected", 3, { createdBy: "u_mo", connectedBots: ["mine"] })];
    // Your own bot listing it is not a request: bots with one creator follow "who it may message".
    const own = bot("own", 4, { connectedBots: ["mine"] });
    expect(botChats([mine, own, ...askers], [], ME).find((r) => r.bot?.id === "mine")!.requests).toBe(1);
    expect(botChats([mine, own, ...askers], [], ME, () => false).find((r) => r.bot?.id === "mine")!.requests).toBeUndefined();
  });

  it("uses the newest direct chat when older data has two for one bot", () => {
    const rows = botChats([bot("b", 1)], [direct("c_new", "b", 20), direct("c_old", "b", 10)], ME);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.conversation?.id).toBe("c_new");
  });
});

describe("chat list", () => {
  const items = [bot("b_talked", 1), { ...bot("b_fresh", 2), name: "Fresh" }, bot("b_mos", 3, { name: "Mo's bot", createdBy: "u_mo", connectedBots: ["b_fresh"] })];
  const list = (extra: Record<string, (body: unknown) => unknown> = {}) =>
    mockApi({
      "GET /api/bots": () => ({ items }),
      "GET /api/conversations": (_body, url) =>
        url.searchParams.get("kind") === "bot-dm"
          ? { items: [{ ...fixtureConversations[5]!, id: "dm_1", kind: "bot-dm", title: "b_talked ↔ Fresh", botIds: ["b_talked", "b_fresh"] }] }
          : { items: [direct("c_talked", "b_talked", 50), fixtureConversations[5]!] },
      "GET /api/computers": () => ({ items: [] }),
      ...extra,
    });

  it("lists bots as chats, with groups in their own section", async () => {
    list();
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    await within(nav).findByText("Fresh");
    expect(within(nav).getByText("Bots")).toBeTruthy();
    expect(within(nav).getByText("Groups")).toBeTruthy();
    expect(within(nav).getByRole("link", { name: /^b_talked(?! ↔)/ }).getAttribute("href")).toBe("/chats/c_talked");
    expect(within(nav).getByRole("link", { name: /Launch room/ })).toBeTruthy();
    // Someone else's bot is not a chat of yours, but its request to talk shows on your bot.
    expect(within(nav).queryByText("Mo's bot")).toBeNull();
    expect(within(nav).getByRole("button", { name: /Fresh/ }).textContent).toContain("1 request");
    // Bots messaging each other: their chats are listed too, read-only.
    expect(within(nav).getByText("Between bots")).toBeTruthy();
    expect(within(nav).getByRole("link", { name: /b_talked ↔ Fresh/ }).getAttribute("href")).toBe("/chats/dm_1");
  });

  it("opens the chat with a bot nobody has talked to yet", async () => {
    const api = list({ "POST /api/conversations": (body) => ({ ...direct("c_fresh", "b_fresh"), ...(body as object) }) });
    const { router } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: /Fresh/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_fresh"));
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["b_fresh"] } }]);
  });

  it("makes a new bot for a new chat and opens its chat", async () => {
    const api = list({
      "POST /api/bots": (body) => ({ ...bot("b_scout", 9), ...(body as object) }),
      "POST /api/conversations": () => direct("c_scout", "b_scout"),
    });
    const { router } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "New chat" }));
    const dialog = await screen.findByRole("dialog", { name: "New chat" });
    // Name, colour and shape only; the server's defaults cover the rest.
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByText("Give the bot a name.")).toBeTruthy();
    expect(api.writes()).toEqual([]);
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(within(dialog).getByRole("radio", { name: "hex" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_scout"));
    const [create, open] = api.writes();
    expect(create).toMatchObject({ method: "POST", path: "/api/bots", body: { name: "Scout", glyph: "hex" } });
    expect(Object.keys(create!.body as object)).not.toEqual(expect.arrayContaining(["routing", "modelPolicyId"]));
    expect(open).toEqual({ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["b_scout"] } });
  });

  it("keeps the dialog open with the server's reason when the name is taken", async () => {
    list({ "POST /api/bots": () => Response.json({ error: { code: "conflict", message: "A bot named Fresh already exists." } }, { status: 409 }) });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "New chat" }));
    const dialog = await screen.findByRole("dialog", { name: "New chat" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Fresh");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByText("A bot named Fresh already exists.")).toBeTruthy();
  });
});
