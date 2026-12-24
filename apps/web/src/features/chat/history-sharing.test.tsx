/**
 * Message history keeps each message's object while its content is unchanged, matched by id:
 * a new message shifts every fixed-size page by one, and position-based sharing would redraw
 * the whole page.
 */
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, type InfiniteData } from "@tanstack/react-query";
import { memo } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@botyard/core";
import { MESSAGE_PAGE_SIZE } from "../../lib/history.ts";
import { qk } from "../../lib/queryKeys.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { keepMessagesById, useMessageHistory } from "./hooks.ts";
import type { ChatMessage } from "./types.ts";

type Page = { items: Message[]; cursor?: string; waiting?: Message[] };
type Data = InfiniteData<Page, string | undefined>;

afterEach(resetFetch);

function message(id: string, text: string, at: number): Message {
  return { id, conversationId: "c1", role: "assistant", parts: [{ type: "text", text }], author: { type: "bot", botId: "b1" }, createdAt: at } as unknown as Message;
}

/** What the messages route answers: newest page first, `size` per page, each page oldest first. Fresh objects, as from the network. */
function serverPages(all: Message[], pageCount: number, size: number, waiting: Message[]): Data {
  const pages: Page[] = [];
  const pageParams: (string | undefined)[] = [];
  let end = all.length;
  let cursor: string | undefined;
  for (let p = 0; p < pageCount && (p === 0 || cursor); p++) {
    pageParams.push(cursor);
    const start = Math.max(0, end - size);
    const items = all.slice(start, end);
    cursor = start > 0 ? items[0]!.id : undefined;
    pages.push(structuredClone({ items, ...(cursor ? { cursor } : {}), ...(p === 0 && waiting.length ? { waiting } : {}) }));
    end = start;
  }
  return { pages, pageParams };
}

/** History as useMessageHistory builds it: oldest first, the first copy of an id wins from the oldest page. */
function historyOf(data: Data): Message[] {
  const seen = new Set<string>();
  const out: Message[] = [];
  for (let i = data.pages.length - 1; i >= 0; i--) {
    for (const m of data.pages[i]!.items) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
  }
  return out;
}

function allMessages(data: Data): Message[] {
  return data.pages.flatMap((p) => p.items);
}

