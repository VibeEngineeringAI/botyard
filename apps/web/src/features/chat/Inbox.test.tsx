import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { InfiniteData } from "@tanstack/react-query";
import type { ConversationListItem } from "@botyard/core";
import type { List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Shell } from "../../app/Shell.tsx";
import { fixtureBots, fixtureComputers, fixtureConversations, fixtureFetch } from "../../dev/fixtures.ts";
import { applyEventToCache, dispatchWorkspaceEvent, resetWorkingBots } from "../../lib/events.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { renderApp } from "../../test/app.tsx";
import { ThreadPage } from "./ThreadPage.tsx";
import { useMarkRead } from "./useMarkRead.ts";
import { refreshInbox } from "./inbox.ts";
import { ChatsLayout } from "./ChatsLayout.tsx";

afterEach(() => {
  resetFetch();
  resetWorkingBots();
  vi.restoreAllMocks();
});

const atlas = { ...fixtureBots[0]!, createdBy: testAdmin.id };
const chat = { ...fixtureConversations[0]!, ownerId: testAdmin.id, unread: 2 };
const group = { ...fixtureConversations[5]!, unread: 3 };
const empty = () => ({ items: [] });

it("pages each inbox, including an empty filtered page, and searches the loaded rows", async () => {
  mockApi({
    "GET /api/bots": () => ({ items: [atlas] }),
    "GET /api/computers": empty,
    "GET /api/conversations": (_, url) => {
      const shared = url.searchParams.get("shared") === "1";
      const between = url.searchParams.get("kind") === "bot-dm";
      if (!url.searchParams.has("cursor")) return { items: [], cursor: "next" };
      return { items: shared ? [{ ...group, ownerId: undefined, title: "Old group" }] :
        between ? [{ ...group, kind: "bot-dm", title: "Bot discussion" }] : [chat] };
    },
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  expect(await screen.findByRole("button", { name: /^Atlas/ })).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "missing" } });
  expect(await screen.findByText(/Search covers loaded chats only/)).toBeTruthy();
  for (const name of ["Show more chats", "Show more chats between bots", "Show more shared chats"]) {
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
  }
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  expect(screen.getByRole("link", { name: /Old group/ })).toBeTruthy();
  expect(screen.getByRole("link", { name: /Bot discussion/ })).toBeTruthy();
  expect(screen.getByText("Needs approval")).toBeTruthy();
  expect(screen.getByLabelText("2 unread")).toBeTruthy();
  // A computer that is merely stopped is not news, and what waits for the person outranks "Working".
  expect(screen.queryByRole("img", { name: /^Computer:/ })).toBeNull();
  act(() => dispatchWorkspaceEvent({ type: "bot.working", botId: atlas.id, conversationId: chat.id, active: true }));
  expect(screen.queryByText("Working")).toBeNull();
  expect(screen.getByText("Needs approval")).toBeTruthy();
});

