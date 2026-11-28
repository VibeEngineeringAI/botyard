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
   * How far behind the newest record seen each poll looks again. Ids carry the
   * publisher's clock and a record becomes visible only when its write lands,
   * so a record can appear behind one already seen; re-reading this window
   * (and skipping ids already seen) catches it.
   */
  lookbackMs?: number;
}

export interface SharedEventBus extends EventBus {
  start(): void;
  /** Stops tailing and waits for in-flight writes and the current poll. */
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
  const local = createEventBus();
  const pk = keys.workspaceEvents;
  const pending = new Set<Promise<unknown>>();
  /** Sort keys already handled, with their time, kept while they are inside the re-read window. */
  const seen = new Map<string, number>();

  let initialized = false;
  let newest = 0;
  let newestKey = "";
  let advancedAt = 0;
  let closedThrough = "";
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
    let found = false;
    let cursor: string | undefined;
    const windowStart = keys.workspaceEvent(`evt_${idTimePart(floor())}`);
    const from = closedThrough >= windowStart ? closedThrough + "#" : windowStart;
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
    // Finish one overlapping scan after the window ages out. A delayed write
    // could have landed since the preceding scan. Keep this bound monotonic.
    if (started - Math.max(newest, advancedAt) > lookbackMs) closedThrough = newestKey;
    const keep = floor();
    for (const [sk, time] of seen) if (time < keep || sk <= closedThrough) seen.delete(sk);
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

  return {
    subscribe: local.subscribe,
    publish(event) {
      local.deliver(event);
      if (!running) return;
      const at = now();
      const write = docs
        .put<SharedRecord>(pk, keys.workspaceEvent(newId("evt", at)), { host: hostId, event }, { expiresAt: at + ttlMs })
        .catch((error: unknown) => {
          log("events", "could not share an event with other server processes", { type: event.type, error: error instanceof Error ? error.message : String(error) });
        });
      pending.add(write);
      void write.finally(() => pending.delete(write));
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
      await Promise.allSettled([...pending]);
    },
  };
}
