/**
 * One shared live connection to `GET /api/events` for the whole app.
 *
 * It is read with fetch rather than `EventSource` because EventSource cannot
 * send the `Authorization` header the desktop and mobile apps sign in with
 * (browsers on the server's origin use the session cookie). It reconnects with
 * backoff, replaces a connection that has gone silent (the server pings every
 * 20 s), and on the first connection after any failed or ended attempt it
 * invalidates all queries once, so nothing missed while offline stays stale.
 *
 * `useWorkspaceEvents()` (mounted once in the app shell) turns each event into
 * query invalidations; `subscribeEvents()` lets a screen react to events too
 * (e.g. the "Wren is working…" rows come from `useWorkingBots()`).
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { hashKey, useQueryClient, type InvalidateQueryFilters, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { Computer, ComputerEvent, Conversation, WorkspaceEvent } from "@botyard/core";
import { api, ApiError, authedFetch, type List } from "./api.ts";
import { apiUrl, captureSession } from "./connection.ts";
import { clearInboxUnread, refreshInbox } from "../features/chat/inbox.ts";
import { refreshHistory } from "./history.ts";
import { memoryQk } from "./memory.ts";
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

/**
 * Per client: the generation of trailing refreshes (bumped when a reconnect
 * refetches everything) and the queries already waiting for one.
 */
const trailing = new WeakMap<QueryClient, { generation: number; waiting: Set<string> }>();

function trailingState(client: QueryClient) {
  let state = trailing.get(client);
  if (!state) {
    state = { generation: 0, waiting: new Set() };
    trailing.set(client, state);
  }
  return state;
}

/**
 * Invalidates without cancelling a fetch already in flight. The default
 * (`cancelRefetch: true`) restarts it, so when events arrive faster than the
 * server answers no response is ever kept and the screen shows nothing new
 * until the events stop. Instead the running fetch (a refetch or a next page)
 * finishes and is shown, and each query it served gets one trailing refresh for
 * what changed meanwhile, since its success clears the invalidated mark: at
 * most one request in flight and one waiting per query.
 */
function invalidateCoalesced(client: QueryClient, filters: InvalidateQueryFilters): void {
  const state = trailingState(client);
  for (const query of client.getQueryCache().findAll({ ...filters, fetchStatus: "fetching" })) {
    if (state.waiting.has(query.queryHash) || !query.promise) continue;
    state.waiting.add(query.queryHash);
    const generation = state.generation;
    const settled = () => {
      if (state.generation !== generation) return;
      state.waiting.delete(query.queryHash);
      invalidateCoalesced(client, { queryKey: query.queryKey, exact: true });
    };
    query.promise.then(settled, settled);
  }
  void client.invalidateQueries(filters, { cancelRefetch: false });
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
      invalidateCoalesced(client, { queryKey, predicate: query => query.queryKey[2] !== "pages" });
    } else {
      const query = queryKey[0] === "conversations" && queryKey[1] === "detail" ? client.getQueryCache().find({ queryKey, exact: true }) : undefined;
      // A fetch already running may have started before the change: only reuse one this call starts.
      const idle = query !== undefined && query.state.fetchStatus !== "fetching";
      invalidateCoalesced(client, { queryKey });
      // Reuse the detail refetch if the changed conversation is open.
      if (idle && query.promise && query.state.fetchStatus === "fetching") details.set(String(queryKey[2]), query.promise);
    }
  }
}

function clearInvalidations(client: QueryClient) {
  // A reconnect refetches everything, which supersedes any trailing refresh.
  const state = trailingState(client);
  state.generation++;
  state.waiting.clear();
  for (const batches of [pendingKeys, slowBatches]) {
    clearTimeout(batches.get(client)?.timer);
    batches.delete(client);
  }
}

/**
 * Anything could have changed while the stream was down: refetch everything,
 * restarting fetches that may hang on a connection the OS suspended. A page
 * someone asked for ("Load older") is the exception: cancelling it would drop
 * that page even when its answer arrives, so it finishes and the query is
 * refreshed after it.
 */