it("shows one status per row: working, else a failed or busy computer", async () => {
  const quiet = { ...chat, awaitingApproval: undefined, unread: 0 };
  mockApi({
    "GET /api/bots": () => ({ items: [atlas] }),
    "GET /api/computers": () => ({ items: [{ ...fixtureComputers().find((c) => c.botId === atlas.id)!, state: "failed" }] }),
    "GET /api/conversations": (_, url) => ({ items: url.searchParams.has("shared") || url.searchParams.get("kind") === "bot-dm" ? [] : [quiet] }),
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  // Failed is said in words, not only by the colour of an icon.
  expect((await screen.findByRole("img", { name: "Computer: Failed" })).textContent).toBe("Failed");
  act(() => dispatchWorkspaceEvent({ type: "bot.working", botId: atlas.id, conversationId: quiet.id, active: true }));
  expect(screen.getByText("Working")).toBeTruthy();
  expect(screen.queryByRole("img", { name: /^Computer:/ })).toBeNull();
  act(() => dispatchWorkspaceEvent({ type: "bot.working", botId: atlas.id, conversationId: quiet.id, active: false }));
  expect(screen.getByRole("img", { name: "Computer: Failed" })).toBeTruthy();
});

it("counts each first-page chat once in both navigations and the title", async () => {
  mockApi({
    "GET /api/events": () => new Response(new ReadableStream()),
    "GET /api/conversations": () => ({ items: [chat, group, { ...chat, unread: 0, id: "quiet", awaitingApproval: undefined }], cursor: "more" }),
  });
  const app = renderWithProviders(<Shell />);
  await waitFor(() => expect(document.title).toBe("(2) Botyard"));
  await act(async () => {
    app.client.setQueryData<InfiniteData<List<ConversationListItem>>>(qk.conversations.inbox("personal"), (data) => data && ({
      pages: [...data.pages, { items: [{ ...chat, id: "older" }] }], pageParams: [...data.pageParams, "more"],
    }));
  });
  expect(document.title).toBe("(2) Botyard");
  expect(screen.getAllByRole("link", { name: /2.*needing attention/i })).toHaveLength(2);
  act(() => dispatchWorkspaceEvent({ type: "inbox.read", conversationId: group.id, userId: testAdmin.id }));
  await waitFor(() => expect(document.title).toBe("(1) Botyard"));
  app.unmount();
  expect(document.title).toBe("Botyard");
});

it("marks a visible open chat read once, optimistically, and repeats after a new message", async () => {
  let visible: DocumentVisibilityState = "hidden";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
  let release!: (value: Response) => void;
  let historyReady = false;
  let unread = 2;
  let finish: (() => void) | undefined;
  const server = mockApi({
    "GET /api/bots": () => ({ items: [atlas] }),
    "GET /api/computers": empty,
    "GET /api/conversations": (_, url) => ({ items: url.search ? [] : [{ ...chat, unread }] }),
    "GET /api/auth/me": () => testAdmin,
    "GET /api/conversations/c_atlas": () => chat,
    "GET /api/conversations/c_atlas/messages": () => historyReady ? empty() : new Promise<Response>((resolve) => { release = resolve; }),
    "POST /api/conversations/c_atlas/read": () => new Promise((resolve) => { finish = () => { unread = 0; resolve({ ok: true }); }; }),
  });
  const app = renderApp("/chats/c_atlas", { "/chats/$conversationId": ThreadPage }, ChatsLayout);
  await screen.findByLabelText("2 unread");
  await new Promise((resolve) => setTimeout(resolve, 210));
  expect(server.writes()).toHaveLength(0);
  visible = "visible";
  fireEvent(document, new Event("visibilitychange"));
  await screen.findByLabelText("Loading messages");
  await new Promise((resolve) => setTimeout(resolve, 240));
  expect(server.writes()).toHaveLength(0);
  release(new Response("Unavailable", { status: 503 }));
  await screen.findByText("Couldn't load earlier messages");
  await new Promise((resolve) => setTimeout(resolve, 240));
  expect(server.writes()).toHaveLength(0);
  historyReady = true;
  visible = "hidden";
  fireEvent(document, new Event("visibilitychange"));
  fireEvent.click(screen.getByRole("button", { name: /retry|try again/i }));
  await waitFor(() => expect(screen.queryByText("Couldn't load earlier messages")).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 240));
  expect(server.writes()).toHaveLength(0);
  visible = "visible";
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(server.writes()).toHaveLength(1));
  expect(screen.queryByLabelText("2 unread")).toBeNull();
  // A list snapshot requested during the POST still has the server's old count.
  await act(async () => refreshInbox(app.client, "personal", new Map()));
  expect(screen.queryByLabelText("2 unread")).toBeNull();
  await new Promise(resolve => setTimeout(resolve, 210));
  expect(server.writes()).toHaveLength(1);
  finish!();
  fireEvent(document, new Event("visibilitychange"));
  await new Promise((resolve) => setTimeout(resolve, 210));
  expect(server.writes()).toHaveLength(1);
  unread = 1;
  act(() => {
    const event = { type: "message.created", conversationId: chat.id, messageId: "new" } as const;
    dispatchWorkspaceEvent(event);
    applyEventToCache(app.client, event);
  });
  await waitFor(() => expect(server.writes()).toHaveLength(2));
  finish!();
});

it("marks a deep link beyond the loaded page once on open and again after a message", async () => {
  const server = mockApi({
    "GET /api/bots": empty, "GET /api/computers": empty,
    "GET /api/conversations": (_, url) => ({ items: [], cursor: url.search ? undefined : "older" }),
    "GET /api/auth/me": () => testAdmin,
    "GET /api/conversations/c_older": () => ({ ...chat, id: "c_older" }),
    "GET /api/conversations/c_older/messages": empty,
    "POST /api/conversations/c_older/read": () => ({ ok: true }),
  });
  renderApp("/chats/c_older", { "/chats/$conversationId": ThreadPage }, ChatsLayout);
  await waitFor(() => expect(server.writes()).toHaveLength(1));
  fireEvent(document, new Event("visibilitychange"));
  await new Promise((resolve) => setTimeout(resolve, 210));
  expect(server.writes()).toHaveLength(1);
  act(() => dispatchWorkspaceEvent({ type: "message.created", conversationId: "c_older", messageId: "m" }));
  await waitFor(() => expect(server.writes()).toHaveLength(2));
});

