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

  /**
   * The newest record when this process started. It and everything before it
   * is history: marked seen, never delivered. Using a key rather than this
   * process's clock keeps "no replay on startup" correct under clock skew.
   */
  let baseline: string | null | undefined;
  let newest = 0;
  let delay = pollMs.min;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polling: Promise<void> | undefined;
  let running = false;
  let failing = false;

  const floor = () => Math.max(0, newest - lookbackMs);

  async function poll(): Promise<boolean> {
    if (baseline === undefined) {
      const last = (await docs.query<SharedRecord>(pk, { reverse: true, limit: 1 })).items[0];
      baseline = last?.sk ?? null;
      if (last) newest = idTime(last.sk);
    }
    let found = false;
    let cursor: string | undefined;
    const from = keys.workspaceEvent(`evt_${idTimePart(floor())}`);
    do {
      const page = await docs.query<SharedRecord>(pk, { from, limit: 200, ...(cursor ? { cursor } : {}) });
      for (const doc of page.items) {
        if (seen.has(doc.sk)) continue;
        const time = idTime(doc.sk);
        seen.set(doc.sk, time);
        newest = Math.max(newest, time);
        if (baseline !== null && doc.sk <= baseline) continue;
        found = true;
        if (doc.data.host !== hostId) local.deliver(doc.data.event);
      }
      cursor = page.cursor;
    } while (cursor && running);
    const keep = floor();
    for (const [sk, time] of seen) if (time < keep) seen.delete(sk);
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