function refetchAfterReconnect(client: QueryClient): void {
  clearInvalidations(client);
  const paging = client.getQueryCache().findAll({ fetchStatus: "fetching", predicate: (q) => q.state.fetchMeta?.fetchMore !== undefined });
  if (paging.length === 0) {
    void client.invalidateQueries();
    return;
  }
  const kept = new Set(paging);
  void client.invalidateQueries({ predicate: (q) => !kept.has(q) });
  for (const query of paging) invalidateCoalesced(client, { queryKey: query.queryKey, exact: true });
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
    case "approval.changed":
      queueInvalidation(client, qk.approvals.list);
      queueInvalidation(client, qk.conversations.detail(e.conversationId));
      queueInvalidation(client, qk.conversations.list, { conversationId: e.conversationId });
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
    case "webhook.changed":
      queueInvalidation(client, qk.webhooks.list);
      queueInvalidation(client, qk.webhooks.detail(e.endpointId));
      return;
    case "webhook.delivery":
      queueInvalidation(client, qk.webhooks.deliveries(e.endpointId));
      return;
    case "checkpoint.created":
      // The thread asks for its newest checkpoint only while the conversation names one: name it now.
      client.setQueryData<Conversation>(qk.conversations.detail(e.conversationId), (c) => c && { ...c, latestCheckpointId: e.checkpointId });
      queueInvalidation(client, qk.conversations.checkpoints(e.conversationId));
      queueInvalidation(client, qk.conversations.detail(e.conversationId));
      return;
    // Admin-only events (the server never sends them to members).
    case "models.changed":
      // Also sent when a provider is added, changed or removed (server modules/bots/providers.ts).
      queueInvalidation(client, qk.models.all);
      queueInvalidation(client, qk.providers.all);
      return;
    case "model-outage.changed":
      queueInvalidation(client, qk.models.outage);
      return;
    case "routing.decision":
      queueInvalidation(client, qk.routing.all, { slow: true });
      queueInvalidation(client, qk.usage.all, { slow: true });
      return;
    case "install.changed":
      queueInvalidation(client, qk.marketplace.all);
      queueInvalidation(client, qk.bots.capabilitiesAll);
      return;
    case "memory.changed":
      queueInvalidation(client, memoryQk.lists);
      return;
  }
}

// --- Working bots -------------------------------------------------------------

const working = new Map<string, ReadonlySet<string>>();
/** Per conversation, so an event about one chat wakes only what shows that chat (one row of a long list). */
const workingListeners = new Map<string, Set<() => void>>();
const EMPTY: ReadonlySet<string> = new Set();

function notifyWorking(conversationId: string) {
  const listeners = workingListeners.get(conversationId);
  if (listeners) for (const l of [...listeners]) l();
}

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
  pruneWorkingEventAt(now);
  const was = working.get(conversationId) ?? EMPTY;
  // A repeated event (a reconnect replays them) changes nothing: keep the same set and wake no one.
  if (was.has(botId) === active) return;
  const cur = new Set(was);
  if (active) cur.add(botId);
  else cur.delete(botId);
  if (cur.size === 0) {
    working.delete(conversationId);
  } else {
    working.set(conversationId, cur);
  }
  notifyWorking(conversationId);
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
  if (askedAt <= (workingEventAt.get(conversationId) ?? -Infinity)) return;
  const cur = working.get(conversationId) ?? EMPTY;
  const next: ReadonlySet<string> = turn.botId ? new Set([turn.botId]) : EMPTY;
  if (next.size === 0) {
    working.delete(conversationId);
    workingEventAt.delete(conversationId);
  } else {
    working.set(conversationId, next);
  }
  pruneWorkingEventAt(Date.now());
  if (next.size === cur.size && [...next].every((id) => cur.has(id))) {
    // Same bots: keep the set readers already have, so nothing re-renders.
    if (next.size) working.set(conversationId, cur);
    return;
  }
  notifyWorking(conversationId);
}

/**
 * After a gap in the stream the event that ended a turn may be lost, and a
 * refetch of queries doesn't touch this state. Asks the server once about each
 * conversation shown as working — only those, never every inbox row. A
 * conversation whose turn query is mounted (an open thread) is skipped: the
 * refetch after the gap asks for it already.
 */
function recoverWorkingBots(client: QueryClient): void {
  for (const [conversationId, bots] of working) {
    if (!bots.size) continue;
    if (client.getQueryCache().find({ queryKey: qk.conversations.turn(conversationId), exact: true })?.isActive()) continue;
    const askedAt = Date.now();
    api.conversations.turn(conversationId).then(
      (turn) => syncWorkingBots(conversationId, turn, askedAt),
      (err: unknown) => {
        // Deleted, or the viewer was removed from it: nothing is running there for them.
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) syncWorkingBots(conversationId, {}, askedAt);
        // Otherwise (offline again, server error) keep what is shown; the next recovery asks again.
      },
    );
  }
}