it.each([{ providers: [] }, { providers: [{ kind: "mock" }] }])("offers setup and explains demo replies for providers %j", async ({ providers }) => {
  mockApi({
    "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty,
    "GET /api/providers": () => ({ items: providers }), "GET /api/models/policies": empty, "GET /api/models/profiles": empty,
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  expect((await screen.findByText("Add a model provider")).closest("a")?.pathname).toBe("/models/providers");
  expect(screen.getByText("then choose a chat model")).toBeTruthy();
  const create = screen.getByRole("button", { name: "Create your first bot" }) as HTMLButtonElement;
  await waitFor(() => expect(create.disabled).toBe(false));
  fireEvent.click(create);
  // The new-chat dialog's code loads on first use; a cold test run transforms it first.
  expect(await screen.findByText(/canned demo replies/, undefined, { timeout: 5000 })).toBeTruthy();
});

// The server seeds "Standard" with no tasks while only the demo provider exists; adding a provider does not fill it.
it("keeps setup open while the default policy has no chat model for a connected provider", async () => {
  mockApi({
    "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty,
    "GET /api/providers": () => ({ items: [{ id: "prv_or", name: "OpenRouter", kind: "openrouter" }] }),
    "GET /api/providers/prv_or/models": () => ({ items: [{ id: "openrouter/auto" }] }),
    "GET /api/models/policies": () => ({ items: [{ id: "mpl_std", name: "Standard", isDefault: true, tasks: {} }] }),
    "GET /api/models/profiles": empty,
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  await screen.findByText("Model provider connected");
  await screen.findByRole("combobox", { name: "Chat model" });
  expect(screen.queryByText("Default policy selected")).toBeNull();
  expect((screen.getByRole("button", { name: "Create your first bot" }) as HTMLButtonElement).disabled).toBe(true);
});

it("reflects a connected provider and a chat model in setup", async () => {
  mockApi({
    "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty,
    "GET /api/providers": () => ({ items: [{ id: "prv_or", kind: "openrouter" }] }),
    "GET /api/models/policies": () => ({ items: [{ id: "mpl_std", name: "Standard", isDefault: true, tasks: { chat: { simple: [], standard: ["mpf_or"], complex: [] } } }] }),
    "GET /api/models/profiles": () => ({ items: [{ id: "mpf_or", provider: "prv_or", enabled: true }] }),
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  await screen.findByText("Model provider connected");
  await screen.findByText("Chat model chosen");
  fireEvent.click(screen.getByRole("button", { name: "Create your first bot" }));
  await screen.findByRole("dialog");
  expect(screen.queryByText(/canned demo replies/)).toBeNull();
});

it("keeps member onboarding free of admin requests", async () => {
  const server = mockApi({ "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty });
  renderWithProviders(<ChatsLayout />, undefined, { viewer: testMember, path: "/chats" });
  await screen.findByText("No chats yet");
  fireEvent.click(screen.getByRole("button", { name: "Make your first bot" }));
  await screen.findByText(/If your workspace uses the demo model/);
  expect(server.calls.some((c) => /providers|policies/.test(c.path))).toBe(false);
});

it("serves cursor pages, unread and empty fixture workspaces", async () => {
  const page = await (await fixtureFetch("/api/conversations?limit=1")).json();
  expect(page.items).toHaveLength(1);
  expect(page.items[0].unread).toBeGreaterThan(0);
  expect(page.cursor).toBeTruthy();
  const next = await (await fixtureFetch("/api/conversations?cursor=" + page.cursor)).json();
  expect(next.items.some((row: typeof chat) => row.awaitingApproval)).toBe(true);
  sessionStorage.setItem("botyard.fixtures.options", JSON.stringify({ empty: true }));
  expect(await (await fixtureFetch("/api/conversations")).json()).toEqual({ items: [] });
  const create = (path: string, input: object) => fixtureFetch(path, { method: "POST", body: JSON.stringify(input) });
  const bot = await (await create("/api/bots", { name: "First" })).json();
  const direct = await (await create("/api/conversations", { kind: "direct", botIds: [bot.id] })).json();
  expect(await (await fixtureFetch("/api/conversations")).json()).toEqual({ items: [{ ...direct, unread: 0 }] });
  expect((await (await fixtureFetch("/api/conversations/" + direct.id)).json()).title).toBe("First");
});

it("refreshes one page per inbox in a burst and preserves the cursor past a promoted row", async () => {
  const row = (id: string) => ({ ...chat, id });
  let promoted = false;
  const cursors: (string | null)[] = [];
  mockApi({
    "GET /api/bots": empty, "GET /api/computers": empty,
    "GET /api/conversations": (_, url) => {
      const cursor = url.searchParams.get("cursor");
      cursors.push(cursor);
      if (cursor === "after-d") return { items: [row("e")] };
      if (cursor) return { items: [row("c"), row("d")], cursor: "after-d" };
      return promoted ? { items: [row("c"), row("a")], cursor: "after-a" }
        : { items: [row("a"), row("b")], cursor: "after-b" };
    },
  });
  const { client } = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  for (const name of ["Show more chats", "Show more chats between bots", "Show more shared chats"]) {
    fireEvent.click(await screen.findByRole("button", { name }));
  }
  const sections = ["personal", "bot-dm", "shared"] as const;
  const data = (section: typeof sections[number]) =>
    client.getQueryData<InfiniteData<List<ConversationListItem>>>(qk.conversations.inbox(section))!;
  await waitFor(() => expect(sections.map(s => data(s).pages.length)).toEqual([2, 2, 2]));
  promoted = true;
  cursors.length = 0;
  applyEventToCache(client, { type: "conversation.changed", conversationId: "c" });
  applyEventToCache(client, { type: "message.created", conversationId: "c", messageId: "new" });
  await waitFor(() => expect(data("shared").pages[0]!.items[0]!.id).toBe("c"));
  expect(cursors).toEqual([null, null, null]);
  for (const section of sections) {
    expect(data(section).pages.flatMap(p => p.items.map(r => r.id))).toEqual(["c", "a", "b", "d"]);
    expect(data(section).pages.at(-1)?.cursor).toBe("after-d");
  }
  applyEventToCache(client, { type: "inbox.read", conversationId: "d", userId: testAdmin.id });
  for (const section of sections) expect(data(section).pages.at(-1)?.items.at(-1)?.unread).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 120));
  expect(cursors).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Show more chats" }));
  await waitFor(() => expect(data("personal").pages.at(-1)?.items[0]?.id).toBe("e"));
  expect(cursors.at(-1)).toBe("after-d");
});

it("keeps another device's read when an older inbox response arrives afterward", async () => {
  let refresh = false;
  const head = { items: [chat], cursor: "more" };
  let finish!: () => void;
  const server = mockApi({
    "GET /api/events": () => new Response(new ReadableStream()),
    "GET /api/conversations": () => refresh ? new Promise(resolve => { finish = () => resolve(head); }) : head,
  });
  const { client } = renderWithProviders(<Shell />);
  const key = qk.conversations.inbox("personal");
  const unread = () => client.getQueryData<InfiniteData<List<ConversationListItem>>>(key)?.pages[0]?.items[0]?.unread;
  await waitFor(() => expect(unread()).toBe(2));
  refresh = true;
  act(() => dispatchWorkspaceEvent({ type: "conversation.changed", conversationId: chat.id }));
  await waitFor(() => expect(finish).toBeDefined());
  await act(async () => {
    dispatchWorkspaceEvent({ type: "inbox.read", conversationId: chat.id, userId: testAdmin.id });
    finish();
  });
  expect(unread()).toBe(0);
  expect(server.calls.filter(call => call.path === "/api/conversations")).toHaveLength(2);
});

it("keeps the selected thread out of unrelated list renders", async () => {
  const selected = { ...chat, unread: 0 };
  mockApi({
    "GET /api/bots": () => ({ items: [atlas] }), "GET /api/computers": empty,
    "GET /api/auth/me": () => testAdmin,
    "GET /api/conversations": (_, url) => ({ items: url.search ? [] : [selected, group] }),
  });
  const renderThread = vi.fn();
  function ThreadProbe() {
    useMarkRead(chat.id, true);
    renderThread();
    return null;
  }
  const { client } = renderApp("/chats/c_atlas", { "/chats/$conversationId": ThreadProbe }, ChatsLayout);
  await screen.findByText(group.title);
  const renders = renderThread.mock.calls.length;
  expect(renders).toBeGreaterThan(0);
  for (let i = 1; i <= 5; i++) {
    const title = `Updated group ${i}`;
    act(() => client.setQueryData(qk.conversations.inbox("personal"), {
      pages: [{ items: [selected, { ...group, title }] }], pageParams: [undefined],
    }));
    await screen.findByText(title);
  }
  expect(renderThread).toHaveBeenCalledTimes(renders);
});
