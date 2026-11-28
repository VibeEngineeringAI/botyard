/**
 * One shared live connection to `GET /api/events` for the whole app.
 *
 * It is read with fetch rather than `EventSource` because EventSource cannot
 * send the `Authorization` header the desktop and mobile apps sign in with
 * (browsers on the server's origin use the session cookie). It reconnects with backoff, and on every (re)connect it invalidates all
 * queries so nothing missed while offline stays stale.
 *
 * `useWorkspaceEvents()` (mounted once in the app shell) turns each event into
 * query invalidations; `subscribeEvents()` lets a screen react to events too
 * (e.g. the "Wren is working…" rows come from `useWorkingBots()`).
 */
import { useEffect, useSyncExternalStore } from "react";
import { hashKey, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { Computer, ComputerEvent, WorkspaceEvent } from "@botyard/core";
import { api, authedFetch, type List } from "./api.ts";
import { apiUrl } from "./connection.ts";
import { clearInboxUnread, refreshInbox } from "../features/chat/inbox.ts";
import { refreshHistory } from "./history.ts";
import { qk } from "./queryKeys.ts";
import { endSession } from "./session.ts";

type Listener = (e: WorkspaceEvent) => void;
const listeners = new Set<Listener>();

export function subscribeEvents(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Delivers an event to every subscriber. The stream calls this; tests and dev fixtures may too. */
export function dispatchWorkspaceEvent(e: WorkspaceEvent): void {
  for (const l of listeners) l(e);
}

// --- Query invalidation ------------------------------------------------------

type Batch = { keys: Map<string, QueryKey>; conversations: Set<string>; timer: ReturnType<typeof setTimeout> };
const pendingKeys = new WeakMap<QueryClient, Batch>();
/** Keys that change with every model call (routing, usage): refetched at most once per 30 s. */
const slowBatches = new WeakMap<QueryClient, Batch>();

function queueInvalidation(client: QueryClient, key: QueryKey, options: { slow?: boolean; conversationId?: string } = {}): void {
  const batches = options.slow ? slowBatches : pendingKeys;
  let batch = batches.get(client);
  if (!batch) {
    const created: Batch = { keys: new Map(), conversations: new Set(), timer: setTimeout(() => {
      batches.delete(client);
      flushInvalidations(client, created);
    }, options.slow ? 30_000 : 100) };
    batches.set(client, created);
    batch = created;
  }
  batch.keys.set(hashKey(key), key);
  if (options.conversationId) batch.conversations.add(options.conversationId);
}

function flushInvalidations(client: QueryClient, batch: Batch): void {
  const details = new Map<string, Promise<unknown>>();
  for (const queryKey of batch.keys.values()) {
    if (queryKey === qk.conversations.list) {
      const checks = new Map([...batch.conversations].map(id => [id, () => {
        const request = details.get(id) ?? api.conversations.get(id);
        details.set(id, request);
        return request;
      }]));
      for (const section of ["personal", "bot-dm", "shared"] as const) void refreshInbox(client, section, checks);
      void client.invalidateQueries({ queryKey, predicate: query => query.queryKey[2] !== "pages" });
    } else {
      void client.invalidateQueries({ queryKey });
      // Reuse the detail refetch if the changed conversation is open.
      if (queryKey[0] === "conversations" && queryKey[1] === "detail") {
        const query = client.getQueryCache().find({ queryKey, exact: true });
        if (query?.promise) details.set(String(queryKey[2]), query.promise);
      }
    }
  }
}

function clearInvalidations(client: QueryClient) {
  for (const batches of [pendingKeys, slowBatches]) {
    clearTimeout(batches.get(client)?.timer);
    batches.delete(client);
  }
}

const pendingHistory = new WeakMap<QueryClient, Map<string, { newest: boolean; updates: Set<string> }>>();

function queueHistory(client: QueryClient, event: Extract<WorkspaceEvent, { type: "message.created" | "message.updated" }>) {
  const id = event.conversationId;
  let batch = pendingHistory.get(client);
  if (!batch) {
    batch = new Map();
    pendingHistory.set(client, batch);
  }
  let change = batch.get(id);
  if (!change) {
    change = { newest: false, updates: new Set() };
    batch.set(id, change);
    const queued = change;
    setTimeout(() => {
      batch.delete(id);
      void refreshHistory(client, id, queued.updates, queued.newest);
    }, 100);
  }
  change.updates.add(event.messageId);
  if (event.type === "message.created") change.newest = true;
}

const MAX_COMPUTER_EVENTS = 100;

function matchesComputerEventsKey(queryKey: QueryKey, computerId: string): boolean {
  if (queryKey.length <= qk.computers.events.length) return true;
  const filter = queryKey[qk.computers.events.length];
  if (filter === undefined || filter === "" || filter === "all") return true;
  if (typeof filter === "string") return filter === computerId;
  if (typeof filter === "object" && filter !== null && "computerId" in filter) {
    const id = (filter as { computerId?: string }).computerId;
    return !id || id === computerId;
  }
  return false;
}

function prependComputerEvent(client: QueryClient, event: ComputerEvent): void {
  for (const query of client.getQueryCache().findAll({ queryKey: qk.computers.events })) {
    if (!matchesComputerEventsKey(query.queryKey, event.computerId)) continue;
    client.setQueryData<List<ComputerEvent>>(query.queryKey, (old) => {
      if (!old) return old;
      if (old.items.some((item) => item.id === event.id)) return old;
      return { ...old, items: [event, ...old.items].slice(0, MAX_COMPUTER_EVENTS) };
    });
  }
}

/** Which queries an event makes stale. Exported for tests. */
export function applyEventToCache(client: QueryClient, e: WorkspaceEvent): void {
  switch (e.type) {
    case "bot.changed":
      queueInvalidation(client, qk.bots.list);
      queueInvalidation(client, qk.bots.detail(e.botId));
      return;
    case "inbox.read":
      clearInboxUnread(client, e.conversationId);
      return;
    case "conversation.changed":
      queueInvalidation(client, qk.conversations.list, { conversationId: e.conversationId });
      queueInvalidation(client, qk.conversations.detail(e.conversationId));
      return;
    case "message.created":
    case "message.updated":
      queueHistory(client, e);
      queueInvalidation(client, qk.conversations.list, { conversationId: e.conversationId });
      return;
    case "bot.working":
      // Not cached data; see useWorkingBots().
      return;
    case "computer.changed":
      // Patch the state in place so pills update instantly, then refetch the details.
      client.setQueryData<List<Computer>>(qk.computers.list, (old) =>
        old ? { ...old, items: old.items.map((c) => (c.id === e.computerId ? { ...c, state: e.state } : c)) } : old,
      );
      queueInvalidation(client, qk.computers.list);
      queueInvalidation(client, qk.computers.detail(e.computerId));
      return;
    case "computer.event":
      prependComputerEvent(client, e.event);
      return;
    case "routine.changed":
      queueInvalidation(client, qk.routines.list);
      queueInvalidation(client, qk.routines.detail(e.routineId));
      return;
    case "routine.run":
      queueInvalidation(client, qk.routines.runs(e.routineId));
      queueInvalidation(client, qk.routines.list);
      queueInvalidation(client, qk.routines.detail(e.routineId));
      return;
    case "webhook.delivery":
      queueInvalidation(client, qk.webhooks.deliveries(e.endpointId));
      return;
    case "checkpoint.created":
      queueInvalidation(client, qk.conversations.checkpoints(e.conversationId));
      queueInvalidation(client, qk.conversations.detail(e.conversationId));
      return;
    // Admin-only events (the server never sends them to members).
    case "models.changed":
      queueInvalidation(client, qk.models.all);
      return;
    case "routing.decision":
      queueInvalidation(client, qk.routing.all, { slow: true });
      queueInvalidation(client, qk.usage.all, { slow: true });
      return;
    case "install.changed":
      queueInvalidation(client, qk.marketplace.all);
      queueInvalidation(client, qk.bots.capabilitiesAll);
      return;
  }
}

// --- Working bots -------------------------------------------------------------

const working = new Map<string, ReadonlySet<string>>();
const workingListeners = new Set<() => void>();
const EMPTY: ReadonlySet<string> = new Set();

/** When the last `bot.working` event for each conversation arrived. */
const workingEventAt = new Map<string, number>();
const WORKING_EVENT_TTL_MS = 60_000;

function pruneWorkingEventAt(now: number) {
  for (const [id, at] of workingEventAt) {
    if (!working.has(id) && now - at > WORKING_EVENT_TTL_MS) workingEventAt.delete(id);
  }
}

function setWorking(conversationId: string, botId: string, active: boolean) {
  const now = Date.now();
  workingEventAt.set(conversationId, now);
  const cur = new Set(working.get(conversationId) ?? []);
  if (active) cur.add(botId);
  else cur.delete(botId);
  if (cur.size === 0) {
    working.delete(conversationId);
  } else {
    working.set(conversationId, cur);
  }
  pruneWorkingEventAt(now);
  for (const l of workingListeners) l();
}

subscribeEvents((e) => {
  if (e.type === "bot.working") setWorking(e.conversationId, e.botId, e.active);
});

/**
 * Replaces what events said about a conversation with the server's own answer
 * (`GET /api/conversations/:id/turn`, asked at `askedAt`): events are missed
 * while a phone is locked or a connection is down. An answer asked for before
 * the newest event is older news than the event and is ignored.
 */
export function syncWorkingBots(conversationId: string, turn: { botId?: string }, askedAt: number): void {
  if (askedAt < (workingEventAt.get(conversationId) ?? 0)) return;
  const cur = working.get(conversationId) ?? EMPTY;
  const next: ReadonlySet<string> = turn.botId ? new Set([turn.botId]) : EMPTY;
  if (next.size === 0) {
    working.delete(conversationId);
    workingEventAt.delete(conversationId);
  } else {
    working.set(conversationId, next);
  }
  pruneWorkingEventAt(Date.now());
  if (next.size === cur.size && [...next].every((id) => cur.has(id))) return;
  for (const l of workingListeners) l();
}

/** Ids of the bots currently working in a conversation, whichever device or stream started them. */
export function useWorkingBots(conversationId: string): ReadonlySet<string> {
  return useSyncExternalStore(
    (cb) => {
      workingListeners.add(cb);
      return () => workingListeners.delete(cb);
    },
    () => working.get(conversationId) ?? EMPTY,
    () => EMPTY,
  );
}

/** Clears working state, for tests. */
export function resetWorkingBots(): void {
  working.clear();
  workingEventAt.clear();
  for (const l of workingListeners) l();
}

// --- The stream --------------------------------------------------------------

export type StreamStatus = "connecting" | "open" | "offline";
let status: StreamStatus = "connecting";
const statusListeners = new Set<() => void>();
function setStatus(s: StreamStatus) {
  if (s === status) return;
  status = s;
  for (const l of statusListeners) l();
}

/** Whether live events are arriving, so their refreshes can be relied on. */
export function eventStreamOpen(): boolean {
  return status === "open";
}

export function useEventStreamStatus(): StreamStatus {
  return useSyncExternalStore(
    (cb) => {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
    () => status,
    () => status,
  );
}

/**
 * Parses a text/event-stream body. Calls `onData` with each event's data
 * (multi-line `data:` fields joined with "\n") and its `event:` name ("" for
 * an unnamed event). Calls `onActivity` on any event or comment frame (such as
 * `: ping` keep-alives). Exported for tests.
 */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string, event: string) => void,
  onActivity?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let data: string[] = [];
  let event = "";
  const takeLine = (line: string) => {
    if (line === "") {
      if (data.length) {
        onActivity?.();
        onData(data.join("\n"), event);
      }
      data = [];
      event = "";
    } else if (line.startsWith(":")) {
      onActivity?.();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    }
    // `id:` and `retry:` are not used by this server.
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      buf += decoder.decode();
      // A final "\r" can no longer be the first half of "\r\n".
      if (buf.endsWith("\r")) takeLine(buf.slice(0, -1));
      return;
    }
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.search(/\r\n|\n|\r/)) >= 0) {
      // A trailing "\r" may be followed by "\n" in the next chunk: wait for it.
      if (nl === buf.length - 1 && buf[nl] === "\r") break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + (buf.startsWith("\r\n", nl) ? 2 : 1));
      takeLine(line);
    }
  }
}

