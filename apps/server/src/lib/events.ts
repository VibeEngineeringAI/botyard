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

export interface SharedEventBusOptions {
  docs: DocumentStore;
  /** Tags this process's records so it can skip them when tailing. */
  hostId: string;
  now: () => number;
  log: (scope: string, message: string, extra?: Record<string, unknown>) => void;
  /** Poll interval while events are flowing, and the most it backs off to when idle. */
  pollMs?: { min: number; max: number };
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
  /** Writes allowed to wait; past this the oldest waiting one is dropped (other processes miss that event). */
  maxQueuedWrites?: number;
}

export interface SharedEventBus extends EventBus {
  start(): void;
  /** Stops tailing and waits for in-flight and queued writes and the current poll. */
  stop(): Promise<void>;
}

type SharedRecord = { host: string; event: WorkspaceEvent };

/**
 * An event bus shared by every server process on one DocumentStore.
 * `publish` delivers locally at once and appends the event to the
 * `workspace-events` partition; each process tails that partition with
 * sort-key range queries and delivers what other processes published.
 * A failed write is logged and only costs other processes that event.
 */
export function createSharedEventBus(options: SharedEventBusOptions): SharedEventBus {
  const { docs, hostId, now, log } = options;
  const pollMs = options.pollMs ?? { min: 100, max: 1000 };
  const ttlMs = options.ttlMs ?? 120_000;
  const lookbackMs = options.lookbackMs ?? 5_000;
  const sweepMs = options.sweepMs ?? 1_000;
  const maxWrites = options.maxConcurrentWrites ?? 16;
  const maxQueued = options.maxQueuedWrites ?? 1_000;
  const local = createEventBus();
  const pk = keys.workspaceEvents;
  /** Sort keys already handled, with their time, kept while they are inside the re-read window. */
  const seen = new Map<string, number>();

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

  const floor = () => Math.max(0, newest - lookbackMs);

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
        if (seen.has(doc.sk)) continue;
        const time = idTime(doc.sk);
        seen.set(doc.sk, time);
        if (doc.sk > newestKey) {
          newestKey = doc.sk;
          newest = time;
          advancedAt = now();
        }
        found = true;
        if (doc.data.host !== hostId) local.deliver(doc.data.event);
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
    if (polling || !running) return;
    polling = poll().then(
      (found) => {
        if (failing) log("events", "reading shared events works again");
        failing = false;
        delay = found ? pollMs.min : Math.min(pollMs.max, delay * 2);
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

  const queued: WorkspaceEvent[] = [];
  let writing = 0;
  let dropped = 0;
  const idle: (() => void)[] = [];

  /** Starts queued writes up to the concurrency limit. Ids are taken as each write starts, so they follow publish order. */
  function pump() {
    while (writing < maxWrites && queued.length) {
      const event = queued.shift()!;
      writing++;
      const at = now();
      void docs
        .put<SharedRecord>(pk, keys.workspaceEvent(newId("evt", at)), { host: hostId, event }, { expiresAt: at + ttlMs })
        .catch((error: unknown) => {
          log("events", "could not share an event with other server processes", { type: event.type, error: error instanceof Error ? error.message : String(error) });
        })
        .finally(() => {
          writing--;
          pump();
          if (writing || queued.length) return;
          if (dropped) {
            log("events", "sharing events with other server processes caught up", { dropped });
            dropped = 0;
          }
          for (const resolve of idle.splice(0)) resolve();
        });
    }
  }

  return {
    subscribe: local.subscribe,
    publish(event) {
      local.deliver(event);
      if (!running) return;
      if (queued.length >= maxQueued) {
        if (!dropped) log("events", "too many events are waiting to be shared with other server processes; dropping the oldest", { queued: queued.length });
        queued.shift();
        dropped++;
      }
      queued.push(event);
      pump();
      // Activity here usually means replies elsewhere soon; stop backing off.
      if (delay > pollMs.min) {
        delay = pollMs.min;
        if (!polling) schedule(delay);
      }
    },
    start() {
      if (running) return;
      running = true;
      // Poll now rather than on a timer, so the baseline is read as of start.
      tick();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      timer = undefined;
      await polling;
      if (writing || queued.length) await new Promise<void>((resolve) => idle.push(resolve));
    },
  };
}
