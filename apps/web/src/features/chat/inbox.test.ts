import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationListItem } from "@botyard/core";
import { fixtureConversations } from "../../dev/fixtures.ts";
import { api, ApiError, type List } from "../../lib/api.ts";
import { applyEventToCache } from "../../lib/events.ts";
import { qk } from "../../lib/queryKeys.ts";
import { fetchInboxPage, markInboxRead, READ_TIMEOUT_MS, refreshInbox, type Inbox } from "./inbox.ts";

const row = (id: string, at = 1): ConversationListItem => ({
  ...fixtureConversations[0]!, id, lastMessageAt: at, unread: 2,
});
const key = qk.conversations.inbox("personal");
const client = new QueryClient();
afterEach(() => {
  client.clear();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { resolve, reject, promise };
}

function observe(pages: List<ConversationListItem>[]) {
  const observer = new InfiniteQueryObserver(client, {
    queryKey: key, initialPageParam: undefined as string | undefined,
    getNextPageParam: last => last.cursor,
    queryFn: ({ pageParam }) => fetchInboxPage(client, "personal", pageParam),
    initialData: { pages, pageParams: [undefined, ...pages.slice(0, -1).map(p => p.cursor)] },
    staleTime: Infinity,
  });
  observer.subscribe(() => {});
  return observer;
}
const cache = () => client.getQueryData<Inbox>(key)!;
const ids = () => cache().pages.flatMap(page => page.items.map(item => item.id));

it("uses a matching cursor beyond a filtered row to retain only the older suffix", async () => {
  observe([{ items: [row("a"), row("filtered")], cursor: "boundary" }, { items: [row("older")] }]);
  vi.spyOn(api.conversations, "list").mockResolvedValue({ items: [row("a")], cursor: "boundary" });
  await refreshInbox(client, "personal", new Map());
  expect(ids()).toEqual(["a", "older"]);
  expect(cache().pageParams).toEqual([undefined, "boundary"]);
});

it("pages from the server cursor when the head edge has moved to a new activity time", async () => {
  observe([{ items: [row("a", 8), row("b", 7)], cursor: "after-b" }, { items: [row("c", 6), row("d", 5)] }]);
  vi.spyOn(api.conversations, "list").mockResolvedValue({ items: [row("new", 10), row("c", 9)], cursor: "after-moved-c" });
  await refreshInbox(client, "personal", new Map());
  expect(cache().pages).toHaveLength(1);
  expect(cache().pages[0]?.cursor).toBe("after-moved-c");
});

it("retains the older suffix when the first message has the same time as creation", async () => {
  const edge = { ...row("edge"), createdAt: 10, lastMessageAt: undefined };
  observe([{ items: [edge, row("b")], cursor: "after-b" }, { items: [row("c")] }]);
  vi.spyOn(api.conversations, "list").mockResolvedValue({
    items: [row("new", 20), { ...edge, lastMessageAt: 10 }], cursor: "after-edge",
  });
  await refreshInbox(client, "personal", new Map());
  expect(ids()).toEqual(["new", "edge", "b", "c"]);
});

it("checks just the named older chats once per burst and evicts only confirmed access losses", async () => {
  const head = { items: [row("head")], cursor: "older" };
  observe([head, { items: ["deleted", "removed", "offline", "visible", "unrelated"].map(id => row(id)) }]);
  vi.spyOn(api.conversations, "list").mockResolvedValue(head);
  const detail = vi.spyOn(api.conversations, "get").mockImplementation(async id => {
    const status = { deleted: 404, removed: 403, offline: 503 }[id];
    if (status) throw new ApiError(status, "error", "Unavailable.");
    return row(id);
  });
  for (const id of ["deleted", "removed", "offline", "visible", "head", "unknown", "deleted"]) {
    applyEventToCache(client, { type: "conversation.changed", conversationId: id });
  }
  await vi.waitFor(() => expect(ids()).toEqual(["head", "offline", "visible", "unrelated"]));
  expect(detail.mock.calls.flat()).toEqual(["deleted", "removed", "offline", "visible"]);
  expect(cache().pageParams).toEqual([undefined, "older"]);
});

it("reuses the open chat's detail request when its older row loses access", async () => {
  const head = { items: [row("head")], cursor: "older" };
  observe([head, { items: [row("open")] }]);
  vi.spyOn(api.conversations, "list").mockResolvedValue(head);
  const detail = vi.spyOn(api.conversations, "get").mockRejectedValue(new ApiError(403, "forbidden", "Access denied."));
  const observer = new QueryObserver(client, {
    queryKey: qk.conversations.detail("open"), queryFn: () => api.conversations.get("open"),
    initialData: row("open"), staleTime: Infinity, retry: false,
  });
  const unsubscribe = observer.subscribe(() => {});
  try {
    applyEventToCache(client, { type: "conversation.changed", conversationId: "open" });
    await vi.waitFor(() => expect(ids()).toEqual(["head"]));
    expect(detail).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});

it("rechecks a named row just past the last visible row when the cursor changed", async () => {
  observe([{ items: [row("a"), row("removed"), row("b")], cursor: "after-b" }, { items: [row("c")] }]);
  vi.spyOn(api.conversations, "list").mockResolvedValue({ items: [row("new"), row("a")], cursor: "after-removed" });
  const detail = vi.spyOn(api.conversations, "get").mockRejectedValue(new ApiError(403, "forbidden", "Access denied."));
  applyEventToCache(client, { type: "conversation.changed", conversationId: "removed" });
  await vi.waitFor(() => expect(ids()).toEqual(["new", "a", "b", "c"]));
  expect(detail.mock.calls.flat()).toEqual(["removed"]);
});

it("preserves a read received while Show more is fetching the next page", async () => {
  const observer = observe([{ items: [row("head")], cursor: "older" }]);
  const next = deferred<List<ConversationListItem>>();
  vi.spyOn(api.conversations, "list").mockReturnValue(next.promise);
  const loading = observer.fetchNextPage();
  applyEventToCache(client, { type: "inbox.read", conversationId: "older", userId: "viewer" });
  next.resolve({ items: [row("older")] });
  await loading;
  expect(cache().pages[1]?.items[0]?.unread).toBe(0);
});

it("releases a pending read on acknowledgment and masks page loads already started", async () => {
  const observer = observe([{ items: [], cursor: "older" }]);
  const post = deferred<{ ok: true }>();
  const read = vi.spyOn(api.conversations, "read").mockReturnValue(post.promise);
  const first = markInboxRead(client, "older");
  await markInboxRead(client, "older");
  expect(read).toHaveBeenCalledTimes(1);
  const next = deferred<List<ConversationListItem>>();
  vi.spyOn(api.conversations, "list").mockReturnValue(next.promise);
  const loading = observer.fetchNextPage();
  applyEventToCache(client, { type: "inbox.read", conversationId: "older", userId: "viewer" });
  next.resolve({ items: [row("older")] });
  await loading;
  expect(cache().pages[1]?.items[0]?.unread).toBe(0);
  const second = markInboxRead(client, "older");
  expect(read).toHaveBeenCalledTimes(2);
  post.resolve({ ok: true });
  await Promise.all([first, second]);
});

it("gives up on a read that never answers, so the server's unread count shows again", async () => {
  const head = { items: [row("head")] };
  observe([head]);
  const timeout = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  vi.spyOn(api.conversations, "read").mockImplementation((_id, signal) => new Promise((_, fail) => {
    signal?.addEventListener("abort", () => fail(new Error("The read timed out.")));
  }));
  const read = markInboxRead(client, "head");
  expect(cache().pages[0]?.items[0]?.unread).toBe(0);
  expect(timer).toHaveBeenCalledWith(READ_TIMEOUT_MS);
  timeout.abort();
  await expect(read).rejects.toThrow("The read timed out.");
  vi.spyOn(api.conversations, "list").mockResolvedValue({ items: [row("head")] });
  await refreshInbox(client, "personal", new Map());
  expect(cache().pages[0]?.items[0]?.unread).toBe(2);
});

it("retains the server count when a read fails before a pending head refresh finishes", async () => {
  const head = { items: [row("head")] };
  observe([head]);
  const post = deferred<{ ok: true }>();
  vi.spyOn(api.conversations, "read").mockReturnValue(post.promise);
  const read = markInboxRead(client, "head");
  const next = deferred<List<ConversationListItem>>();
  vi.spyOn(api.conversations, "list").mockReturnValue(next.promise);
  const refresh = refreshInbox(client, "personal", new Map());
  post.reject(new Error("Offline."));
  await expect(read).rejects.toThrow("Offline.");
  next.resolve(head);
  await refresh;
  expect(cache().pages[0]?.items[0]?.unread).toBe(2);
});
