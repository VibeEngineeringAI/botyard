import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { ConversationListItem } from "@botyard/core";
import { api, ApiError, type List } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";

export type Inbox = InfiniteData<List<ConversationListItem>, string | undefined>;
type Section = Parameters<typeof qk.conversations.inbox>[0];

const pendingReads = new WeakMap<QueryClient, Map<string, symbol>>();

function listPage(section: Section, cursor?: string, signal?: AbortSignal) {
  return api.conversations.list({ kind: section === "bot-dm" ? "bot-dm" : undefined, shared: section === "shared", cursor }, signal);
}

export async function fetchInboxPage(client: QueryClient, section: Section, cursor?: string, signal?: AbortSignal) {
  return clearReadRows(await listPage(section, cursor, signal), pendingReads.get(client));
}

/**
 * Run conversations (`?kind=run`), listed apart from the Inbox. Under
 * `qk.conversations.list` but outside its `pages`, so chat events refetch it
 * while the Inbox's head merging leaves it alone; reads clear it like the Inbox.
 */
export const runListKey = [...qk.conversations.list, "runs"] as const;

export async function fetchRunPage(client: QueryClient, cursor?: string, signal?: AbortSignal) {
  return clearReadRows(await api.conversations.list({ kind: "run", cursor }, signal), pendingReads.get(client));
}

function mergeHead(old: Inbox, head: List<ConversationListItem>): Inbox {
  const pages = [head];
  const pageParams: Inbox["pageParams"] = [undefined];
  if (!head.cursor || old.pages.length < 2) return { pages, pageParams };

  // A cursor may point past a filtered-out row. Only join at a matching
  // cursor or a row whose position in the server's activity order is unchanged.
  let boundary = old.pages.findIndex(page => page.cursor === head.cursor);
  let suffix = 0;
  if (boundary >= 0) {
    boundary++;
  } else {
    const edge = head.items.at(-1);
    if (!edge) return { pages, pageParams };
    boundary = old.pages.findIndex(page => {
      const index = page.items.findIndex(row => row.id === edge.id &&
        (row.lastMessageAt ?? row.createdAt) === (edge.lastMessageAt ?? edge.createdAt));
      suffix = index + 1;
      return index >= 0;
    });
    // The new head may be wholly newer than all cached rows. Page from its
    // cursor on demand so no unseen chats are skipped.
    if (boundary < 0) return { pages, pageParams };
  }

  const promoted = new Set(head.items.map(row => row.id));
  for (let i = boundary; i < old.pages.length; i++) {
    const page = old.pages[i]!;
    const items = page.items.slice(i === boundary ? suffix : 0).filter(row => !promoted.has(row.id));
    const last = pages.at(-1)!;
    // Repeated promotions can displace one row per refresh. Pack those
    // fragments back together, keeping the cursor after the last row.
    if (pages.length === 2 && last.items.length + items.length <= head.items.length) {
      pages[pages.length - 1] = { ...page, items: [...last.items, ...items] };
    } else {
      pageParams.push(last.cursor);
      pages.push({ ...page, items });
    }
  }
  return { pages, pageParams };
}

type DetailChecks = Map<string, () => Promise<unknown>>;
const refreshes = new WeakMap<object, { read: Set<string>; checks: DetailChecks }>();

function clearReadRows(page: List<ConversationListItem>, read?: Pick<ReadonlySet<string>, "has">) {
  if (!read || !page.items.some(row => row.unread && read.has(row.id))) return page;
  return { ...page, items: page.items.map(row => read.has(row.id) ? { ...row, unread: 0 } : row) };
}

export const READ_TIMEOUT_MS = 15_000;