describe("keepMessagesById", () => {
  it("keeps every message of a full page when one new message shifts it", () => {
    const all = Array.from({ length: 120 }, (_, i) => message(`m${i}`, `text ${i}`, i));
    const before = serverPages(all, 2, 50, []);
    const shared = keepMessagesById(undefined, before) as Data;
    const next = keepMessagesById(shared, serverPages([...all, message("m120", "new", 120)], 2, 50, [])) as Data;
    const kept = new Set(allMessages(shared));
    const items = allMessages(next);
    expect(items.filter((m) => m.id !== "m120").every((m) => kept.has(m))).toBe(true);
    expect(kept.has(items.find((m) => m.id === "m120")!)).toBe(false);
  });

  it("returns the old data when nothing changed", () => {
    const all = Array.from({ length: 30 }, (_, i) => message(`m${i}`, `text ${i}`, i));
    const waiting = [message("w1", "queued", 99)];
    const first = keepMessagesById(undefined, serverPages(all, 2, 10, waiting)) as Data;
    expect(keepMessagesById(first, serverPages(all, 2, 10, waiting))).toBe(first);
  });

  it("random pages keep unchanged messages, renew changed ones, and give the same history as without sharing", async () => {
    const params = simulationParams("BOTYARD_WEB_HISTORY_SHARING", { runs: 40, steps: 60 });
    await forEachSeed("BOTYARD_WEB_HISTORY_SHARING", params, (_seed, random) => {
      const size = 1 + pickInt(random, 6);
      let clock = 0;
      let nextId = 0;
      let all: Message[] = Array.from({ length: pickInt(random, 3 * size) }, () => message(`m${nextId++}`, `t${clock}`, clock++));
      let waiting: Message[] = [];
      let pageCount = 1;
      let shared = keepMessagesById(undefined, serverPages(all, pageCount, size, waiting)) as Data;

      for (let step = 0; step < params.steps; step++) {
        const op = pickOne(random, ["append", "prepend", "edit", "delete", "older", "refetch", "waiting", "pin"] as const);
        if (op === "append") {
          const n = 1 + pickInt(random, 3);
          for (let i = 0; i < n; i++) all = [...all, message(`m${nextId++}`, `t${clock}`, clock++)];
        } else if (op === "prepend") {
          all = [message(`m${nextId++}`, `old ${clock++}`, -clock), ...all];
        } else if (op === "edit" && all.length) {
          const at = pickInt(random, all.length);
          all = all.map((m, i) => (i === at ? { ...m, parts: [{ type: "text", text: `edited ${clock++}` }] } as Message : m));
        } else if (op === "pin" && all.length) {
          const at = pickInt(random, all.length);
          all = all.map((m, i) => (i === at ? { ...m, pinned: !m.pinned } as Message : m));
        } else if (op === "delete" && all.length) {
          const at = pickInt(random, all.length);
          all = all.filter((_, i) => i !== at);
        } else if (op === "older") {
          pageCount++;
        } else if (op === "waiting") {
          waiting = random() < 0.5 ? [] : [message(`w${clock}`, "queued", clock++)];
        }

        const fresh = serverPages(all, pageCount, size, waiting);
        const freshCopy = structuredClone(fresh);
        const before = new Map(allMessages(shared).map((m) => [m.id, m]));
        const next = keepMessagesById(shared, fresh) as Data;

        // Same data, and so the same history, as without sharing.
        expect(next).toEqual(freshCopy);
        expect(historyOf(next)).toEqual(historyOf(freshCopy));
        for (const m of allMessages(next)) {
          const was = before.get(m.id);
          if (!was) continue;
          const unchanged = JSON.stringify(was) === JSON.stringify(m);
          if (unchanged) expect(m, `${op}: unchanged ${m.id} keeps its object`).toBe(was);
          else expect(m, `${op}: changed ${m.id} gets a new object`).not.toBe(was);
        }
        if (JSON.stringify(shared) === JSON.stringify(freshCopy)) expect(next).toBe(shared);
        shared = next;
      }
    });
  });
});

describe("useMessageHistory", () => {
  it("redraws only the new message when a refetch shifts a full page by one", async () => {
    const all = Array.from({ length: MESSAGE_PAGE_SIZE }, (_, i) => message(`m${i}`, `text ${i}`, i));
    let current = all;
    mockApi({
      "GET /api/conversations/:id/messages": (_b, url) => {
        const limit = Number(url.searchParams.get("limit"));
        const items = current.slice(-limit);
        return { items: structuredClone(items), cursor: current.length > limit ? items[0]!.id : undefined };
      },
    });
    const renders = new Map<string, number>();
    const Row = memo(function Row({ message: m }: { message: ChatMessage }) {
      renders.set(m.id, (renders.get(m.id) ?? 0) + 1);
      return <li>{m.id}</li>;
    });
    let refetch: () => Promise<unknown> = async () => {};
    function List() {
      const history = useMessageHistory("c1");
      refetch = history.refetch;
      return <ul>{history.history.map((m) => <Row key={m.id} message={m} />)}</ul>;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}><List /></QueryClientProvider>);
    await waitFor(() => expect(view.container.querySelectorAll("li")).toHaveLength(MESSAGE_PAGE_SIZE));
    renders.clear();
    current = [...all, message("new", "hello", 999)];
    await act(async () => void (await refetch()));
    await waitFor(() => expect(view.container.querySelector("li:last-child")!.textContent).toBe("new"));
    // The oldest message left the page; every other one kept its object and was not redrawn.
    expect([...renders.keys()]).toEqual(["new"]);
    expect(client.getQueryData<Data>(qk.conversations.messages("c1"))!.pages[0]!.items).toHaveLength(MESSAGE_PAGE_SIZE);
  });
});
