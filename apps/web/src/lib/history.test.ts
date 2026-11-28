import { InfiniteQueryObserver, QueryClient, type InfiniteData } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { fixtureMessages } from "../dev/fixtures.ts";
import { api, type List } from "./api.ts";
import { refreshHistory } from "./history.ts";
import { applyEventToCache } from "./events.ts";
import { qk } from "./queryKeys.ts";
import type { Message } from "@botyard/core";

it("keeps displaced messages accessible and refreshes the page of an older approval", async () => {
  const msg = (id: number): Message => ({ ...fixtureMessages.c_atlas![0]!, id: String(id) });
  const items = Array.from({ length: 200 }, (_, index) => msg(index));
  const pages: List<Message>[] = Array.from({ length: 4 }, (_, index) => {
    const start = 150 - 50 * index;
    return { items: items.slice(start, start + 50), cursor: start ? String(start) : undefined };
  });
  const queryKey = qk.conversations.messages("c1");
  const client = new QueryClient();
  const history = new InfiniteQueryObserver(client, {
    queryKey, initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor, initialData: { pages, pageParams: [undefined, "150", "100", "50"] },
    queryFn: ({ pageParam }) => api.conversations.messages("c1", { latest: true, cursor: pageParam }), staleTime: Infinity,
  });
  const unsubscribe = history.subscribe(() => {});
  const request = vi.spyOn(api.conversations, "messages").mockImplementation(async (_, params) => {
    const end = Number(params?.cursor ?? items.length);
    const start = Math.max(0, end - (params?.limit ?? 50));
    return { items: items.slice(start, end), cursor: start ? String(start) : undefined };
  });
  const cached = () => client.getQueryData<InfiniteData<List<Message>>>(queryKey)!.pages;
  try {
    items.push(msg(200));
    await refreshHistory(client, "c1");
    expect(request).toHaveBeenCalledTimes(1);
    expect([...cached()].reverse().flatMap((p) => p.items)).toEqual(items);
    for (const id of [150, 78]) {
      request.mockClear();
      items[id] = { ...items[id]!, parts: [{ type: "text", text: "Approved" }] };
      applyEventToCache(client, { type: "message.updated", conversationId: "c1", messageId: String(id) });
      await vi.waitFor(() => expect([...cached()].reverse().flatMap((p) => p.items)).toEqual(items));
      expect(request.mock.calls.map(([, params]) => params?.cursor)).toEqual([id === 150 ? "151" : "100"]);
    }
    items.push(msg(201));
    items[151] = { ...items[151]!, parts: [{ type: "text", text: "Boundary edit" }] };
    applyEventToCache(client, { type: "message.created", conversationId: "c1", messageId: "201" });
    applyEventToCache(client, { type: "message.updated", conversationId: "c1", messageId: "151" });
    await vi.waitFor(() => expect([...cached()].reverse().flatMap((p) => p.items)).toEqual(items));
    expect(cached().map(page => page.items.length)).toEqual([50, 2, 50, 50, 50]);
    expect(client.getQueryData<InfiniteData<List<Message>>>(queryKey)?.pageParams)
      .toEqual([undefined, "152", "150", "100", "50"]);
  } finally {
    request.mockRestore();
    unsubscribe();
    client.clear();
  }
});
