import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Conversation } from "@botyard/core";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { botChats, ChatsIndex, ChatsLayout, sharedDirectChats } from "./ChatsLayout.tsx";

afterEach(() => {
  resetFetch();
  vi.unstubAllGlobals();
});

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
    // With only the shared one, the bot has no chat of yours yet: opening it starts your own.
    expect(botChats([bot("b", 1)], [legacy], ME)[0]!.conversation).toBeUndefined();
  });

  it("lists your bots and workspace bots; other people's only once you chat with one", () => {
    const theirs = bot("theirs", 5, { createdBy: "u_mo" });
    const talked = bot("talked", 4, { createdBy: "u_mo" });
    const rows = botChats([bot("mine", 1), bot("workspace", 2, { createdBy: undefined }), theirs, talked], [direct("c_talked", "talked", 50)], ME);
    expect(rows.map((r) => r.bot?.id)).toEqual(["talked", "workspace", "mine"]);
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

  it("resumes the latest personal chat, skipping archived, missing and shared bots", async () => {
    list({
      "GET /api/bots": () => ({ items: [...items, bot("gone", 1, { archived: { at: 1, by: ME, byName: "Me", purgeAt: 100 } })] }),
      "GET /api/conversations": () => ({ items: [
        direct("shared", "b_fresh", 100, null),
        direct("missing", "deleted", 90),
        direct("old", "gone", 80),
        direct("mine", "b_talked", 70),
        direct("earlier", "b_fresh", 60),
      ] }),
    });
    renderWithProviders(<ChatsIndex />, undefined, { path: "/chats" });
    const link = await screen.findByRole("link", { name: "Resume chat" });
    expect(link.getAttribute("href")).toBe("/chats/mine");
    expect(screen.getByRole("heading").textContent).toContain("b_talked");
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
    // Someone else's bot is not a chat of yours; its request to connect is under "Needs you".
    expect(within(nav).queryByText("Mo's bot")).toBeNull();
    expect(within(nav).getByRole("button", { name: /^Fresh/ }).textContent).not.toContain("connect");
    // Bots messaging each other: their chats are listed too, read-only.
    expect(within(nav).getByText("Between bots")).toBeTruthy();
    expect(within(nav).getByRole("link", { name: /b_talked ↔ Fresh/ }).getAttribute("href")).toBe("/chats/dm_1");
  });

  it("opens the chat with a bot nobody has talked to yet", async () => {
    const api = list({ "POST /api/conversations": (body) => ({ ...direct("c_fresh", "b_fresh"), ...(body as object) }) });
    const { router } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: /^Fresh/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_fresh"));
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["b_fresh"] } }]);
  });

  it.each([
    ["an admin", testAdmin],
    ["a member", testMember],
  ] as const)("lets %s inspect a bot's requests without starting a chat, then come back", async (_who, viewer) => {
    const fresh = { ...bot("b_fresh", 2), name: "Fresh", createdBy: viewer.id };
    const asker = bot("b_mos", 3, { name: "Mo's bot", createdBy: "u_other", connectedBots: ["b_fresh"] });
    const api = mockApi({
      "GET /api/bots": () => ({ items: [fresh, asker] }),
      "GET /api/conversations": () => ({ items: [] }),
      "GET /api/computers": () => ({ items: [] }),
      "POST /api/conversations": () => direct("c_fresh", "b_fresh"),
    });
    const { router } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats", viewer });
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    const requests = await screen.findByRole("link", { name: /^Mo's bot asks to connect/ });
    requests.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/bots/b_fresh/advanced"));
    expect(router.state.location.hash).toBe("connections");
    expect(api.writes()).toEqual([]);
    // The row stays highlighted as the bot's page while its details are open.
    await waitFor(() => expect(within(nav).getByRole("button", { name: /^Fresh/ }).getAttribute("aria-current")).toBe("page"));
    router.history.back();
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
    expect(api.writes()).toEqual([]);
    // Choosing the bot itself still starts the chat: the first and only write.
    await userEvent.click(await within(nav).findByRole("button", { name: /^Fresh/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/c_fresh"));
    expect(api.writes()).toEqual([{ method: "POST", path: "/api/conversations", body: { kind: "direct", botIds: ["b_fresh"] } }]);
  });

  it("makes a new bot for a new chat and opens its chat", async () => {
    const api = list({
      "POST /api/bots": (body) => ({ ...bot("b_scout", 9), ...(body as object) }),
      "POST /api/conversations": () => direct("c_scout", "b_scout"),
    });
    const { router } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "New bot" }));
    // The dialog's code loads on first use; a cold test run transforms it first.
    const dialog = await screen.findByRole("dialog", { name: "New bot" }, { timeout: 5000 });
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByText("Give the bot a name.")).toBeTruthy();
    expect(api.writes()).toEqual([]);
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(within(dialog).getByText("Change colour and shape"));
    await userEvent.click(within(dialog).getByRole("radio", { name: "Twin antennae, hexagon badge" }));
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
    await userEvent.click(await screen.findByRole("button", { name: "New bot" }));
    const dialog = await screen.findByRole("dialog", { name: "New bot" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Fresh");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByText("A bot named Fresh already exists.")).toBeTruthy();
  });
});

describe("chat list loading", () => {
  const stubWidth = (wide: boolean) =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width: 900px") ? wide : false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  const serve = () =>
    mockApi({
      "GET /api/bots": () => ({ items: [bot("b_talked", 1)] }),
      "GET /api/conversations": () => ({ items: [direct("c_talked", "b_talked", 50)] }),
      "GET /api/computers": () => ({ items: [] }),
    });
  it("waits with chats between bots and shared chats while a phone shows a chat instead of the list", async () => {
    stubWidth(false);
    const api = serve();
    const { router } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/c_talked" });
    await waitFor(() => expect(api.calls.some((c) => c.path === "/api/bots")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const urls = () => api.calls.filter((c) => c.path === "/api/conversations").length;
    expect(urls()).toBe(1);
    await act(() => router.navigate({ to: "/chats" } as never));
    await waitFor(() => expect(urls()).toBe(3));
  });

  it("loads every section beside a chat on a wide screen", async () => {
    stubWidth(true);
    const api = serve();
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/c_talked" });
    await waitFor(() => expect(api.calls.filter((c) => c.path === "/api/conversations")).toHaveLength(3));
  });

  it("loads the new group form when it is first opened", async () => {
    serve();
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    expect(screen.queryByRole("dialog", { name: "New group" })).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "New group" }));
    expect(await screen.findByRole("dialog", { name: "New group" }, { timeout: 5000 })).toBeTruthy();
  });
});