const STREAM_SILENCE_MS = 45_000;
let lastActivity: number | undefined;
let reconnectingAt: number | undefined;
let refCount = 0;

/** Focus and reconnect can arrive together. The open stream owns the refresh unless offline or stale. */
export function shouldRefetchOnFocus(): boolean {
  if (refCount === 0 || lastActivity === undefined || status === "offline") return true;
  if (reconnectingAt !== undefined && Date.now() - reconnectingAt <= STREAM_SILENCE_MS) return false;
  return Date.now() - lastActivity > STREAM_SILENCE_MS;
}

let abort: AbortController | null = null;
/** Ends the current attempt (or backoff wait) and reconnects at once. Set while the stream runs. */
let kick: (() => void) | null = null;

function start(onOpen: () => void) {
  lastActivity = undefined;
  reconnectingAt = undefined;
  const ac = new AbortController();
  abort = ac;
  let attempt = 0;
  void (async () => {
    while (!ac.signal.aborted) {
      // One controller per attempt so a restart can drop a suspended reader without stopping the loop.
      const attemptAc = new AbortController();
      const stop = () => attemptAc.abort();
      ac.signal.addEventListener("abort", stop, { once: true });
      let woken = false;
      kick = () => {
        woken = true;
        reconnectingAt = Date.now();
        attempt = 0;
        attemptAc.abort();
      };
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const clearWatchdog = () => {
        clearTimeout(watchdog);
        watchdog = undefined;
      };
      const resetWatchdog = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          attemptAc.abort(new DOMException("event stream silent", "TimeoutError"));
        }, STREAM_SILENCE_MS);
      };
      setStatus("connecting");
      // Armed before the request so a connection that stalls before its headers is retried too.
      resetWatchdog();
      try {
        const res = await authedFetch(apiUrl("/api/events"), {
          headers: { Accept: "text/event-stream" },
          signal: attemptAc.signal,
        });
        if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
        if (attemptAc.signal.aborted) throw attemptAc.signal.reason;
        resetWatchdog();
        lastActivity = Date.now();
        reconnectingAt = undefined;
        attempt = 0;
        setStatus("open");
        onOpen();
        let signedOut = false;
        const markActivity = () => {
          if (attemptAc.signal.aborted) return;
          lastActivity = Date.now();
          resetWatchdog();
        };
        await readEventStream(
          res.body,
          (raw, name) => {
            if (attemptAc.signal.aborted) return;
            markActivity();
            // The session ended (signed out elsewhere, password or role changed): sign in again, never reconnect.
            if (name === "signed-out") {
              signedOut = true;
              return;
            }
            if (name && name !== "message") return; // `ready`, `ping`
            let e: WorkspaceEvent;
            try {
              e = JSON.parse(raw) as WorkspaceEvent;
            } catch {
              return; // Not an event (e.g. a keep-alive payload).
            }
            if (e && typeof e.type === "string") dispatchWorkspaceEvent(e);
          },
          markActivity,
        );
        if (signedOut) {
          ac.abort();
          reconnectingAt = undefined;
          setStatus("offline");
          endSession("expired");
          return;
        }
      } catch {
        // Fall through to the reconnect below.
      } finally {
        clearWatchdog();
      }
      ac.signal.removeEventListener("abort", stop);
      if (ac.signal.aborted) return;
      if (woken) continue;
      reconnectingAt = undefined;
      setStatus("offline");
      // 1s, 2s, 4s … capped at 30s, with jitter so tabs don't reconnect in lockstep.
      const delay = Math.min(30_000, 1000 * 2 ** attempt++) * (0.75 + Math.random() * 0.5);
      await new Promise<void>((r) => {
        // Whichever ends the wait (timer, kick or abort) removes the listener, so none pile up across reconnects.
        const done = () => {
          clearTimeout(t);
          ac.signal.removeEventListener("abort", done);
          r();
        };
        const t = setTimeout(done, delay);
        ac.signal.addEventListener("abort", done, { once: true });
        kick = () => {
          reconnectingAt = Date.now();
          attempt = 0;
          done();
        };
      });
    }
  })();
}

/**
 * Drops the current connection (which may be a reader the OS suspended while
 * the app was in the background) and reconnects now instead of after backoff.
 * The reconnect refetches every query. No-op while the stream isn't mounted.
 */
export function restartEventStream(force = false): void {
  if (!force && status === "open" && lastActivity !== undefined && Date.now() - lastActivity < STREAM_SILENCE_MS) return;
  kick?.();
}

/** Mount once near the root. Keeps the stream open while mounted. */
export function useWorkspaceEvents(enabled = true): void {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    const off = subscribeEvents((e) => applyEventToCache(client, e));
    let connectedBefore = false;
    if (refCount++ === 0) {
      start(() => {
        // Anything could have changed while we were disconnected.
        if (connectedBefore) {
          clearInvalidations(client);
          void client.invalidateQueries();
        }
        connectedBefore = true;
      });
    }
    return () => {
      off();
      if (--refCount === 0) {
        clearInvalidations(client);
        abort?.abort();
        abort = null;
        kick = null;
      }
    };
  }, [client, enabled]);
}
