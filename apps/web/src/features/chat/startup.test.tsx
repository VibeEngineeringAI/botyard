/**
 * What opening a chat costs: which requests the chat screen makes, and how
 * many round trips stand between the click and the messages.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Conversation, PublicUser } from "@botyard/core";
import { fixtureBots, fixtureComputers, fixtureConversations, fixtureMessages } from "../../dev/fixtures.ts";
import { resetWorkingBots } from "../../lib/events.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch, type Handler } from "../../test/mockApi.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { ChatsIndex, ChatsLayout } from "./ChatsLayout.tsx";
import { ThreadPage } from "./ThreadPage.tsx";

// Every response here is slowed down on purpose; leave room for a busy machine.
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => {
  resetFetch();
  resetWorkingBots();
});

/** How long every response takes. */
const LATENCY = 40;

interface Timed {
  key: string;
  start: number;
  end?: number;
}

const conv = (id: string) => fixtureConversations.find((c) => c.id === id)!;
const listItem = (c: Conversation, unread: number) => ({ ...c, ownerId: testAdmin.id, unread });

function serve(viewer: PublicUser, over: Record<string, Handler> = {}) {
  const started: Timed[] = [];
  let t0 = performance.now();
  const slow = (h: Handler): Handler => async (body, url, init) => {
    const entry: Timed = { key: `${init?.method ?? "GET"} ${url.pathname}${url.search}`, start: performance.now() - t0 };
    started.push(entry);
    await new Promise((r) => setTimeout(r, LATENCY));
    entry.end = performance.now() - t0;
    return h(body, url, init);
  };
  const routes: Record<string, Handler> = {
    "GET /api/bots": () => ({ items: fixtureBots }),
    "GET /api/computers": () => ({ items: fixtureComputers() }),
    "GET /api/routines": () => ({ items: [] }),
    "GET /api/users": () => (viewer.role === "member" ? apiError(403, "forbidden", "Only an admin can do this.") : { items: [testAdmin, testMember] }),
    "GET /api/conversations": (_b, url) =>
      url.searchParams.get("kind") === "bot-dm" || url.searchParams.get("shared")
        ? { items: [] }
        : { items: [listItem(conv("c_atlas"), 2), listItem(conv("c_juno"), 0), listItem({ ...conv("g_launch"), memberIds: [testMember.id] }, 0)] },
    "GET /api/conversations/c_atlas": () => ({ ...conv("c_atlas"), ownerId: testAdmin.id }),
    "GET /api/conversations/c_juno": () => ({ ...conv("c_juno"), ownerId: testAdmin.id }),
    "GET /api/conversations/g_launch": () => ({ ...conv("g_launch"), ownerId: testAdmin.id, memberIds: [testMember.id] }),
    "GET /api/conversations/:id/messages": (_b, url) => ({ items: fixtureMessages[url.pathname.split("/")[3]!] ?? [] }),
    "GET /api/conversations/:id/checkpoints": () => ({ items: [] }),
    "GET /api/conversations/:id/turn": () => ({ active: false }),
    "GET /api/conversations/:id/people": () => ({ items: [{ id: testAdmin.id, name: testAdmin.name }, { id: testMember.id, name: testMember.name }] }),
    "GET /api/bots/:id/capabilities": () => ({ skills: [], mcpServers: [] }),
    "POST /api/conversations/:id/read": () => ({ ok: true }),
    ...over,
  };
  const api = mockApi(Object.fromEntries(Object.entries(routes).map(([k, h]) => [k, slow(h)])));
  return {
    api,
    started,
    reset() {
      started.length = 0;
      t0 = performance.now();
    },
    /** Whether the first request starting with `a` went out before the answer to `b` came back: it did not wait for it. */
    before: (a: string, b: string) => {
      const first = started.find((r) => r.key.startsWith(a));
      const other = started.find((r) => r.key === b);
      if (!first || !other) throw new Error(`No request ${first ? b : a}`);
      return first.start < (other.end ?? Infinity);
    },
    keys: () => started.map((s) => s.key).sort(),
  };
}