/** Ids of the bots currently working in a conversation, whichever device or stream started them. */
export function useWorkingBots(conversationId: string): ReadonlySet<string> {
  // Stable per conversation: a new function each render would make React unsubscribe and subscribe again.
  const subscribe = useCallback(
    (cb: () => void) => {
      let listeners = workingListeners.get(conversationId);
      if (!listeners) workingListeners.set(conversationId, (listeners = new Set()));
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
        if (listeners.size === 0 && workingListeners.get(conversationId) === listeners) workingListeners.delete(conversationId);
      };
    },
    [conversationId],
  );
  const snapshot = useCallback(() => working.get(conversationId) ?? EMPTY, [conversationId]);
  return useSyncExternalStore(subscribe, snapshot, () => EMPTY);
}

/** Conversations with something listening for their working bots, and how many listeners each has; for tests. */
export function workingBotListeners(): Map<string, number> {
  return new Map([...workingListeners].map(([id, listeners]) => [id, listeners.size]));
}

/** Clears working state, for tests. */
export function resetWorkingBots(): void {
  const had = [...working.keys()];
  working.clear();
  workingEventAt.clear();
  for (const id of had) notifyWorking(id);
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
 * an unnamed event). Aborting `signal` cancels the reader and ends reading,
 * even when the body itself ignores the abort. Calls `onActivity` on any event
 * or comment frame (such as `: ping` keep-alives). Exported for tests.
 */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string, event: string) => void,
  signal?: AbortSignal,
  onActivity?: () => void,
): Promise<void> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  let finished = false;
  try {
    await readLines(reader, onData, onActivity);
    finished = true;
  } finally {
    signal?.removeEventListener("abort", cancel);
    // A subscriber threw: close the response rather than leave it holding a stream on the server.
    if (!finished) cancel();
  }
}

