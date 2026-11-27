import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { InfiniteData } from "@tanstack/react-query";
import type { ConversationListItem } from "@botyard/core";
import type { List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Shell } from "../../app/Shell.tsx";
import { fixtureBots, fixtureConversations, fixtureFetch } from "../../dev/fixtures.ts";
import { applyEventToCache, dispatchWorkspaceEvent, resetWorkingBots } from "../../lib/events.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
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
  expect(screen.getByRole("img", { name: "Computer: Stopped" }).title).toBe("Computer: Stopped");
  expect(screen.queryByText("Stopped")).toBeNull();
  act(() => dispatchWorkspaceEvent({ type: "bot.working", botId: atlas.id, conversationId: chat.id, active: true }));
  expect(screen.getByText("Working")).toBeTruthy();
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
  app.unmount();
  expect(document.title).toBe("Botyard");
});

it("marks a visible open chat read once, optimistically, and repeats after a new message", async () => {
  let visible: DocumentVisibilityState = "hidden";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
  let unread = 2;
  let finish: (() => void) | undefined;
  const server = mockApi({
    "GET /api/bots": () => ({ items: [atlas] }),
    "GET /api/computers": empty,
    "GET /api/conversations": (_, url) => ({ items: url.search ? [] : [{ ...chat, unread }] }),
    "POST /api/conversations/c_atlas/read": () => new Promise((resolve) => { finish = () => { unread = 0; resolve({ ok: true }); }; }),
  });
  const app = renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/c_atlas" });
  await screen.findByLabelText("2 unread");
  await new Promise((resolve) => setTimeout(resolve, 210));
  expect(server.writes()).toHaveLength(0);
  visible = "visible";
  fireEvent(document, new Event("visibilitychange"));
  await waitFor(() => expect(server.writes()).toHaveLength(1));
  expect(screen.queryByLabelText("2 unread")).toBeNull();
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
    "POST /api/conversations/c_older/read": () => ({ ok: true }),
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats/c_older" });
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
    "GET /api/providers": () => ({ items: providers }), "GET /api/models/policies": empty,
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  expect((await screen.findByText("Add a model provider")).closest("a")?.pathname).toBe("/models/providers");
  expect(screen.getByText("Choose a default policy").closest("a")?.pathname).toBe("/models/policies");
  fireEvent.click(screen.getByRole("button", { name: "Create your first bot" }));
  expect(await screen.findByText(/canned demo replies/)).toBeTruthy();
});

it("reflects a connected provider and default policy in setup", async () => {
  mockApi({
    "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty,
    "GET /api/providers": () => ({ items: [{ kind: "openrouter" }] }),
    "GET /api/models/policies": () => ({ items: [{ isDefault: true }] }),
  });
  renderWithProviders(<ChatsLayout />, undefined, { path: "/chats" });
  await screen.findByText("Model provider connected");
  await screen.findByText("Default policy selected");
  fireEvent.click(screen.getByRole("button", { name: "Create your first bot" }));
  await screen.findByRole("dialog");
  expect(screen.queryByText(/canned demo replies/)).toBeNull();
});

it("keeps member onboarding free of admin requests", async () => {
  const server = mockApi({ "GET /api/bots": empty, "GET /api/conversations": empty, "GET /api/computers": empty });
  renderWithProviders(<ChatsLayout />, undefined, { viewer: testMember, path: "/chats" });
  await screen.findByText("No chats yet");
  fireEvent.click(screen.getByRole("button", { name: "Start a chat" }));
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
