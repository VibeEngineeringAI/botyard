/** Archiving and deleting from the Chats list: bot rows have a ⋯ menu and also swipe on phones; archived bots are listed apart. */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Conversation } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { botChats, ChatsLayout } from "./ChatsLayout.tsx";

afterEach(() => {
  resetFetch();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DAY = 86_400_000;
const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({ ...fixtureBots[0]!, id, name, createdAt: 1, createdBy: testAdmin.id, connectedBots: [], ...extra });
const archivedAgo = (b: Bot, days: number, by = testAdmin.id, byName = testAdmin.name): Bot => {
  const at = Date.now() - days * DAY;
  return { ...b, archived: { at, by, byName, purgeAt: at + BOT_ARCHIVE_RETENTION_MS } };
};
const atlas = bot("b_atlas", "Atlas");
const quill = bot("b_quill", "Quill");
const moss = bot("b_moss", "Moss", { createdBy: "u_sam" });
const group: Conversation = { ...fixtureConversations[5]!, id: "g_1", kind: "group", title: "Launch room", botIds: ["b_atlas"] };

function stubWidth(wide: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width: 900px") ? wide : false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

/** The list's server: `bots()` is read on every request so tests can change it. */
function serve(bots: () => Bot[], extra: Record<string, (body: unknown) => unknown> = {}, conversations: Conversation[] = [group]) {
  return mockApi({
    "GET /api/bots": () => ({ items: bots() }),
    "GET /api/conversations": (_b, url) => ({ items: url.searchParams.get("kind") === "bot-dm" ? [] : conversations }),
    "GET /api/computers": () => ({ items: [] }),
    ...extra,
  });
}

const conversationsNav = () => screen.findByRole("navigation", { name: "Conversations" });

describe("botChats and archived bots", () => {
  it("leaves archived bots out of the bot rows, with their chats", () => {
    const direct = { ...fixtureConversations[0]!, id: "c_quill", kind: "direct" as const, botIds: ["b_quill"], ownerId: testAdmin.id };
    const rows = botChats([atlas, archivedAgo(quill, 1)], [direct], testAdmin.id);
    expect(rows.map((r) => [r.bot?.id, r.conversation?.id])).toEqual([["b_atlas", undefined]]);
  });
});

describe("the Chats list", () => {
  it("lists archived bots apart, behind an Archived row with a count", async () => {
    stubWidth(true);
    serve(() => [atlas, archivedAgo(quill, 3), archivedAgo(moss, 26)]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await conversationsNav();
    await within(nav).findByText("Atlas");
    expect(within(nav).queryByText("Quill")).toBeNull();
    const link = within(nav).getByRole("link", { name: /^Archived/ });
    expect(link.getAttribute("href")).toBe("/chats/archived");
    expect(link.textContent).toContain("2");
  });

  it("has no Archived row when nothing is archived, or while searching", async () => {
    stubWidth(true);
    serve(() => [atlas, archivedAgo(quill, 3)]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await conversationsNav();
    await within(nav).findByRole("link", { name: /^Archived/ });
    await userEvent.type(screen.getByRole("searchbox", { name: "Search chats" }), "atl");
    expect(within(nav).queryByRole("link", { name: /^Archived/ })).toBeNull();
  });

  it("archives from a bot row's ⋯ menu on desktop, and Undo restores it", async () => {
    stubWidth(true);
    let stored = atlas;
    const server = serve(() => [stored], {
      "GET /api/bots/b_atlas": () => stored,
      "POST /api/bots/b_atlas/archive": () => (stored = archivedAgo(atlas, 0)),
      "POST /api/bots/b_atlas/restore": () => (stored = atlas),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Bot details", "Archive", "Delete permanently…"]);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Archive" }));
    const toast = (await screen.findByText("Atlas archived. Deleted for good in 30 days.")).closest("[role=status]") as HTMLElement;
    await waitFor(async () => expect(within(await conversationsNav()).queryByRole("button", { name: /^Atlas/ })).toBeNull());
    await userEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/b_atlas/archive", "/api/bots/b_atlas/restore"]));
    await within(await conversationsNav()).findByRole("button", { name: /^Atlas/ });
  });

  it("an old Undo does nothing once the bot was restored and archived again", async () => {
    stubWidth(true);
    let stored = atlas;
    let first = 0;
    const server = serve(() => [stored], {
      "GET /api/bots/b_atlas": () => stored,
      "POST /api/bots/b_atlas/archive": () => {
        stored = archivedAgo(atlas, 0);
        first = stored.archived!.at;
        return stored;
      },
      // The server restores only the archive the Undo names.
      "POST /api/bots/b_atlas/restore": (body) =>
        (body as { archivedAt?: number }).archivedAt === stored.archived?.at ? (stored = atlas) : apiError(409, "changed", "Atlas was archived again since."),
    });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));
    const toast = (await screen.findByText("Atlas archived. Deleted for good in 30 days.")).closest("[role=status]") as HTMLElement;
    // Meanwhile, elsewhere: restored and archived again.
    stored = { ...stored, archived: { ...stored.archived!, at: first + 1000 } };
    await userEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Atlas changed after you archived it, so nothing was undone.")).toBeTruthy();
    expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/b_atlas/archive", "/api/bots/b_atlas/restore"]);
    expect(server.writes()[1]!.body).toEqual({ archivedAt: first });
    expect(stored.archived?.at).toBe(first + 1000);
  });

  it.each([true, false])("opens the delete confirmation for a workspace bot from its menu (wide %s)", async wide => {
    stubWidth(wide);
    serve(() => [{ ...atlas, createdBy: undefined }], { "GET /api/routines": () => ({ items: [] }) });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Delete permanently…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    expect(within(dialog).getByRole("button", { name: "Archive instead" })).toBeTruthy();
  });

  it("drops unused sample chats when the admin deletes the last bot and keeps its history", async () => {
    stubWidth(false);
    let bots = [{ ...atlas, createdBy: undefined }];
    const unused = { ...group, kind: "direct" as const, title: "Unused sample chat", ownerId: undefined, lastMessageAt: undefined, lastMessagePreview: undefined };
    const history = { ...unused, id: "with_messages", title: "Earlier messages", lastMessageAt: 10 };
    const emptyRoom = { ...unused, id: "conv_launch", kind: "group" as const, title: "Launch room" };
    serve(() => bots, {
      "GET /api/routines": () => ({ items: [] }),
      "DELETE /api/bots/b_atlas": () => { bots = []; return { ok: true }; },
    }, [unused, history, emptyRoom]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await conversationsNav();
    await within(nav).findByText("Unused sample chat");
    await userEvent.click(await within(nav).findByRole("button", { name: "Actions for Atlas" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Delete permanently…" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(within(nav).queryByText("Unused sample chat")).toBeNull());
    expect(within(nav).queryByText("Launch room")).toBeNull();
    expect(within(nav).getByRole("link", { name: /Earlier messages/ })).toBeTruthy();
  });

  it("offers no menu and no swipe actions on someone else's bot to a member", async () => {
    stubWidth(true);
    const theirs = bot("b_juno", "Juno", { createdBy: "u_sam" });
    const chat = { ...fixtureConversations[0]!, id: "c_juno", kind: "direct" as const, botIds: ["b_juno"], ownerId: testMember.id };
    serve(() => [theirs], {}, [chat]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats", viewer: testMember });
    await within(await conversationsNav()).findByText("Juno");
    expect(screen.queryByRole("button", { name: "Actions for Juno" })).toBeNull();
    expect(document.querySelector("[data-swipe-actions]")).toBeNull();
  });

  it("archives on a full swipe on phones; group rows don't swipe", async () => {
    stubWidth(false);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(390);
    const server = serve(() => [atlas], { "POST /api/bots/b_atlas/archive": () => archivedAgo(atlas, 0) });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
    const nav = await conversationsNav();
    const row = (await within(nav).findByRole("button", { name: /^Atlas/ })).parentElement!;
    expect(document.querySelectorAll("[data-swipe-row]")).toHaveLength(1);
    expect(within(nav).getByRole("link", { name: /Launch room/ }).closest("[data-swipe-row]")).toBeNull();
    const at = { pointerId: 1, pointerType: "touch", clientY: 100 };
    fireEvent.pointerDown(row, { ...at, clientX: 360 });
    for (const x of [340, 250, 100]) fireEvent.pointerMove(row, { ...at, clientX: x });
    fireEvent.pointerUp(row, { ...at, clientX: 100 });
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/b_atlas/archive"]));
    expect(await screen.findByText("Atlas archived. Deleted for good in 30 days.")).toBeTruthy();
  });
});

describe("the archived list (/chats/archived)", () => {
  it("says who archived each bot, when, and how many days are left", async () => {
    stubWidth(true);
    serve(() => [atlas, archivedAgo(quill, 3), archivedAgo(moss, 26, "u_sam", "Sam")]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/archived" });
    const list = await screen.findByRole("navigation", { name: "Archived bot list" });
    const rows = await within(list).findAllByRole("link");
    expect(rows.map((r) => r.querySelector("strong")?.textContent)).toEqual(["Quill", "Moss"]);
    expect(rows[0]!.getAttribute("href")).toBe("/chats/bots/b_quill/advanced");
    // The list's code loads on first use; its first frame may still read the shared clock's previous tick.
    await waitFor(() => expect(rows[0]!.textContent).toContain("27 days left"));
    expect(rows[0]!.textContent).toContain("Deleted in 27 days");
    expect(rows[0]!.textContent).toContain("Archived by you · 3 days ago");
    expect(rows[1]!.textContent).toContain("Archived by Sam · 26 days ago");
    expect(within(rows[1]!).getByText("4 days left").parentElement!.className).toContain("text-danger");
    expect(within(rows[0]!).getByText("27 days left").parentElement!.className).not.toContain("text-danger");
    expect(screen.getByRole("link", { name: "Back to chats" }).getAttribute("href")).toBe("/chats");
  });

  it("stays beside an archived bot's details", async () => {
    stubWidth(true);
    serve(() => [atlas, archivedAgo(quill, 3)]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/bots/b_quill" });
    expect(await screen.findByRole("navigation", { name: "Archived bot list" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Conversations" })).toBeNull();
  });

  it("shows the chat list beside an active bot's details", async () => {
    stubWidth(true);
    serve(() => [atlas, archivedAgo(quill, 3)]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/bots/b_atlas" });
    expect(await conversationsNav()).toBeTruthy();
  });

  it("lets a manager restore from an archived row's ⋯ menu", async () => {
    stubWidth(true);
    const server = serve(() => [archivedAgo(quill, 3), archivedAgo(moss, 26, "u_sam", "Sam")], { "POST /api/bots/b_quill/restore": () => quill });
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/archived" });
    await userEvent.click(await screen.findByRole("button", { name: "Actions for Quill" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Restore Quill", "Delete now…"]);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Restore Quill" }));
    await waitFor(() => expect(server.writes().map((w) => w.path)).toEqual(["/api/bots/b_quill/restore"]));
  });

  it("tells someone who can't restore a bot who can, with no menu", async () => {
    stubWidth(true);
    serve(() => [archivedAgo(moss, 2, "u_sam", "Sam")]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/archived", viewer: testMember });
    expect(await screen.findByText("Only the person who created it or an admin can restore it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Actions for/ })).toBeNull();
  });

  it("says when nothing is archived", async () => {
    stubWidth(true);
    serve(() => [atlas]);
    renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/archived" });
    expect(await screen.findByText("Nothing archived.")).toBeTruthy();
  });
});