async function readLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onData: (data: string, event: string) => void,
  onActivity?: () => void,
): Promise<void> {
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

/**
 * The server pings every 20 s. An attempt that hears nothing for this long —
 * no response, or a response gone silent — is a dead connection (a network
 * that dropped without a reset, a reader the OS froze) and is replaced.
 */
const STALL_MS = 45_000;
/** A connection must last this long before backoff starts over, so a server that keeps dropping it is retried ever more slowly. */
const STABLE_MS = 30_000;
/** `restartEventStream` leaves an attempt or a restart this young alone: it was made after whatever woke the app. */
const SETTLE_MS = 5_000;

let lastActivity: number | undefined;
let reconnectingAt: number | undefined;
let refCount = 0;

/** Focus and reconnect can arrive together. The open stream owns the refresh unless offline or stale. */
export function shouldRefetchOnFocus(): boolean {
  if (refCount === 0 || lastActivity === undefined || status === "offline") return true;
  if (reconnectingAt !== undefined && Date.now() - reconnectingAt <= STALL_MS) return false;
  return Date.now() - lastActivity > STALL_MS;
}

/**
 * For React Query's `refetchOnReconnect`. While the stream is mounted it owns
 * recovery when the network comes back: it reconnects at once and refetches
 * every query when its headers arrive, after the server is sending it events,
 * so nothing that changes in between is missed. Refetching on `online` as
 * well would only fetch everything twice. If the stream can't connect then,
 * it refetches everything itself.
 */
export function shouldRefetchOnReconnect(): boolean {
  return refCount === 0;
}

let abort: AbortController | null = null;
/** Ends the current attempt (or backoff wait) and reconnects at once. Set while the stream runs. */
let kick: (() => void) | null = null;
let attemptStartedAt = 0;
let lastRestartAt = -Infinity;
/** When the stream last connected after a gap. */
let recoveredAt = -Infinity;

/**
 * Runs the stream until `abort` is aborted. `onOpen(recovered)` is called on
 * each connection; `recovered` is true when an earlier attempt failed or
 * ended, so events may have been missed — including failures before the
 * first connection, while queries were already being fetched.
 * `onUnreachable()` is called when the network came back but the first
 * attempt after it failed, so queries are not left waiting for the stream.
 */
function start(onOpen: (recovered: boolean) => void, onUnreachable: () => void) {
  lastActivity = undefined;
  reconnectingAt = undefined;
  lastRestartAt = recoveredAt = -Infinity;
  const ac = new AbortController();
  abort = ac;
  let attempt = 0;
  let missed = false;
  // The browser saw the network go; when it returns, the connection is likely dead even if it looks open.
  let networkLost = typeof navigator !== "undefined" && navigator.onLine === false;
  let onlineAt: number | undefined;
  const onOffline = () => {
    if (ac.signal.aborted) return;
    networkLost = true;
  };
  const onOnline = () => {
    if (ac.signal.aborted || !networkLost) return;
    networkLost = false;
    const now = (onlineAt = Date.now());
    // Every attempt or connection from before this moment went out over the old network, however
    // young: replace it, past restartEventStream's burst guards. One made since (a wake-up handler
    // that ran first) is already on the new network.
    if (attemptStartedAt >= now || !kick) return;
    lastRestartAt = now;
    kick();
  };
  window.addEventListener("offline", onOffline);
  window.addEventListener("online", onOnline);
  void (async () => {
    try {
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
        setStatus("connecting");
        const startedAt = (attemptStartedAt = Date.now());
        let heardAt = startedAt;
        let openedAt: number | undefined;
        // Armed before the request so a connection that stalls before its headers is retried too.
        // Re-armed rather than an interval, and measured with the clock, so a timer a hidden tab throttles fires late but never early.
        let watchdog: ReturnType<typeof setTimeout>;
        const watch = () => {
          const quiet = Date.now() - heardAt;
          if (quiet >= STALL_MS) attemptAc.abort(new Error("events: no data or ping for too long"));
          else watchdog = setTimeout(watch, Math.min(STALL_MS, STALL_MS - quiet));
        };
        watchdog = setTimeout(watch, STALL_MS);
        // Some fetch implementations (native shells' patched fetch) ignore the signal; don't wait on them.
        let onAttemptAbort!: () => void;
        const aborted = new Promise<never>((_, reject) => {
          onAttemptAbort = () => reject(attemptAc.signal.reason);
          attemptAc.signal.addEventListener("abort", onAttemptAbort, { once: true });
        });
        aborted.catch(() => {});
        // The stream's `signed-out` notice is about the session it was opened with.
        const session = captureSession();
        const request = authedFetch(apiUrl("/api/events"), {
          headers: { Accept: "text/event-stream" },
          signal: attemptAc.signal,
        });
        try {
          const res = await Promise.race([request, aborted]);
          if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
          if (attemptAc.signal.aborted) throw attemptAc.signal.reason;
          heardAt = lastActivity = openedAt = Date.now();
          reconnectingAt = undefined;
          setStatus("open");
          if (missed) recoveredAt = openedAt;
          onlineAt = undefined;
          onOpen(missed);
          missed = false;
          let signedOut = false;
          const markActivity = () => {
            if (attemptAc.signal.aborted) return;
            heardAt = lastActivity = Date.now();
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
            attemptAc.signal,
            markActivity,
          );
          if (signedOut) {
            ac.abort();
            reconnectingAt = undefined;
            setStatus("offline");
            endSession("expired", session);
            return;
          }
        } catch {
          // Fall through to the reconnect below.
        } finally {
          clearTimeout(watchdog);
          ac.signal.removeEventListener("abort", stop);
          attemptAc.signal.removeEventListener("abort", onAttemptAbort);
          // The attempt is over. A response that lost the race to an abort (a fetch that ignores
          // the signal) would otherwise hold one of the session's stream slots on the server.
          attemptAc.abort();
          void request.then((res) => void res.body?.cancel().catch(() => {}), () => {});
        }
        if (ac.signal.aborted) return;
        missed = true;
        if (onlineAt !== undefined && openedAt === undefined && !woken && startedAt >= onlineAt) {
          onlineAt = undefined;
          onUnreachable();
        }
        // A connection the server drops right away (e.g. another tab took its slot) must not reset backoff.
        if (openedAt !== undefined && Date.now() - openedAt >= STABLE_MS) attempt = 0;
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
    } finally {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    }
  })();
}

/**
 * Drops the current connection (which may be a reader the OS suspended while
 * the app was in the background) and reconnects now instead of after backoff.
 * The reconnect refetches every query. No-op while the stream isn't mounted.
 * Wake-ups arrive in bursts (visible, online, resume), so even when forced it
 * leaves alone an attempt made in the last few seconds or a connection that
 * just recovered from a gap, and replaces the connection at most once per few
 * seconds. While waiting out backoff after a failure it always retries at once.
 */
export function restartEventStream(force = false): void {
  const now = Date.now();
  if (status !== "offline") {
    if (now - lastRestartAt < SETTLE_MS) return;
    if (status === "connecting" && now - attemptStartedAt < SETTLE_MS) return;
    if (status === "open" && now - recoveredAt < SETTLE_MS) return;
  }
  if (!force && status === "open" && lastActivity !== undefined && now - lastActivity < STALL_MS) return;
  if (!kick) return;
  lastRestartAt = now;
  kick();
}

/** Mount once near the root. Keeps the stream open while mounted. */
export function useWorkspaceEvents(enabled = true): void {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    const off = subscribeEvents((e) => applyEventToCache(client, e));
    if (refCount++ === 0) {
      const recover = () => {
        refetchAfterReconnect(client);
        recoverWorkingBots(client);
      };
      start(
        // Anything could have changed while we were disconnected: one refetch of everything covers it.
        (recovered) => recovered && recover(),
        recover,
      );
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