export async function markInboxRead(client: QueryClient, id: string) {
  const pending = pendingReads.get(client) ?? new Map<string, symbol>();
  if (pending.has(id)) return;
  const token = Symbol();
  pendingReads.set(client, pending);
  pending.set(id, token);
  clearRows(client, id, token);
  try {
    // A read that never answers would otherwise hide this chat's unread count until reload.
    await api.conversations.read(id, AbortSignal.timeout(READ_TIMEOUT_MS));
    if (pending.get(id) === token) clearInboxUnread(client, id);
  } catch (error) {
    if (pending.get(id) === token) throw error;
  } finally {
    if (pending.get(id) === token) pending.delete(id);
  }
}

/** The server confirmed this read, possibly from another device. */
export function clearInboxUnread(client: QueryClient, id: string) {
  pendingReads.get(client)?.delete(id);
  clearRows(client, id);
}

function clearRows(client: QueryClient, id: string, optimistic?: symbol) {
  const cache = client.getQueryCache();
  const read = new Set([id]);
  const lists = [...cache.findAll({ queryKey: qk.conversations.inboxPages }), ...cache.findAll({ queryKey: runListKey, exact: true })];
  for (const query of lists) {
    if (!optimistic) refreshes.get(query)?.read.add(id);
    const clear = () => {
      if (optimistic && pendingReads.get(client)?.get(id) !== optimistic) return;
      const old = client.getQueryData<Inbox>(query.queryKey);
      if (!old || cache.get(query.queryHash) !== query) return;
      const pages = old.pages.map(page => clearReadRows(page, read));
      if (pages.some((page, i) => page !== old.pages[i])) {
        client.setQueryData(query.queryKey, { ...old, pages });
      }
    };
    clear();
    // An already-running page request can still commit the pre-read snapshot.
    void query.promise?.then(clear, clear);
  }
}

export async function refreshInbox(client: QueryClient, section: Section, changed: DetailChecks) {
  const queryKey = qk.conversations.inbox(section);
  const cache = client.getQueryCache();
  const query = cache.find({ queryKey, exact: true });
  if (!query) return;
  if (!query.isActive()) {
    await client.invalidateQueries({ queryKey, refetchType: "none" });
    return;
  }

  // Carry event ids forward if a newer head request overtakes this one.
  const checks = new Map([...(refreshes.get(query)?.checks ?? []), ...changed]);
  const refresh = { read: new Set<string>(), checks };
  refreshes.set(query, refresh);
  const current = () => refreshes.get(query) === refresh && cache.get(query.queryHash) === query;
  try {
    const head = await listPage(section);
    // A load-more request commits its own snapshot. Merge into that result.
    while (query.promise) await query.promise;
    if (!current()) return;
    for (const id of pendingReads.get(client)?.keys() ?? []) refresh.read.add(id);
    const fresh = clearReadRows(head, refresh.read);
    const old = client.getQueryData<Inbox>(queryKey);
    const merged = old ? mergeHead(old, fresh) : { pages: [fresh], pageParams: [undefined] };
    client.setQueryData(queryKey, merged);

    if (!checks.size || merged.pages.length < 2) return;
    const olderIds = new Set(merged.pages.slice(1).flatMap(page => page.items.map(row => row.id)));
    await Promise.all([...checks].map(async ([id, check]) => {
      if (!olderIds.has(id)) return;
      try {
        await check();
      } catch (error) {
        if (!(error instanceof ApiError && (error.status === 403 || error.status === 404))) {
          if (current()) await client.invalidateQueries({ queryKey, refetchType: "none" });
          return;
        }
        // A failed concurrent page load still leaves the inaccessible row cached.
        while (query.promise) await Promise.allSettled([query.promise]);
        if (!current()) return;
        client.setQueryData<Inbox>(queryKey, data => data && ({
          ...data, pages: data.pages.map(page => ({ ...page, items: page.items.filter(row => row.id !== id) })),
        }));
      }
    }));
  } catch {
    if (current()) await client.invalidateQueries({ queryKey, refetchType: "none" });
  } finally {
    if (refreshes.get(query) === refresh) refreshes.delete(query);
  }
}
