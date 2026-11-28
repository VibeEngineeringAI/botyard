import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { CONVERSATION_PAGE_MAX, CONVERSATION_PAGE_SIZE, type Bot, type ConversationListItem } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { atlas } from "../models/testkit.ts";
import { setFetch } from "../../lib/api.ts";
import { BotEditor } from "./BotEditor.tsx";
import { archivedChatKey, AUTO_PAGES, PAGE_LIMIT } from "./archivedChat.ts";
import { apiError, mockApi, resetFetch, type Handler } from "./testApi.ts";

afterEach(resetFetch);

const at = Date.now() - 3 * 86_400_000;
const bot: Bot = { ...atlas, createdBy: testMember.id, archived: { at, by: testMember.id, byName: testMember.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS } };

const row = (over: Partial<ConversationListItem>): ConversationListItem => ({
  id: "conv_x",
  kind: "group",
  title: "",
  botIds: ["bot_juno", "bot_other"],
  maxBotTurns: 3,
  ownerId: testMember.id,
  memberIds: [],
  unread: 0,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const direct = row({ id: "conv_atlas", kind: "direct", title: "Atlas", botIds: [bot.id] });
/** Page one of the inbox: 100 newer group chats, with more after the cursor. */
const newerGroups = Array.from({ length: CONVERSATION_PAGE_SIZE }, (_, i) => row({ id: `conv_g${i}`, lastMessageAt: 1_000 + i }));
const pageOne = { items: newerGroups, cursor: "after_100" };
const otherDirect = (i: number) => row({ id: `conv_d${i}`, kind: "direct", botIds: [`bot_${i}`] });

/** `inbox` answers the chat list; `directs` answers the read-only `?kind=direct` pages. */
function renderPage(inbox: Handler, directs?: Handler) {
  const server = mockApi({
    "GET /api/routines": () => ({ items: [] }),
    "GET /api/conversations": (body, url) => (url.searchParams.get("kind") === "direct" ? directs!(body, url) : inbox(body, url)),
  });
  const { client } = renderWithProviders(<BotEditor bot={bot} providers={[]} bots={[bot]} />, undefined, { viewer: testMember });
  return Object.assign(server, { client });
}

const writes = (server: ReturnType<typeof mockApi>) => server.writes();

describe("An archived bot's Open chat", () => {
  it("keeps the page size equal to the server's largest", () => {
    expect(PAGE_LIMIT).toBe(CONVERSATION_PAGE_MAX);
  });

  it("finds the viewer's chat at rank 101 by reading direct chats only, sending nothing", async () => {
    const urls: string[] = [];
    const inboxUrls: string[] = [];
    const server = renderPage(
      (_b, url) => (inboxUrls.push(url.search), url.searchParams.get("cursor") ? { items: [direct] } : pageOne),
      (_b, url) => (urls.push(url.search), { items: [direct] }),
    );
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
    expect(urls).toEqual([`?kind=direct&limit=${PAGE_LIMIT}`]);
    expect(writes(server)).toEqual([]);
    // The chat list itself stayed on its first page.
    expect(inboxUrls).toEqual([""]);
  });

  it("links straight to a chat on the loaded page without looking further", async () => {
    let looked = false;
    renderPage(() => ({ items: [...newerGroups.slice(0, 5), direct], cursor: "more" }), () => ((looked = true), { items: [] }));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
    expect(looked).toBe(false);
  });

  it("says there is no chat when the whole inbox is loaded and none is in it", async () => {
    let looked = false;
    renderPage(() => ({ items: newerGroups.slice(0, 3) }), () => ((looked = true), { items: [] }));
    expect(await screen.findByText("You have no chat with Atlas.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open chat" })).toBeNull();
    expect(looked).toBe(false);
  });

  it("follows the direct-chat cursor and says there is none once it runs out", async () => {
    const cursors: (string | null)[] = [];
    const server = renderPage(
      () => pageOne,
      (_b, url) => {
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        return cursor ? { items: [otherDirect(2)] } : { items: [otherDirect(1)], cursor: "d2" };
      },
    );
    expect(await screen.findByText("You have no chat with Atlas.")).toBeTruthy();
    expect(cursors).toEqual([null, "d2"]);
    expect(writes(server)).toEqual([]);
  });

  it(`stops after ${AUTO_PAGES} pages and reads more only when asked`, async () => {
    let served = 0;
    renderPage(
      () => pageOne,
      (_b, url) => {
        served++;
        const n = Number(url.searchParams.get("cursor") ?? 0);
        return n === AUTO_PAGES + 1 ? { items: [direct] } : { items: [otherDirect(n)], cursor: String(n + 1) };
      },
    );
    await userEvent.click(await screen.findByRole("button", { name: "Look further" }));
    expect(served).toBe(AUTO_PAGES + 1);
    // Says how far it has looked, which grows with each page read on request.
    expect(await screen.findByText(`Not in your latest ${((AUTO_PAGES + 1) * PAGE_LIMIT).toLocaleString("en")} chats.`)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Look further" }));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
    expect(served).toBe(AUTO_PAGES + 2);
  });

  it("shows the lookup while it runs", async () => {
    let answer: ((r: Response) => void) | undefined;
    setFetch((async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://test");
      if (url.searchParams.get("kind") === "direct") return new Promise<Response>((r) => (answer = r));
      return Response.json(url.pathname === "/api/conversations" ? pageOne : { items: [] });
    }) as typeof fetch);
    renderWithProviders(<BotEditor bot={bot} providers={[]} bots={[bot]} />, undefined, { viewer: testMember });
    await waitFor(() => expect(answer).toBeDefined());
    const busy = screen.getByRole("button", { name: "Open chat" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    await act(async () => answer!(Response.json({ items: [direct] })));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
  });

  it("explains a failed page and carries on from it when asked", async () => {
    let fail = true;
    const cursors: (string | null)[] = [];
    renderPage(
      () => pageOne,
      (_b, url) => {
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        if (!cursor) return { items: [otherDirect(1)], cursor: "d2" };
        return fail ? apiError(500, "internal", "Something went wrong.") : { items: [direct] };
      },
    );
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't look for your chat.");
    expect(screen.queryByRole("link", { name: "Open chat" })).toBeNull();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
    // The first page was not read again.
    expect(cursors).toEqual([null, "d2", "d2"]);
  });

  it("reads past an empty page that still has a cursor", async () => {
    renderPage(() => pageOne, (_b, url) => (url.searchParams.get("cursor") ? { items: [direct] } : { items: [], cursor: "c2" }));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
  });

  it("starts over when a refresh fails, rather than reading on", async () => {
    let fail = false;
    let created = false;
    const cursors: (string | null)[] = [];
    const server = renderPage(
      () => pageOne,
      (_b, url) => {
        cursors.push(url.searchParams.get("cursor"));
        if (fail) return apiError(500, "internal", "Something went wrong.");
        return { items: created ? [direct] : [otherDirect(1)] };
      },
    );
    expect(await screen.findByText("You have no chat with Atlas.")).toBeTruthy();
    fail = true;
    await act(async () => void (await server.client.invalidateQueries({ queryKey: archivedChatKey(bot.id, bot.archived?.at) })));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't look for your chat.");
    fail = false;
    created = true;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
    expect(cursors).toEqual([null, null, null]);
  });

  it("still finds the chat when the chat list itself fails to load", async () => {
    renderPage(() => apiError(500, "internal", "Something went wrong."), () => ({ items: [direct] }));
    expect((await screen.findByRole("link", { name: "Open chat" })).getAttribute("href")).toBe("/chats/conv_atlas");
  });
});
