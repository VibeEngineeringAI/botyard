import { idTime, idTimePart, keys, newId, type DocumentStore, type EventBus, type WorkspaceEvent } from "@botyard/core";

/** An in-process event bus. Listeners run synchronously; a throwing listener does not stop the others. */
export function createEventBus(): EventBus & { deliver(event: WorkspaceEvent): void } {
  const listeners = new Set<(event: WorkspaceEvent) => void>();
  const deliver = (event: WorkspaceEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not stop the others.
      }
    }
  };
  return {
    publish: deliver,
    deliver,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** A wake-up one process sends another after its shared write landed: the sort keys to read (none: "I am here"). */
export interface Wake {
  from: string;
  keys: string[];
}

/** Most sort keys one wake-up carries; more go in the next one. */
export const MAX_WAKE_KEYS = 256;
const WAKE_KEY = /^evt#evt_[0-9a-z]{26}$/;
const HOST_ID = /^[\w.:-]{1,128}$/;

/** Whether `value` is a well-formed wake-up (the route checks its signature first). */
export function isWake(value: unknown): value is Wake {
  if (!value || typeof value !== "object") return false;
  const { from, keys: list } = value as { from?: unknown; keys?: unknown };
  return typeof from === "string" && HOST_ID.test(from) && Array.isArray(list) && list.length <= MAX_WAKE_KEYS &&
    list.every((key) => typeof key === "string" && WAKE_KEY.test(key));
}

/**
 * Peer discovery and wake-ups. Without it the bus writes every event and polls as if other processes
 * might be listening, which is what processes from before it expect.
 */
export interface PresenceOptions {
  /** This process's address for wake-ups (`POST <url>/internal/events/wake`). Without it peers poll for its events' sake. */
  url?: string;
  /** Sends a wake-up to a peer's address; resolves false (or throws) when it was not accepted. Without it this process wakes nobody. */
  sendWake?: (url: string, wake: Wake) => Promise<boolean>;
  /** How often this process rewrites its presence record. A record not rewritten for 2.5 times this is a gone process. */
  everyMs?: number;
  /** How often it reads the other processes' presence records (and, while alone, checks for writers from before presence). */
  discoverMs?: number;
  /** Poll interval while every peer can wake this process: only lost wake-ups and late writes are left for it to find. */
  fallbackPollMs?: number;
  /** Events published within this long share one write. */
  batchMs?: number;
}

export interface SharedEventBusOptions {
  docs: DocumentStore;
  /** Tags this process's records so it can skip them when tailing. */
  hostId: string;
  now: () => number;
  log: (scope: string, message: string, extra?: Record<string, unknown>) => void;
  /**
   * Poll interval while other processes' events are flowing, and the most it backs off to when idle.
   * An event another process published reaches this one within `max` of its write landing (one more
   * `max` per failed read), or within `sweepMs + max` if it lands behind one already seen.
   */
  pollMs?: { min: number; max: number };
  /** The most polling backs off to while nothing in this process is subscribed (nobody to deliver to). */
  unwatchedPollMs?: number;
  /** How long a fan-out record lives. */
  ttlMs?: number;
  /**
   * How far behind the newest record seen a sweep looks again. Ids carry the
   * publisher's clock and a record becomes visible only when its write lands,
   * so a record can appear behind one already seen; re-reading this window
   * (and skipping ids already seen) catches it.
   */
  lookbackMs?: number;
  /**
   * How often a poll re-reads the lookback window. Other polls read only keys
   * after the newest one seen, so under steady traffic each record is read
   * about lookbackMs / sweepMs + 1 times instead of once per poll. A record
   * that lands behind one already seen arrives up to this much later.
   */
  sweepMs?: number;
  /** Shared writes in flight at once; more wait in a queue. */
  maxConcurrentWrites?: number;
  /** Writes allowed to wait; past this the oldest waiting one is dropped (other processes miss its events). */
  maxQueuedWrites?: number;
  /** Peer discovery, batching and wake-ups (see PresenceOptions). */
  presence?: PresenceOptions;
}

export interface SharedEventBus extends EventBus {
  start(): void;
  /** Stops tailing and waits for in-flight and queued writes and the current poll. */
  stop(): Promise<void>;
  /** Handles a wake-up from another process (already authenticated by the caller). */
  receiveWake(wake: Wake): void;
}

/**
 * A fan-out record: one event (every version writes these) or, between processes that all read them, several.
 * `v` marks a writer that announces itself; a record without it comes from a process from before presence.
 */
type SharedRecord = { host: string; v?: number; event?: WorkspaceEvent; events?: WorkspaceEvent[] };
/** A presence record. `v` 2 reads batched records and fetches the keys a wake-up names. */
type PresenceRecord = { host: string; at: number; v: number; url?: string; wakes: boolean };
/** Written by a process that saw a process from before presence write events, so the others need not wait to see it too. */
type LegacyNote = { host: string; at: number; legacy: true };
const PROTOCOL = 2;

type Peer = {
  host: string;
  v: number;
  url?: string;
  /** It sends wake-ups (so, with an address of our own, it can wake us). */
  wakes: boolean;
  /** Last presence write, or for a legacy writer the last record of its we saw. */
  at: number;
  /** Known only from its records: a process from before presence, which reads one event per record and is never woken. */
  legacy: boolean;
  /** Its records turned up in a poll, not a wake-up: wake-ups from it are not arriving, so poll as if it could not send them. */
  suspect: boolean;
  /** Wake-ups to it: one in flight at a time, the keys of later writes collected meanwhile. */
  sending: boolean;
  pending: string[];
  /** Wake-ups to it that failed in a row. One is expected: a process announces itself just before it starts listening. */
  failures: number;
};

/**
 * An event bus shared by every server process on one DocumentStore.
 * `publish` delivers locally at once and appends the event to the
 * `workspace-events` partition; each process tails that partition with
 * sort-key range queries and delivers what other processes published.
 * A failed write is logged and only costs other processes that event.
 *
 * With `presence`, processes also find each other through `workspace-peers`:
 * - a process that knows no other writes nothing and polls nothing (it only refreshes its presence);
 * - events published within `batchMs` share one write, once every peer reads such records;
 * - after a write lands it wakes each peer, which reads exactly those keys, so an event arrives in
 *   about one round trip; polling slows to `fallbackPollMs` while every peer can wake it.
 */
export function createSharedEventBus(options: SharedEventBusOptions): SharedEventBus {
  const { docs, hostId, now, log } = options;
  const pollMs = options.pollMs ?? { min: 100, max: 4_000 };
  const unwatchedPollMs = Math.max(pollMs.max, options.unwatchedPollMs ?? 30_000);
  const ttlMs = options.ttlMs ?? 120_000;
  // A record that lands up to lookbackMs - sweepMs late (write latency plus clock skew between
  // processes, about 5 s with these defaults) is still caught by a sweep.
  const lookbackMs = options.lookbackMs ?? 8_000;
  const sweepMs = options.sweepMs ?? 3_000;
  const maxWrites = options.maxConcurrentWrites ?? 16;
  const maxQueued = options.maxQueuedWrites ?? 1_000;
  const presence = options.presence;
  const presenceEveryMs = presence?.everyMs ?? 30_000;
  const discoverMs = presence?.discoverMs ?? 10_000;
  const fallbackPollMs = presence?.fallbackPollMs ?? 15_000;
  const batchMs = presence?.batchMs ?? 10;
  /** A record from a peer that wakes this process, first found by a poll this long after it was written: its wake-up was lost. */
  const suspectAfterMs = Math.min(2_000, fallbackPollMs / 2);
  /** A presence record older than this belongs to a process that is gone. */
  const presenceStaleMs = presenceEveryMs * 2.5;
  /** A legacy writer is idle as often as it is gone: its records are the only sign of it, so it is kept long. */
  const legacyStaleMs = 10 * 60_000;
  const local = createEventBus();
  const pk = keys.workspaceEvents;
  /**
   * Sort keys already handled, with their time, kept while they are inside the re-read window. This
   * process's own writes are added as they start, so reading them back costs no delivery and does
   * not count as traffic from other processes.
   */
  const seen = new Map<string, number>();
  let subscribers = 0;
  let startedAt = 0;

  let initialized = false;
  let newest = 0;
  let newestKey = "";
  let advancedAt = 0;
  /** Everything up to this key has been read with no window left to re-read. Only moves forward. */
  let closedThrough = "";
  let sweptAt = Number.NEGATIVE_INFINITY;
  let delay = pollMs.min;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling: Promise<void> | undefined;
  let running = false;
  let failing = false;
  /** Reads (polls and wake-up fetches) run one at a time, so records are delivered in the order they are read. */
  let reads: Promise<unknown> = Promise.resolve();
  let readers = 0;
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    // With nothing ahead, start now: the first poll must read its baseline before anything published after start().
    const next = readers === 0 ? fn() : reads.then(fn, fn);
    readers++;
    reads = next.catch(() => undefined).finally(() => readers--);
    return next;
  };

  const peers = new Map<string, Peer>();
  const alone = () => presence !== undefined && peers.size === 0;
  /** Every peer can wake this process, and none seems to be failing to: polling is only a fallback. */
  const wakeCovered = () => {
    if (!presence?.url || peers.size === 0) return false;
    for (const peer of peers.values()) if (peer.legacy || !peer.wakes || peer.v < PROTOCOL || peer.suspect) return false;
    return true;
  };
  /** Every peer reads batched records. */
  const batchable = () => {
    for (const peer of peers.values()) if (peer.legacy || peer.v < PROTOCOL) return false;
    return true;
  };

  const floor = () => Math.max(0, newest - lookbackMs);

  /** Delivers a record read by a poll or a wake-up fetch, once. Returns whether it was new. */
  function deliverRecord(sk: string, record: SharedRecord, via: "poll" | "wake"): boolean {
    if (seen.has(sk)) return false;
    const time = idTime(sk);
    seen.set(sk, time);
    if (record.host === hostId) return false;
    if (presence) {
      const peer = peers.get(record.host);
      if (!peer) {
        // Either a process that announced itself since the last discovery, or one from before presence;
        // the next discovery tells them apart. A wake-up sender is never one from before presence.
        if (via === "poll" && record.v === undefined && time > now() - ttlMs) {
          candidates.set(record.host, Math.max(candidates.get(record.host) ?? 0, time));
          void discover();
        }
      } else if (peer.legacy) {
        peer.at = Math.max(peer.at, time);
        noteLegacy(peer);
      } else if (via === "poll" && presence.url && peer.wakes && !peer.suspect && now() - time > suspectAfterMs) {
        peer.suspect = true;
        log("events", "wake-ups from another server process are not arriving; polling for its events instead", { host: record.host });
      }
    }
    const events = record.events ?? (record.event ? [record.event] : []);
    for (const event of events) local.deliver(event);
    return events.length > 0;
  }

  async function poll(): Promise<boolean> {
    if (!initialized) {
      const last = (await docs.query<SharedRecord>(pk, { reverse: true, limit: 1 })).items[0];
      initialized = true;
      if (last) {
        // Start after the stored high-water mark so clock skew cannot replay history.
        newestKey = last.sk;
        closedThrough = last.sk;
        newest = idTime(last.sk);
      }
    }
    const started = now();
    const sweep = started - sweptAt >= sweepMs;
    const windowStart = keys.workspaceEvent(`evt_${idTimePart(floor())}`);
    let from: string;
    if (sweep) from = closedThrough >= windowStart ? closedThrough + "#" : windowStart;
    else from = newestKey ? newestKey + "#" : windowStart;
    let found = false;
    let cursor: string | undefined;
    do {
      const page = await docs.query<SharedRecord>(pk, { from, limit: 200, ...(cursor ? { cursor } : {}) });
      for (const doc of page.items) {
        // Own writes move the tail on too, so later polls do not read them again.
        if (doc.sk > newestKey) {
          newestKey = doc.sk;
          newest = idTime(doc.sk);
          advancedAt = now();
        }
        if (deliverRecord(doc.sk, doc.data, "poll")) found = true;
      }
      cursor = page.cursor;
    } while (cursor && running);
    if (sweep) {
      sweptAt = started;
      // Once the window has aged out, this sweep (which started after that) was the last overlapping scan:
      // a delayed write could have landed since the one before. Later reads start after the newest key.
      if (started - Math.max(newest, advancedAt) > lookbackMs && newestKey > closedThrough) closedThrough = newestKey;
      const keep = floor();
      for (const [sk, time] of seen) if (time < keep || sk <= closedThrough) seen.delete(sk);
    }
    return found;
  }

  function schedule(ms: number) {
    if (!running) return;
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
    timer.unref?.();
  }

  function tick() {
    timer = undefined;
    // Alone, nobody else writes for this process to read; discovery starts polling again when a peer appears.
    if (polling || !running || alone()) return;
    polling = exclusive(poll).then(
      (found) => {
        if (failing) log("events", "reading shared events works again");
        failing = false;
        if (wakeCovered()) delay = fallbackPollMs;
        else delay = found ? pollMs.min : Math.min(subscribers ? pollMs.max : unwatchedPollMs, delay * 2);
      },
      (error: unknown) => {
        if (!failing) log("events", "could not read shared events; retrying", { error: error instanceof Error ? error.message : String(error) });
        failing = true;
        delay = pollMs.max;
      },
    ).finally(() => {
      polling = undefined;
      schedule(delay);
    });
  }

  // ---- Writing ----

  type Outgoing = { events: WorkspaceEvent[]; batched: boolean };
  const queued: Outgoing[] = [];
  let batch: WorkspaceEvent[] | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let writing = 0;
  let dropped = 0;
  const idle: (() => void)[] = [];

  function enqueue(item: Outgoing) {
    if (queued.length >= maxQueued) {
      if (!dropped) log("events", "too many events are waiting to be shared with other server processes; dropping the oldest", { queued: queued.length });
      queued.shift();
      dropped++;
    }
    queued.push(item);
    pump();
  }

  function flushBatch() {
    clearTimeout(batchTimer);
    batchTimer = undefined;
    const events = batch;
    batch = undefined;
    if (events?.length) enqueue({ events, batched: true });
  }

  /** Starts queued writes up to the concurrency limit. Ids are taken as each write starts, so they follow publish order. */
  function pump() {
    while (writing < maxWrites && queued.length) {
      const { events, batched } = queued.shift()!;
      writing++;
      const at = now();
      const sk = keys.workspaceEvent(newId("evt", at));
      seen.set(sk, at);
      const record: SharedRecord = {
        host: hostId,
        ...(presence ? { v: PROTOCOL } : {}),
        ...(batched ? { events } : { event: events[0]! }),
      };
      void docs
        .put<SharedRecord>(pk, sk, record, { expiresAt: at + ttlMs })
        .then(() => { if (presence) wakePeers(sk); })
        .catch((error: unknown) => {
          log("events", "could not share an event with other server processes", { type: events[0]?.type, count: events.length, error: error instanceof Error ? error.message : String(error) });
        })
        .finally(() => {
          writing--;
          pump();
          if (writing || queued.length || batch) return;
          if (dropped) {
            log("events", "sharing events with other server processes caught up", { dropped });
            dropped = 0;
          }
          for (const resolve of idle.splice(0)) resolve();
        });
    }
  }

  // ---- Wake-ups ----

  function wakePeers(sk: string) {
    if (!presence?.sendWake) return;
    for (const peer of peers.values()) {
      if (!peer.url || peer.legacy || peer.v < PROTOCOL) continue;
      // A peer that cannot be reached would otherwise collect keys without end; its polls find what is dropped.
      if (peer.pending.length >= MAX_WAKE_KEYS * 4) peer.pending.shift();
      peer.pending.push(sk);
      sendWakes(peer);
    }
  }

  /** One wake-up in flight per peer, so a peer gets them in write order; keys written meanwhile go in the next. */
  function sendWakes(peer: Peer) {
    const send = presence?.sendWake;
    if (!send || !peer.url || peer.sending || !running) return;
    const keysToSend = peer.pending.splice(0, MAX_WAKE_KEYS);
    if (!keysToSend.length && !helloDue.has(peer.host)) return;
    helloDue.delete(peer.host);
    peer.sending = true;
    const url = peer.url;
    void send(url, { from: hostId, keys: keysToSend }).then(
      (ok) => ok,
      () => false,
    ).then((ok) => {
      if (ok) {
        if (peer.failures >= 2) log("events", "waking another server process works again", { host: peer.host });
        peer.failures = 0;
      } else if (++peer.failures === 2) {
        log("events", "could not wake another server process; it will find these events by polling", { host: peer.host });
      }
    }).finally(() => {
      peer.sending = false;
      if (peer.pending.length && peers.get(peer.host) === peer) sendWakes(peer);
    });
  }

  /** Peers to greet with an empty wake-up, so they start writing for this process at once instead of at their next discovery. */
  const helloDue = new Set<string>();

  async function fetchWoken(keysToRead: string[]) {
    // Keys up to closedThrough were read by a poll and may have left `seen`: a wake-up that late is stale.
    const fresh = [...new Set(keysToRead)].filter((sk) => sk > closedThrough && !seen.has(sk)).sort();
    if (!fresh.length) return;
    const docsRead = await Promise.all(fresh.map((sk) => docs.get<SharedRecord>(pk, sk).catch(() => null)));
    for (let i = 0; i < fresh.length; i++) {
      const doc = docsRead[i];
      // Missing: expired, or the read failed; a poll finds it if it is still there.
      if (doc) deliverRecord(fresh[i]!, doc.data, "wake");
    }
  }

  // ---- Presence ----

  let presenceTimer: ReturnType<typeof setTimeout> | undefined;
  let writtenAt = Number.NEGATIVE_INFINITY;
  let discovering: Promise<void> | undefined;
  let discoverAgain = false;

  /** Hosts whose records turned up with no presence record known for them, with their newest record's time. */
  const candidates = new Map<string, number>();
  /** The record time each legacy note this process wrote carries. */
  const noted = new Map<string, number>();

  function addLegacy(host: string, time: number, fromNote = false) {
    const peer: Peer = { host, v: 1, wakes: false, at: time, legacy: true, suspect: false, sending: false, pending: [], failures: 0 };
    peers.set(host, peer);
    log("events", "another server process shares events without announcing itself (an older version); writing every event for it", { host });
    if (!fromNote) noteLegacy(peer);
  }

  /** Shares (and once a minute refreshes) what this process saw of a legacy writer. */
  function noteLegacy(peer: Peer) {
    const last = noted.get(peer.host);
    if (last !== undefined && peer.at - last < 60_000) return;
    noted.set(peer.host, peer.at);
    const note: LegacyNote = { host: peer.host, at: peer.at, legacy: true };
    void docs.put(keys.workspacePeers, keys.workspaceLegacyPeer(peer.host), note, { expiresAt: peer.at + legacyStaleMs }).catch((error: unknown) => {
      noted.delete(peer.host);
      log("events", "could not tell other server processes about an older one", { host: peer.host, error: error instanceof Error ? error.message : String(error) });
    });
  }

  /** The first peer appeared: start tailing from shortly before, so what it wrote while this process did not know it still arrives. */
  function joined() {
    const from = Math.max(startedAt, now() - discoverMs - lookbackMs);
    initialized = true;
    newest = from;
    newestKey = keys.workspaceEvent(`evt_${idTimePart(from)}`);
    closedThrough = newestKey;
    advancedAt = now();
    sweptAt = Number.NEGATIVE_INFINITY;
    delay = pollMs.min;
    if (!polling) schedule(0);
  }

  async function writePresence() {
    const at = now();
    const record: PresenceRecord = { host: hostId, at, v: PROTOCOL, wakes: Boolean(presence?.sendWake), ...(presence?.url ? { url: presence.url } : {}) };
    await docs.put(keys.workspacePeers, keys.workspacePeer(hostId), record, { expiresAt: at + presenceEveryMs * 3 });
    writtenAt = at;
  }

  async function readPeers() {
    const found = new Map<string, PresenceRecord>();
    const notes = new Map<string, number>();
    let cursor: string | undefined;
    do {
      const page = await docs.query<PresenceRecord | LegacyNote>(keys.workspacePeers, { limit: 200, ...(cursor ? { cursor } : {}) });
      for (const doc of page.items) {
        const record = doc.data;
        if (record.host === hostId || typeof record.at !== "number") continue;
        if ("legacy" in record) {
          if (record.at >= now() - legacyStaleMs) notes.set(record.host, record.at);
        } else if (record.at >= now() - presenceStaleMs) {
          found.set(record.host, record);
        }
      }
      cursor = page.cursor;
    } while (cursor);
    const wasAlone = alone();
    // While alone nothing is tailed, so look at the newest record for writers that announce nothing.
    if (wasAlone) {
      const last = (await docs.query<SharedRecord>(pk, { reverse: true, limit: 1 })).items[0];
      if (last && last.data.host !== hostId && last.data.v === undefined && idTime(last.sk) > now() - ttlMs) {
        candidates.set(last.data.host, Math.max(candidates.get(last.data.host) ?? 0, idTime(last.sk)));
      }
    }
    for (const [host, record] of found) {
      const known = peers.get(host);
      if (known && !known.legacy) {
        known.at = record.at;
        known.v = record.v;
        known.wakes = record.wakes;
        if (known.url !== record.url) {
          known.url = record.url;
          known.failures = 0;
        }
        continue;
      }
      peers.set(host, { host, v: record.v, wakes: record.wakes, at: record.at, legacy: false, suspect: false, sending: false, pending: [], failures: 0, ...(record.url ? { url: record.url } : {}) });
      if (!known) helloDue.add(host);
    }
    for (const [host, peer] of peers) {
      if (found.has(host)) continue;
      if (!peer.legacy || peer.at < now() - legacyStaleMs) peers.delete(host);
    }
    for (const [host, at] of notes) {
      if (found.has(host)) continue;
      const known = peers.get(host);
      if (known) known.at = Math.max(known.at, at);
      else addLegacy(host, at, true);
    }
    for (const [host, time] of candidates) {
      if (found.has(host)) continue;
      const known = peers.get(host);
      if (known) known.at = Math.max(known.at, time);
      else addLegacy(host, time);
    }
    candidates.clear();
    if (wasAlone && !alone()) joined();
    for (const host of helloDue) {
      const peer = peers.get(host);
      if (peer) sendWakes(peer);
      else helloDue.delete(host);
    }
  }

  /** Reads the peers now, or once more after the read in progress. */
  function discover(): Promise<void> {
    if (discovering) {
      discoverAgain = true;
      return discovering;
    }
    discovering = (async () => {
      try {
        do {
          discoverAgain = false;
          await readPeers();
        } while (discoverAgain && running);
      } catch (error) {
        log("events", "could not read which server processes share events; retrying", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        discovering = undefined;
      }
    })();
    return discovering;
  }

  function presenceTick() {
    presenceTimer = undefined;
    if (!running) return;
    const write = now() - writtenAt >= presenceEveryMs ? writePresence() : Promise.resolve();
    void write
      .catch((error: unknown) => log("events", "could not announce this server process to the others; retrying", { error: error instanceof Error ? error.message : String(error) }))
      .then(() => discover())
      .finally(() => {
        if (!running) return;
        presenceTimer = setTimeout(presenceTick, Math.min(discoverMs, presenceEveryMs));
        presenceTimer.unref?.();
      });
  }

  return {
    subscribe(listener) {
      const unsubscribe = local.subscribe(listener);
      subscribers++;
      // Polling may have backed off far while nobody listened; the first listener gets the usual latency.
      if (subscribers === 1 && delay > pollMs.max && !wakeCovered()) {
        delay = pollMs.min;
        if (!polling) schedule(delay);
      }
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        subscribers--;
        unsubscribe();
      };
    },
    publish(event) {
      local.deliver(event);
      if (!running) return;
      // Nobody else to tell.
      if (alone()) return;
      if (presence && batchable()) {
        (batch ??= []).push(event);
        if (batch.length >= 100) flushBatch();
        else if (!batchTimer) {
          batchTimer = setTimeout(flushBatch, batchMs);
          batchTimer.unref?.();
        }
        return;
      }
      // Publishing does not speed up polling: on one replica there is nobody to hear from, and other
      // processes' replies speed it up themselves once the first is read.
      enqueue({ events: [event], batched: false });
    },
    receiveWake(wake) {
      if (!running || !presence || wake.from === hostId) return;
      const peer = peers.get(wake.from);
      if (!peer || peer.legacy) void discover();
      else if (peer.suspect) {
        peer.suspect = false;
        log("events", "wake-ups from another server process arrive again", { host: wake.from });
      }
      if (wake.keys.length) {
        void exclusive(() => fetchWoken(wake.keys)).catch((error: unknown) => {
          log("events", "could not read events another server process announced; polling finds them", { error: error instanceof Error ? error.message : String(error) });
        });
      }
    },
    start() {
      if (running) return;
      running = true;
      startedAt = now();
      if (presence) {
        // Announce first, then look around; the first discovery greets every peer found.
        presenceTick();
        return;
      }
      // Poll now rather than on a timer, so the baseline is read as of start.
      tick();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      timer = undefined;
      clearTimeout(presenceTimer);
      presenceTimer = undefined;
      flushBatch();
      await polling;
      await discovering;
      await reads;
      if (writing || queued.length) await new Promise<void>((resolve) => idle.push(resolve));
      // Best effort: peers otherwise notice this process is gone when its record goes stale.
      if (presence) await docs.delete(keys.workspacePeers, keys.workspacePeer(hostId)).catch(() => undefined);
    },
  };
}
