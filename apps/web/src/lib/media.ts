import { useSyncExternalStore } from "react";

/** Matches the CSS breakpoints in styles.css (`shell` = 900px, `wide` = 1240px). */
export const BREAKPOINTS = { shell: "(min-width: 900px)", wide: "(min-width: 1240px)" } as const;

/**
 * One MediaQueryList per query string, and while anyone listens one `change` listener on it that
 * tells every subscriber: 512 swipe rows asking the same two questions add two listeners to the
 * browser, not 1,024, and a re-render never calls matchMedia again. The listener goes when the
 * last subscriber does.
 */
interface Listened {
  list: MediaQueryList;
  subscribers: Set<() => void>;
  onChange: () => void;
}

const listened = new Map<string, Listened>();
/**
 * Lists asked for before anyone subscribed (a first render). Kept with the matchMedia that made
 * them, so a different matchMedia (tests stub it) is asked afresh rather than read from a stale list.
 */
const made = new Map<string, { by: typeof matchMedia; list: MediaQueryList }>();

function listFor(query: string): MediaQueryList {
  const cached = made.get(query);
  if (cached && cached.by === matchMedia) return cached.list;
  const list = matchMedia(query);
  made.set(query, { by: matchMedia, list });
  return list;
}

// Bound once per query string, so useSyncExternalStore gets the same functions on every render
// and does not resubscribe.
const subscribes = new Map<string, (cb: () => void) => () => void>();
const snapshots = new Map<string, () => boolean>();

function subscribeTo(query: string): (cb: () => void) => () => void {
  let subscribe = subscribes.get(query);
  if (subscribe) return subscribe;
  subscribe = (cb) => {
    if (typeof matchMedia !== "function") return () => {};
    let entry = listened.get(query);
    if (!entry) {
      const subscribers = new Set<() => void>();
      const created: Listened = {
        list: listFor(query),
        subscribers,
        onChange: () => {
          for (const s of [...subscribers]) s();
        },
      };
      created.list.addEventListener("change", created.onChange);
      listened.set(query, created);
      entry = created;
    }
    const current = entry;
    current.subscribers.add(cb);
    return () => {
      current.subscribers.delete(cb);
      if (current.subscribers.size > 0 || listened.get(query) !== current) return;
      current.list.removeEventListener("change", current.onChange);
      listened.delete(query);
      made.delete(query);
    };
  };
  subscribes.set(query, subscribe);
  return subscribe;
}

function snapshotOf(query: string): () => boolean {
  let snapshot = snapshots.get(query);
  if (snapshot) return snapshot;
  snapshot = () => {
    if (typeof matchMedia !== "function") return true;
    return (listened.get(query)?.list ?? listFor(query)).matches;
  };
  snapshots.set(query, snapshot);
  return snapshot;
}

export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(subscribeTo(query), snapshotOf(query), () => true);
}

/** Queries with a live `change` listener and how many components it serves, for tests. */
export function listenedMediaQueries(): { query: string; subscribers: number }[] {
  return [...listened].map(([query, entry]) => ({ query, subscribers: entry.subscribers.size }));
}
