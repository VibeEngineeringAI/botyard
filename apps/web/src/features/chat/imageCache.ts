/**
 * In-memory cache of the computer images shown inline in chats, so returning
 * to a chat does not download every picture again. The server sends them
 * `private, no-store`, so the browser cache never helps.
 *
 * - Scoped to one server, session and signed-in person: when any of those
 *   changes, or the session ends, everything is dropped and in-flight
 *   downloads are cancelled, so one account never sees another's images.
 * - Bounded by entry count and total bytes, least recently used first. An
 *   image on screen holds its object URL; it is revoked only once it is both
 *   evicted and no longer shown.
 * - Only answers that will not change are kept: a picture, or "gone" (404,
 *   403, 410, not a PNG). A server or network hiccup is not kept, so the next
 *   attempt asks again.
 * - Several components showing the same image share one download.
 */
import { authedFetch } from "../../lib/api.ts";
import { apiUrl, getSessionToken } from "../../lib/connection.ts";
import { onSignedOut } from "../../lib/session.ts";

export type ImageResult =
  | { status: "ready"; url: string }
  /** Will not load however often it is asked for. */
  | { status: "gone" }
  /** May load if asked again later. */
  | { status: "failed" };

type Entry = { status: "ready"; url: string; size: number; refs: number; evicted: boolean } | { status: "gone"; size: 0 };

export const LIMITS = { entries: 64, bytes: 32 * 1024 * 1024 };

let scope = "";
let entries = new Map<string, Entry>();
let inflight = new Map<string, Promise<ImageResult>>();
let scopeAbort = new AbortController();
let bytes = 0;

/** The server, session and person the cache currently belongs to. Nothing secret is logged or sent anywhere. */
export function imageScope(userId: string): string {
  return JSON.stringify([apiUrl(""), getSessionToken() ?? "", userId]);
}

export function clearImageCache(): void {
  scopeAbort.abort();
  scopeAbort = new AbortController();
  for (const entry of entries.values()) if (entry.status === "ready") release(entry);
  entries = new Map();
  inflight = new Map();
  bytes = 0;
  scope = "";
}

onSignedOut(() => clearImageCache());

function enterScope(next: string): void {
  if (next !== scope) {
    clearImageCache();
    scope = next;
  }
}

function release(entry: Extract<Entry, { status: "ready" }>): void {
  entry.evicted = true;
  if (entry.refs === 0) URL.revokeObjectURL(entry.url);
}

function touch(key: string, entry: Entry): void {
  entries.delete(key);
  entries.set(key, entry);
}

/** Drops least recently used entries until `incoming` more bytes and one more entry (if any) fit. */
function evict(incoming?: number): void {
  const extra = incoming === undefined ? 0 : 1;
  for (const [key, entry] of entries) {
    if (entries.size + extra <= LIMITS.entries && bytes + (incoming ?? 0) <= LIMITS.bytes) return;
    // Pictures on screen stay until they are scrolled away from or unmounted.
    if (entry.status === "ready" && entry.refs > 0) continue;
    entries.delete(key);
    bytes -= entry.size;
    if (entry.status === "ready") release(entry);
  }
}

/**
 * The cached answer for an image, or undefined when it must be fetched. A
 * ready picture is held until the returned `drop` is called.
 */
export function cachedImage(scopeKey: string, key: string): { result: ImageResult; drop: () => void } | undefined {
  enterScope(scopeKey);
  const entry = entries.get(key);
  if (!entry) return undefined;
  touch(key, entry);
  if (entry.status === "gone") return { result: { status: "gone" }, drop: () => {} };
  entry.refs++;
  let dropped = false;
  return {
    result: { status: "ready", url: entry.url },
    drop: () => {
      if (dropped) return;
      dropped = true;
      entry.refs--;
      if (entry.evicted && entry.refs === 0) URL.revokeObjectURL(entry.url);
      else evict();
    },
  };
}

/**
 * The download itself holds a new picture until the next task, by which time
 * every caller waiting on it has taken its own hold (see `cachedImage`).
 * Without that, another download finishing in between could evict and revoke
 * it first. Letting go then evicts it if it is over the limits and unused.
 */
function remember(key: string, entry: Entry): ImageResult {
  evict(entry.size);
  entries.set(key, entry);
  bytes += entry.size;
  if (entry.status !== "ready") return { status: "gone" };
  entry.refs++;
  setTimeout(() => {
    entry.refs--;
    if (entry.evicted && entry.refs === 0) URL.revokeObjectURL(entry.url);
    else evict();
  }, 0);
  return { status: "ready", url: entry.url };
}

/** Status codes that mean the image (or shared file) will never load for this person. */
export function isPermanent(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status);
}

/** Downloads an image (once, however many ask) and caches the outcome when it is final. */
export function fetchImage(scopeKey: string, key: string, path: string): Promise<ImageResult> {
  enterScope(scopeKey);
  const pending = inflight.get(key);
  if (pending) return pending;
  const signal = scopeAbort.signal;
  const mine = inflight;
  const done = (async (): Promise<ImageResult> => {
    let response: Response;
    let blob: Blob | undefined;
    try {
      response = await authedFetch(apiUrl(path), { signal, redirect: "error" });
      if (response.ok) blob = await response.blob();
    } catch {
      return { status: "failed" };
    }
    if (signal.aborted) return { status: "failed" };
    if (!response.ok) {
      if (!isPermanent(response.status)) return { status: "failed" };
      return remember(key, { status: "gone", size: 0 });
    }
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (!blob || (mediaType !== "image/png" && mediaType !== "image/jpeg")) return remember(key, { status: "gone", size: 0 });
    return remember(key, { status: "ready", url: URL.createObjectURL(blob), size: blob.size, refs: 0, evicted: false });
  })().finally(() => {
    if (mine.get(key) === done) mine.delete(key);
  });
  inflight.set(key, done);
  return done;
}
