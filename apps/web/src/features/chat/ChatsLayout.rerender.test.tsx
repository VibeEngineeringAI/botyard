/**
 * The chat list with a large workspace (512 bots, 125 groups): typing in the
 * search, live events and navigation redraw only the rows they change, and
 * every row keeps its badges, links and actions.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@botyard/core";
import { applyEventToCache, dispatchWorkspaceEvent, resetWorkingBots } from "../../lib/events.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { botChats, ChatsLayout } from "./ChatsLayout.tsx";
import { keepRowsById } from "./hooks.ts";
import type { Inbox } from "./inbox.ts";
import type { Bot } from "@botyard/core";
import { sidebarWorkspace, type SidebarWorkspace } from "./ChatsLayout.fixture.ts";

// Each bot row draws one BotAvatar and each group row one GroupAvatar: counting them counts row renders.
const drawn = vi.hoisted(() => ({ bots: 0, groups: 0 }));
vi.mock("../../ui/index.ts", async (importOriginal) => {
  const ui = await importOriginal<typeof import("../../ui/index.ts")>();
  return {
    ...ui,
    BotAvatar: (props: Parameters<typeof ui.BotAvatar>[0]) => {
      drawn.bots++;
      return <ui.BotAvatar {...props} />;
    },
    GroupAvatar: (props: Parameters<typeof ui.GroupAvatar>[0]) => {
      drawn.groups++;
      return <ui.GroupAvatar {...props} />;
    },
  };
});

const resetDrawn = () => {
  drawn.bots = 0;
  drawn.groups = 0;
};

// Rendering 600+ rows in happy-dom while other test files run takes a few seconds.
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => {
  resetFetch();
  resetWorkingBots();
});

function serve(ws: SidebarWorkspace) {
  return mockApi({
    "GET /api/bots": () => ({ items: ws.bots }),
    "GET /api/conversations": (_body, url) =>
      url.searchParams.get("kind") === "bot-dm" ? { items: ws.between } : url.searchParams.get("shared") === "1" ? { items: ws.shared } : { items: ws.personal },
    "GET /api/conversations/:id": (_body, url) => ws.personal.find((c) => url.pathname.endsWith(`/${c.id}`)),
    "GET /api/computers": () => ({ items: ws.computers }),
  });
}

async function renderList(viewer: PublicUser, path = "/chats") {
  const ws = sidebarWorkspace(viewer);
  serve(ws);
  const view = renderWithProviders(<ChatsLayout />, undefined, { viewer, path });
  const nav = await screen.findByRole("navigation", { name: "Conversations" });
  await within(nav).findByText("Groups");
  // Let the bot, inbox and computer queries all settle before counting.
  await waitFor(() => expect(within(nav).getAllByRole("img", { name: /^Computer:/ }).length).toBeGreaterThan(0));
  resetDrawn();
  return { ...view, ws, nav };
}

const groupLinks = (nav: HTMLElement) => within(nav).queryAllByRole("link").filter((a) => /^\/chats\/(g_|dm_|s_)/.test(a.getAttribute("href") ?? ""));
// Every row shows its name in bold; the rest of them are bot rows.
const botRows = (nav: HTMLElement) => nav.querySelectorAll("strong").length - groupLinks(nav).length;

describe.each([
  ["an admin", testAdmin],
  ["a member", testMember],
])("the chat list for %s with 512 bots and 125 groups", (_who, viewer) => {
  beforeEach(resetDrawn);

  it("redraws no row that stays listed when the first letter is typed", async () => {
    const { nav } = await renderList(viewer);
    const groupsBefore = groupLinks(nav).length;
    await userEvent.type(screen.getByRole("searchbox", { name: "Search chats" }), "r");
    await waitFor(() => expect(groupLinks(nav).length).toBeLessThan(groupsBefore));
    // Still a dense match: most rows stay, none of them redrawn.
    expect(botRows(nav)).toBeGreaterThan(100);
    expect(groupLinks(nav).length).toBeGreaterThan(50);
    expect(drawn).toEqual({ bots: 0, groups: 0 });
  });

  it("narrows to a sparse match and back, drawing only the rows that come back", async () => {
    const { nav, ws } = await renderList(viewer);
    const box = screen.getByRole("searchbox", { name: "Search chats" });
    const allBots = botRows(nav);
    const allGroups = groupLinks(nav).length;
    expect(within(nav).getByText("Shared, from before accounts")).toBeTruthy();
    expect(groupLinks(nav).filter((a) => a.getAttribute("href")!.startsWith("/chats/s_"))).toHaveLength(ws.shared.length);
    await userEvent.type(box, "falcon 2");
    // Bots past the first 256 are numbered: only the "… Falcon 2" bots match, and the groups and chats they are in.
    const falcons = ws.bots.filter((b) => !b.archived && / Falcon 2$/.test(b.name));
    const shownBots = within(nav).queryAllByText(/ Falcon 2$/, { selector: "strong" }).length;
    expect(shownBots).toBeGreaterThan(0);
    expect(shownBots).toBeLessThanOrEqual(falcons.length);
    expect(botRows(nav)).toBe(shownBots);
    const shownGroups = groupLinks(nav).length;
    expect(shownGroups).toBeLessThan(allGroups / 5);
    expect(within(nav).queryByRole("link", { name: /^Archived/ })).toBeNull();
    expect(drawn).toEqual({ bots: 0, groups: 0 });
    await userEvent.clear(box);
    await waitFor(() => expect(groupLinks(nav)).toHaveLength(allGroups));
    expect(botRows(nav)).toBe(allBots);
    expect(within(nav).getByRole("link", { name: /^Archived/ })).toBeTruthy();
    // Clearing mounts the rows that were filtered out; the ones that matched are not redrawn.
    expect(drawn).toEqual({ bots: allBots - shownBots, groups: allGroups - shownGroups });
  });

  it("offers actions only on bots the viewer manages", async () => {
    const { nav, ws } = await renderList(viewer);
    const workspaceBot = ws.bots.find((b) => b.createdBy === undefined && !b.archived)!;
    const ownBot = ws.bots.find((b) => b.createdBy === viewer.id && !b.archived)!;
    expect(within(nav).getByRole("button", { name: `Actions for ${ownBot.name}` })).toBeTruthy();
    const workspaceActions = within(nav).queryByRole("button", { name: `Actions for ${workspaceBot.name}` });
    if (viewer.role === "admin") expect(workspaceActions).toBeTruthy();
    else expect(workspaceActions).toBeNull();
  });

  it("redraws only the row an event changes", async () => {
    const { nav, ws, client } = await renderList(viewer);
    // Not one that waits for approval: that status is shown instead of "Working".
    const unreadRow = ws.personal.find((c) => c.kind === "direct" && c.unread > 0 && !c.awaitingApproval)!;
    const link = () => nav.querySelector<HTMLAnchorElement>(`a[href='/chats/${unreadRow.id}']`)!;
    expect(within(link()).getByLabelText(`${unreadRow.unread} unread`)).toBeTruthy();

    // Read on another device.
    act(() => applyEventToCache(client, { type: "inbox.read", conversationId: unreadRow.id, userId: viewer.id }));
    await waitFor(() => expect(within(link()).queryByLabelText(/unread$/)).toBeNull());
    expect(drawn).toEqual({ bots: 1, groups: 0 });

    // A bot starts and stops answering.
    resetDrawn();
    act(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId: unreadRow.id, botId: unreadRow.botIds[0]!, active: true }));
    expect(within(link()).getByText("Working")).toBeTruthy();
    act(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId: unreadRow.id, botId: unreadRow.botIds[0]!, active: false }));
    expect(within(link()).queryByText("Working")).toBeNull();
    expect(drawn).toEqual({ bots: 2, groups: 0 });

    // A computer changes state.
    resetDrawn();
    const computer = ws.computers.find((k) => k.state === "stopped" && ws.personal.some((c) => c.botIds[0] === k.botId))!;
    act(() => applyEventToCache(client, { type: "computer.changed", computerId: computer.id, state: "busy" }));
    await waitFor(() => expect(drawn.bots).toBe(1));
    expect(drawn.groups).toBe(0);
  });

  it("moves a chat with a new message to the top and redraws only it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { nav, ws, client } = await renderList(viewer);
      const quiet = ws.personal.filter((c) => c.kind === "direct").at(-1)!;
      const fresh = { ...quiet, lastMessageAt: Date.now(), updatedAt: Date.now(), lastMessagePreview: "Shipped it.", unread: 1 };
      ws.personal = [fresh, ...ws.personal.filter((c) => c.id !== quiet.id)];
      act(() => applyEventToCache(client, { type: "message.created", conversationId: quiet.id, messageId: "m_new" }));
      await act(() => vi.advanceTimersByTimeAsync(150));
      const first = await waitFor(() => {
        const row = nav.querySelector<HTMLAnchorElement>("a[href^='/chats/']")!;
        expect(row.getAttribute("href")).toBe(`/chats/${quiet.id}`);
        return row;
      });
      expect(within(first).getByText("Shipped it.")).toBeTruthy();
      expect(within(first).getByLabelText("1 unread")).toBeTruthy();
      expect(drawn).toEqual({ bots: 1, groups: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates a bot's request count when another person's bot asks, redrawing only that row", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { nav, ws, client } = await renderList(viewer);
      const target = ws.bots.find((b) => b.createdBy === viewer.id && !b.archived)!;
      // The whole list item: the count may sit in the row or beside it.
      const requestsOf = () => {
        const name = within(nav).getByText(target.name, { selector: "strong" });
        const list = name.closest(".gap-0\\.5")!;
        return [...list.children].find((item) => item.contains(name))!.textContent ?? "";
      };
      const before = Number(/(\d+) requests?/.exec(requestsOf())?.[1] ?? 0);
      const askerIndex = ws.bots.findIndex((b) => b.createdBy && b.createdBy !== viewer.id && !b.archived && !b.connectedBots?.includes(target.id));
      ws.bots = ws.bots.map((b, i) => (i === askerIndex ? { ...b, connectedBots: [...(b.connectedBots ?? []), target.id] } : b));
      act(() => applyEventToCache(client, { type: "bot.changed", botId: ws.bots[askerIndex]!.id }));
      await act(() => vi.advanceTimersByTimeAsync(150));
      const label = before + 1 === 1 ? "1 request" : `${before + 1} requests`;
      await waitFor(() => expect(requestsOf()).toContain(label));
      // Only the asked bot's row changed (the asker is someone else's and is not listed).
      expect(drawn).toEqual({ bots: 1, groups: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves the highlight on navigation, redrawing only the two bot rows involved", async () => {
    const { nav, ws, router } = await renderList(viewer);
    const [a, b] = ws.personal.filter((c) => c.kind === "direct");
    await act(() => router.navigate({ to: "/chats/$conversationId", params: { conversationId: a!.id } }));
    expect(nav.querySelector(`a[href='/chats/${a!.id}']`)!.getAttribute("aria-current")).toBe("page");
    resetDrawn();
    await act(() => router.navigate({ to: "/chats/$conversationId", params: { conversationId: b!.id } }));
    expect(nav.querySelector(`a[href='/chats/${a!.id}']`)!.getAttribute("aria-current")).toBeNull();
    expect(nav.querySelector(`a[href='/chats/${b!.id}']`)!.getAttribute("aria-current")).toBe("page");
    expect(drawn).toEqual({ bots: 2, groups: 0 });

    // A group's highlight comes from its link; the group rows themselves are not redrawn.
    resetDrawn();
    const group = ws.personal.find((c) => c.kind === "group")!;
    await act(() => router.navigate({ to: "/chats/$conversationId", params: { conversationId: group.id } }));
    expect(nav.querySelector(`a[href='/chats/${group.id}']`)!.getAttribute("aria-current")).toBe("page");
    expect(drawn).toEqual({ bots: 1, groups: 0 });
  });
});

describe("the request index", () => {
  // The rule as written before the index: compare every pair.
  const pairwise = (bots: Bot[], bot: Bot) =>
    bots.filter((other) => !other.archived && other.createdBy !== bot.createdBy && other.connectedBots?.includes(bot.id) && !bot.connectedBots?.includes(other.id)).length;

  it.each([
    ["an admin", testAdmin],
    ["a member", testMember],
  ])("counts the same requests as comparing every pair, for %s", (_who, viewer) => {
    const { bots, personal } = sidebarWorkspace(viewer);
    const manages = (bot: Bot) => viewer.role === "admin" || bot.createdBy === viewer.id;
    const rows = botChats(bots, personal, viewer.id, manages);
    expect(rows.filter((r) => r.requests).length).toBeGreaterThan(20);
    for (const row of rows) if (row.bot) expect(row.requests ?? 0).toBe(manages(row.bot) ? pairwise(bots, row.bot) : 0);
  });

  it("counts a bot listed twice by one asker once, and ignores archived askers and unknown ids", () => {
    const { bots } = sidebarWorkspace(testMember, { bots: 16, groups: 0 });
    const mine = bots.find((b) => b.createdBy === testMember.id && !b.archived)!;
    const asker = { ...bots.find((b) => b.createdBy === "u_p0")!, connectedBots: [mine.id, mine.id, "b_gone"] };
    const archived = { ...asker, id: "b_old", archived: { at: 1, by: "u_p0", byName: "P", purgeAt: 2 } };
    const all = [...bots.filter((b) => b.id !== asker.id).map((b) => ({ ...b, connectedBots: b.id === mine.id ? [] : (b.connectedBots ?? []).filter((id) => id !== mine.id) })), asker, archived];
    expect(botChats(all, [], testMember.id).find((r) => r.bot?.id === mine.id)!.requests).toBe(1);
  });
});

describe("keepRowsById", () => {
  const page = (rows: Inbox["pages"][number]["items"], cursor?: string) => ({ items: rows, ...(cursor ? { cursor } : {}) });
  const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
  // As the server sends them: JSON, so no keys holding undefined.
  const personal = clone(sidebarWorkspace(testMember, { bots: 24, groups: 4 }).personal);

  it("keeps every unchanged row's object when one row moves to the top", () => {
    const old: Inbox = { pages: [page(personal.slice(0, 10), "x"), page(personal.slice(10))], pageParams: [undefined, "x"] };
    const moved = { ...clone(personal[7]!), unread: 3 };
    const fresh: Inbox = { pages: clone([page([moved, ...personal.slice(0, 7), ...personal.slice(8, 10)], "x"), page(personal.slice(10))]), pageParams: [undefined, "x"] };
    const out = keepRowsById(old, fresh) as Inbox;
    expect(out.pages[0]!.items[0]).toEqual(moved);
    out.pages[0]!.items.slice(1).forEach((row) => expect(row).toBe(personal.find((p) => p.id === row.id)));
    expect(out.pages[1]).toBe(old.pages[1]);
  });

  it("returns the old data when nothing changed, and new data when a cursor did", () => {
    const old: Inbox = { pages: [page(personal.slice(0, 10), "x")], pageParams: [undefined] };
    expect(keepRowsById(old, { pages: clone(old.pages), pageParams: [undefined] })).toBe(old);
    const recut = keepRowsById(old, { pages: [page(clone(personal.slice(0, 10)), "y")], pageParams: [undefined] }) as Inbox;
    expect(recut).not.toBe(old);
    expect(recut.pages[0]!.cursor).toBe("y");
    expect(recut.pages[0]!.items[3]).toBe(old.pages[0]!.items[3]);
    expect(keepRowsById(undefined, old)).toBe(old);
  });
});