function renderChats(path: string, viewer: PublicUser = testAdmin) {
  const rootRoute = createRootRoute();
  const chats = createRoute({ getParentRoute: () => rootRoute, path: "/chats", component: ChatsLayout });
  const index = createRoute({ getParentRoute: () => chats, path: "/", component: ChatsIndex });
  const thread = createRoute({ getParentRoute: () => chats, path: "$conversationId", component: ThreadPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([chats.addChildren([index, thread])]), history: createMemoryHistory({ initialEntries: [path] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 15_000 } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={viewer}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { router, client };
}

/** Lets in-flight requests (mark-read waits 180ms) finish. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 6 * LATENCY + 250)));

const log = (label: string, s: ReturnType<typeof serve>) =>
  console.info(label, s.started.length, s.started.map((r) => `${Math.round(r.start)}ms ${r.key}`));

const DIRECT_REQUESTS = [
  "GET /api/bots",
  "GET /api/computers",
  "GET /api/conversations",
  "GET /api/conversations/c_atlas",
  "GET /api/conversations/c_atlas/checkpoints?limit=1",
  "GET /api/conversations/c_atlas/messages?latest=1&limit=50",
  "GET /api/conversations/c_atlas/turn",
  "GET /api/conversations?kind=bot-dm",
  "GET /api/conversations?shared=1",
  // For "Needs you" beside the chat: which routines failed.
  "GET /api/routines",
  "POST /api/conversations/c_atlas/read",
];

describe("opening a chat", () => {
  it("cold, as an admin: messages are asked for at once, and a direct chat needs no user list", async () => {
    const s = serve(testAdmin);
    renderChats("/chats/c_atlas");
    await screen.findAllByRole("article", { name: "Atlas said" });
    await settle();
    log("cold direct (admin)", s);
    expect(s.keys()).toEqual(DIRECT_REQUESTS);
    // Neither waits for the bots or the conversation.
    for (const waited of ["GET /api/bots", "GET /api/conversations/c_atlas"]) {
      expect(s.before("GET /api/conversations/c_atlas/messages", waited)).toBe(true);
      expect(s.before("GET /api/conversations/c_atlas/checkpoints", waited)).toBe(true);
    }
  });

  it("warm, from another chat: only the new chat's own requests, with the list row standing in for the conversation", async () => {
    const s = serve(testAdmin);
    const { router } = renderChats("/chats/c_juno");
    await screen.findByRole("heading", { name: "Juno" });
    await settle();
    s.reset();
    await act(() => router.navigate({ to: "/chats/$conversationId", params: { conversationId: "c_atlas" } }));
    // The header shows before the conversation's own answer arrives.
    expect(await screen.findByRole("heading", { name: "Atlas" })).toBeTruthy();
    await screen.findAllByRole("article", { name: "Atlas said" });
    await settle();
    log("warm direct (admin)", s);
    // The list row says this chat has no checkpoint, so none is asked for.
    expect(s.keys()).toEqual([
      "GET /api/conversations/c_atlas",
      "GET /api/conversations/c_atlas/messages?latest=1&limit=50",
      "GET /api/conversations/c_atlas/turn",
      "POST /api/conversations/c_atlas/read",
    ]);
    expect(s.before("GET /api/conversations/c_atlas/messages", "GET /api/conversations/c_atlas")).toBe(true);
    expect(s.before("GET /api/conversations/c_atlas/turn", "GET /api/conversations/c_atlas")).toBe(true);
  });

  it("asks a member for nothing an admin alone may read", async () => {
    const s = serve(testMember);
    renderChats("/chats/g_launch", testMember);
    await screen.findByRole("heading", { name: "Launch room" });
    await settle();
    log("cold group (member)", s);
    expect(s.keys().filter((k) => k.startsWith("GET /api/users"))).toEqual([]);
  });

  it("in a group, names people from the people route and asks for the user list only for someone it does not name", async () => {
    const people = [testAdmin, testMember, { id: "u_sam", name: "Sam Reyes" }].map(({ id, name }) => ({ id, name }));
    const s = serve(testAdmin, { "GET /api/conversations/:id/people": () => ({ items: people }) });
    renderChats("/chats/g_launch");
    await screen.findByRole("heading", { name: "Launch room" });
    await screen.findAllByText("Sam Reyes");
    await settle();
    log("cold group (admin)", s);
    expect(s.keys()).not.toContain("GET /api/users");
    expect(screen.getByRole("banner").textContent).toContain(`You and ${testMember.name}`);
    expect(s.before("GET /api/conversations/g_launch/messages", "GET /api/conversations/g_launch")).toBe(true);
  });

  it("asks for the user list to name someone who has left the group", async () => {
    // Sam wrote in the group but is no longer listed by the people route.
    const s = serve(testAdmin, {
      "GET /api/users": () => ({ items: [testAdmin, testMember, { ...testMember, id: "u_sam", name: "Sam Reyes", email: "sam@example.com" }] }),
    });
    renderChats("/chats/g_launch");
    expect((await screen.findAllByText("Sam Reyes")).length).toBeGreaterThan(0);
    expect(s.keys()).toContain("GET /api/users");
  });

  it("falls back to the user list when the people route is missing", async () => {
    const s = serve(testAdmin, { "GET /api/conversations/:id/people": () => apiError(404, "not_found", "Not found") });
    renderChats("/chats/g_launch");
    await waitFor(() => expect(screen.getByRole("banner").textContent).toContain(`You and ${testMember.name}`));
    expect(s.keys()).toContain("GET /api/users");
  });

  it("still shows Chat not found when the listed conversation is gone", async () => {
    const s = serve(testAdmin);
    const { router } = renderChats("/chats/c_juno");
    await screen.findByRole("heading", { name: "Juno" });
    await settle();
    s.api.fetch.mockClear();
    // The messages arrive well before the conversation's 404, while its inbox row stands in.
    const gone = serve(testAdmin, {
      "GET /api/conversations/c_atlas": async () => {
        await new Promise((r) => setTimeout(r, 400));
        return apiError(404, "not_found", "Conversation not found");
      },
    });
    await act(() => router.navigate({ to: "/chats/$conversationId", params: { conversationId: "c_atlas" } }));
    expect(await screen.findByText("Chat not found")).toBeTruthy();
    await settle();
    // The chat was never shown as read.
    expect(gone.keys()).not.toContain("POST /api/conversations/c_atlas/read");
  });

  it("marks a chat read once the server confirms it, even after an older page failed meanwhile", async () => {
    serve(testAdmin);
    const { router } = renderChats("/chats/c_juno");
    await screen.findByRole("heading", { name: "Juno" });
    await settle();
    let confirm!: () => void;
    const confirmed = new Promise<void>((r) => (confirm = r));
    const later = serve(testAdmin, {
      "GET /api/conversations/c_atlas": async () => {
        await confirmed;
        return { ...conv("c_atlas"), ownerId: testAdmin.id };
      },
      "GET /api/conversations/:id/messages": (_b, url) =>
        url.searchParams.get("cursor") ? apiError(503, "unavailable", "Try again.") : { items: fixtureMessages.c_atlas ?? [], cursor: "older" },
    });
    await act(() => router.navigate({ to: "/chats/$conversationId", params: { conversationId: "c_atlas" } }));
    await userEvent.click(await screen.findByRole("button", { name: "Load earlier messages" }));
    await waitFor(() => expect(later.keys().some((k) => k.includes("cursor=older"))).toBe(true));
    await settle();
    // Not yet: only the inbox row stands for the conversation.
    expect(later.keys()).not.toContain("POST /api/conversations/c_atlas/read");
    await act(async () => confirm());
    await settle();
    expect(later.keys()).toContain("POST /api/conversations/c_atlas/read");
  });

  it("loads the user list for a new group only when an admin opens the dialog", async () => {
    const s = serve(testAdmin);
    renderChats("/chats");
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    await within(nav).findByText("Launch room");
    await settle();
    expect(s.keys()).not.toContain("GET /api/users");
    await userEvent.click(screen.getByRole("button", { name: "New group" }));
    const dialog = await screen.findByRole("dialog", { name: "New group" });
    expect(await within(dialog).findByRole("checkbox", { name: new RegExp(testMember.name) })).toBeTruthy();
    expect(s.keys().filter((k) => k === "GET /api/users")).toHaveLength(1);
  });
});
