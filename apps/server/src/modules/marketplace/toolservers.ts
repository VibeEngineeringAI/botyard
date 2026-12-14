/**
 * Tool servers (MCP over HTTP) from remote registries, or added from a chat, are
 * reached from the server's own network, so their addresses must be public and use https. An
 * admin can open hosts or ranges with BOTYARD_MCP_ALLOW (the syntax of
 * BOTYARD_COMPUTER_NET_ALLOW), plain http included. Built-in items ship with
 * the server and are not checked.
 *
 * The URL is checked when a registry is read and when an item is installed; the
 * addresses its name resolves to are checked again each time it is handed to a
 * bot (results kept for 30 seconds, as long as a lookup is). Every request to a remote tool server
 * goes through `toolServerFetch`, which resolves the name once, checks the
 * address and connects to exactly that address, so a name that changes its
 * answer between the check and the connection gets nowhere.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import type { ToolSet } from "ai";
import type { EventBus, MarketplaceItem } from "@botyard/core";
import { createNetPolicy, localAddresses, parseNetAllow, type NetPolicy } from "../coordinator/netfilter.ts";
import { BUILTIN_SOURCE } from "./catalog.ts";

export type Resolve = (host: string) => Promise<string[]>;
type Item = Pick<MarketplaceItem, "source" | "mcp">;

const systemResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);
const rule = "tool servers from a registry or added in chat must be on the public internet";
const allowHint = " An admin can allow other addresses with BOTYARD_MCP_ALLOW.";
const DEFAULT_DNS_CACHE_MS = 30_000;
const DEFAULT_MAX_DNS_CACHE = 256;
const MAX_SHARED_GUARDS = 16;

export interface ToolServerGuardOptions {
  /** BOTYARD_MCP_ALLOW. */
  allow?: string | undefined;
  /** Addresses that are this server. Default: this machine's interface addresses. */
  selfAddresses?: string[];
  resolve?: Resolve;
  now: () => number;
  /** How long a name's resolved addresses are trusted. */
  cacheMs: number;
  /** Maximum cached DNS entries (LRU). Default: 256. */
  maxCacheEntries?: number;
}

export class ToolServerGuard {
  private readonly policy: NetPolicy;
  private readonly hosts: Set<string>;
  private readonly resolve: Resolve;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly maxCacheEntries: number;
  private readonly resolved = new Map<string, { at: number; addresses: Promise<string[]> }>();

  constructor(options: ToolServerGuardOptions) {
    const allow = parseNetAllow(options.allow, "BOTYARD_MCP_ALLOW");
    this.policy = createNetPolicy({ ...allow, selfAddresses: options.selfAddresses ?? localAddresses() });
    this.hosts = new Set(allow.allowHosts.map(hostKey));
    this.resolve = options.resolve ?? systemResolve;
    this.now = options.now;
    this.cacheMs = options.cacheMs;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_DNS_CACHE;
  }

  /** Number of hosts currently cached in the bounded DNS LRU. */
  get cachedHosts(): number {
    return this.resolved.size;
  }

  private resolveCached(host: string): Promise<string[]> {
    if (this.cacheMs <= 0 || this.maxCacheEntries <= 0) return this.resolve(host);
    const now = this.now();
    const cached = this.resolved.get(host);
    if (cached && now - cached.at < this.cacheMs) {
      // Touch entry for LRU order.
      this.resolved.delete(host);
      this.resolved.set(host, cached);
      return cached.addresses;
    }
    if (cached) this.resolved.delete(host);
    while (this.resolved.size >= this.maxCacheEntries) {
      this.resolved.delete(this.resolved.keys().next().value!);
    }
    const addresses = this.resolve(host);
    const entry = { at: now, addresses };
    this.resolved.set(host, entry);
    // Do not pin transient DNS failures in the cache.
    void addresses.catch(() => {
      if (this.resolved.get(host) === entry) this.resolved.delete(host);
    });
    return addresses;
  }

  /** Why the item's tool server may not be used, judged from its URL alone; null when it may. */
  urlProblem(item: Item): string | null {
    if (!checked(item)) return null;
    const url = URL.parse(item.mcp.url);
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return "A tool server's address must be an https URL.";
    const host = hostKey(url.hostname);
    if (this.hosts.has(host) || (isIP(host) && this.policy.allowed(host))) return null;
    if (url.protocol !== "https:") return `The tool server's address uses plain http; ${rule} and use https.${allowHint}`;
    if (isIP(host)) {
      const reason = this.policy.check(host);
      return reason ? `The tool server's address is ${reason}; ${rule}.${allowHint}` : null;
    }
    if (host === "localhost" || host.endsWith(".localhost")) return `The tool server's address is this server; ${rule}.${allowHint}`;
    return null;
  }

  /** The same, and the addresses the server's name resolves to now. */
  async problem(item: Item): Promise<string | null> {
    const fixed = this.urlProblem(item);
    if (fixed || !checked(item)) return fixed;
    const host = hostKey(new URL(item.mcp.url).hostname);
    if (isIP(host) || this.hosts.has(host)) return null;
    try {
      const addresses = await this.resolveCached(host);
      const inside = addresses.map((address) => this.policy.check(address)).find((reason) => reason !== null);
      return inside ? `The tool server's name points to ${inside}; ${rule}.${allowHint}` : null;
    } catch {
      // A name that does not resolve cannot be connected to either.
      return null;
    }
  }

  /** The one address a connection to `hostname` may use; throws why there is none. */
  async addressFor(hostname: string): Promise<string> {
    const host = hostKey(hostname);
    const addresses = isIP(host) ? [host] : await this.resolveCached(host);
    if (!addresses.length) throw new ToolServerRefused(`The tool server's name ${host} has no address.`);
    if (this.hosts.has(host)) return addresses[0]!;
    for (const address of addresses) {
      const reason = this.policy.allowed(address) ? null : this.policy.check(address);
      if (reason) throw new ToolServerRefused(`The tool server's address is ${reason}; ${rule}.`);
    }
    return addresses[0]!;
  }
}

export class ToolServerRefused extends Error {}

const sharedGuards = new Map<string, ToolServerGuard>();

/** Returns a shared, DNS-caching guard for an allow-list string, avoiding per-turn interface enumeration. */
export function sharedToolServerGuard(allow: string | undefined): ToolServerGuard {
  const key = allow ?? "";
  const existing = sharedGuards.get(key);
  if (existing) {
    sharedGuards.delete(key);
    sharedGuards.set(key, existing);
    return existing;
  }
  if (sharedGuards.size >= MAX_SHARED_GUARDS) {
    sharedGuards.delete(sharedGuards.keys().next().value!);
  }
  const guard = new ToolServerGuard({
    allow,
    now: Date.now,
    cacheMs: DEFAULT_DNS_CACHE_MS,
    maxCacheEntries: DEFAULT_MAX_DNS_CACHE,
  });
  sharedGuards.set(key, guard);
  return guard;
}

export interface ToolServerFetchOptions {
  allow: string | undefined;
  resolve?: Resolve;
  guard?: ToolServerGuard;
  cacheMs?: number;
  now?: () => number;
}

/**
 * A `fetch` for remote tool servers that applies the guard to every request and
 * connects to the address it checked. TLS still verifies the certificate against
 * the URL's host name. Redirects are not followed (the next host would be unchecked).
 */
export function toolServerFetch(options: ToolServerFetchOptions): typeof fetch {
  const guard = options.guard ?? (
    !options.resolve && options.cacheMs === undefined && !options.now
      ? sharedToolServerGuard(options.allow)
      : new ToolServerGuard({
          allow: options.allow,
          now: options.now ?? Date.now,
          cacheMs: options.cacheMs ?? DEFAULT_DNS_CACHE_MS,
          maxCacheEntries: DEFAULT_MAX_DNS_CACHE,
          ...(options.resolve ? { resolve: options.resolve } : {}),
        })
  );
  return async (input, init) => {
    const request = new Request(input, init);
    const problem = guard.urlProblem({ source: "", mcp: { transport: "http", url: request.url, headers: {} } });
    if (problem) throw new ToolServerRefused(problem);
    const url = new URL(request.url);
    const address = await guard.addressFor(url.hostname);
    const family = isIP(address);
    const pinned = ((_name: string, lookupOptions: { all?: boolean }, callback: (...args: unknown[]) => void) => {
      if (lookupOptions.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    }) as LookupFunction;
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise<Response>((resolve, reject) => {
      const outgoing = send(url, { method: request.method, headers: Object.fromEntries(request.headers), lookup: pinned, signal: request.signal }, (incoming) => {
        // This runs inside the HTTP parser's callback: anything thrown here would be uncaught and end the process.
        try {
          answer(incoming);
        } catch (error) {
          incoming.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      const answer = (incoming: IncomingMessage) => {
        const status = incoming.statusCode ?? 502;
        // Node accepts any three-digit status; a Response only 200-599.
        if (status < 200 || status > 599) {
          incoming.destroy();
          reject(new ToolServerRefused(`The tool server answered with status ${status}, which is not valid.`));
          return;
        }
        if (status >= 300 && status < 400 && request.redirect !== "manual") {
          incoming.resume();
          reject(new ToolServerRefused("The tool server answered with a redirect, which is not followed."));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const entry of value === undefined ? [] : [value].flat()) headers.append(name, entry);
        }
        const empty = status === 204 || status === 304 || request.method === "HEAD";
        if (empty) incoming.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), { status, statusText: incoming.statusMessage ?? "", headers }));
      };
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  };
}

export interface CachedMcpClient {
  tools(): Promise<ToolSet>;
  close(): Promise<void>;
}

export interface McpClientTarget {
  url: string;
  headers: Record<string, string>;
  itemId?: string;
  scope?: string;
}

/** A server's tools as last listed, kept for servers that are only started when a tool is called (stdio). */
export interface CachedToolList {
  /** The tool definitions, without `execute`: a call goes to a client started for it. */
  readonly tools: ToolSet;
  /** Each tool's binding payload (see `toolBindingPayload` in the chat module), which a newly started server must match. */
  readonly payloads: ReadonlyMap<string, string>;
}

export interface McpClientCacheOptions {
  /** How long a cached client, tool list or failure stays after its last use. Default: 10 minutes. */
  ttlMs?: number;
  /** How long one client is reused at most, however busy, so a server's changed tools are seen. Default: 1 hour. */
  maxAgeMs?: number;
  /** How long a server whose connection failed is left alone before the next try; doubles per failure. Default: 15 s. */
  backoffMs?: number;
  /** The longest wait between tries. Default: 5 minutes. */
  maxBackoffMs?: number;
  /** Maximum cached clients (and, separately, tool lists) before LRU eviction. Default: 64 clients, 256 tool lists. */
  maxEntries?: number;
  /** How often idle entries are closed in the background; 0 turns it off. Default: 60 s. */
  pruneIntervalMs?: number;
  /** Clock source. Default: Date.now. */
  now?: () => number;
  /** Optional event bus; invalidates entries on `install.changed`. */
  events?: Pick<EventBus, "subscribe">;
  /** Optional shutdown hook registration (e.g. `ctx.onShutdown`). */
  onShutdown?: (fn: () => Promise<void> | void) => void;
  /** Optional error hook when closing evicted or expired clients. */
  onCloseError?: (error: unknown) => void;
}

export interface McpClientLease<TClient extends CachedMcpClient = CachedMcpClient> {
  readonly key: string;
  readonly client: TClient;
  readonly tools: ToolSet;
  release(): Promise<void>;
  /** Drops the client from the cache and gives this lease back. */
  invalidate(): Promise<void>;
  /** Stops later turns from getting this client (its session failed); it closes once every holder gives it back. */
  evict(): void;
}

/** Thrown by `acquire` while a server that failed to connect is left alone. */
export class McpServerBackingOff extends Error {
  readonly retryAt: number;
  constructor(retryAt: number) {
    super("The tool server failed to connect recently and is not tried again yet.");
    this.retryAt = retryAt;
  }
}

interface CacheEntry<TClient extends CachedMcpClient> {
  readonly key: string;
  readonly itemId: string | undefined;
  readonly createdAt: number;
  lastUsed: number;
  ready: Promise<{ client: TClient; tools: ToolSet }>;
  client?: TClient;
  inUse: number;
  evicted: boolean;
  /** Connected and listed its tools. */
  connected: boolean;
  /** Dropped by an install change: what its connection shows is not about the server as installed now. */
  stale: boolean;
  closePromise?: Promise<void>;
}

interface Failure {
  readonly itemId: string | undefined;
  readonly delayMs: number;
  readonly retryAt: number;
  readonly note: string | undefined;
}

interface ListEntry {
  readonly itemId: string;
  readonly list: CachedToolList;
  lastUsed: number;
}

const DEFAULT_MCP_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_MCP_CACHE_MAX_AGE_MS = 60 * 60_000;
const DEFAULT_MCP_BACKOFF_MS = 15_000;
const DEFAULT_MCP_MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_MCP_CACHE_MAX_ENTRIES = 64;
const DEFAULT_MCP_MAX_TOOL_LISTS = 256;
const DEFAULT_MCP_PRUNE_INTERVAL_MS = 60_000;

/** Deterministic credential-scoped cache key; hashes URL and sorted headers so secrets never appear in keys. */
export function mcpCacheKey(url: string, headers: Record<string, string>, scope = ""): string {
  const sortedHeaders = Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify([scope, url, sortedHeaders])).digest("hex");
}

/**
 * The process's MCP connection state, shared by every turn:
 *
 * - remote (HTTP) clients and their tool lists, keyed by a SHA-256 hash of `(scope, url, headers)` so
 *   different credentials or bots never share a client (or its mcp-session-id);
 * - the tool lists of servers that are started only when a tool is called (stdio), by a key the caller builds;
 * - failed connections, so an unreachable server is tried again only after a backoff (15 s doubling to 5 min)
 *   instead of stalling every turn.
 *
 * Entries expire after `ttlMs` without use (and clients after `maxAgeMs` in any case), are bounded by LRU
 * capacity, and are dropped for an item on `install.changed`, or all together when `observeRevision` sees
 * the marketplace revision move (an install changed in another process). Clients are closed once idle.
 */
export class McpClientCache<TClient extends CachedMcpClient = CachedMcpClient> {
  private readonly ttlMs: number;
  private readonly maxAgeMs: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly onCloseError: ((error: unknown) => void) | undefined;
  private readonly entries = new Map<string, CacheEntry<TClient>>();
  private readonly tracked = new Set<CacheEntry<TClient>>();
  private readonly failures = new Map<string, Failure>();
  private readonly lists = new Map<string, ListEntry>();
  private readonly unsubscribe: (() => void) | undefined;
  private readonly pruneTimer: ReturnType<typeof setInterval> | undefined;
  private revision: string | undefined;
  private invalidations = 0;
  private closed = false;

  constructor(options: McpClientCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_MCP_CACHE_TTL_MS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MCP_CACHE_MAX_AGE_MS;
    this.backoffMs = options.backoffMs ?? DEFAULT_MCP_BACKOFF_MS;
    this.maxBackoffMs = Math.max(this.backoffMs, options.maxBackoffMs ?? DEFAULT_MCP_MAX_BACKOFF_MS);
    this.maxEntries = options.maxEntries ?? DEFAULT_MCP_CACHE_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    this.onCloseError = options.onCloseError;
    if (options.events) {
      this.unsubscribe = options.events.subscribe((event) => {
        if (event.type === "install.changed") void this.invalidate(event.itemId);
      });
    }
    const pruneMs = options.pruneIntervalMs ?? DEFAULT_MCP_PRUNE_INTERVAL_MS;
    if (pruneMs > 0) {
      this.pruneTimer = setInterval(() => void this.prune(), pruneMs);
      this.pruneTimer.unref?.();
    }
    options.onShutdown?.(() => this.close());
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Changes whenever entries are invalidated. Read it before listing a server's tools and pass it to
   * `rememberTools`/`recordFailure`, so a result an install change overtook is not kept.
   */
  get epoch(): number {
    return this.invalidations;
  }

  /**
   * Tells the cache the marketplace revision a turn read. When it differs from the last one seen, an install
   * changed somewhere: every client, tool list and failure is dropped, so nothing listed before it is used.
   */
  observeRevision(revision: string): void {
    if (this.closed) return;
    const previous = this.revision;
    this.revision = revision;
    if (previous !== undefined && previous !== revision) void this.invalidate();
  }

  async acquire(
    target: McpClientTarget,
    connect: () => Promise<TClient>,
    signal?: AbortSignal,
  ): Promise<McpClientLease<TClient>> {
    if (this.closed) throw new Error("MCP client cache is closed.");
    signal?.throwIfAborted();
    const key = mcpCacheKey(target.url, target.headers, target.scope);
    const now = this.now();
    let entry = this.entries.get(key);
    if (entry) {
      if (entry.evicted || this.expired(entry, now)) {
        void this.evictEntry(entry);
        entry = undefined;
      } else {
        // Touch for LRU order.
        this.entries.delete(key);
        this.entries.set(key, entry);
      }
    }
    if (!entry) {
      const failure = this.currentFailure(key, now);
      if (failure) throw new McpServerBackingOff(failure.retryAt);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.values().next().value;
        if (!oldest) break;
        void this.evictEntry(oldest);
      }
      entry = this.createEntry(key, target.itemId, now, connect);
      this.entries.set(key, entry);
      this.tracked.add(entry);
    }

    entry.inUse++;
    entry.lastUsed = now;
    let onAbort: (() => void) | undefined;
    try {
      const resolved = signal
        ? await Promise.race([
            entry.ready,
            new Promise<never>((_, reject) => {
              onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            }),
          ])
        : await entry.ready;
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      }
      const currentEntry = entry;
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        currentEntry.inUse--;
        currentEntry.lastUsed = this.now();
        if (currentEntry.evicted && currentEntry.inUse <= 0) {
          await this.closeEntry(currentEntry);
        }
      };
      const invalidate = async () => {
        await this.evictEntry(currentEntry);
        await release();
      };
      const evict = () => void this.evictEntry(currentEntry);
      return { key, client: resolved.client, tools: resolved.tools, release, invalidate, evict };
    } catch (error) {
      entry.inUse--;
      if (entry.evicted && entry.inUse <= 0) {
        void this.closeEntry(entry);
      }
      throw error;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** The tool list remembered under `key`, if it has not expired. */
  listedTools(key: string): CachedToolList | undefined {
    const entry = this.lists.get(key);
    if (!entry) return undefined;
    const now = this.now();
    if (now - entry.lastUsed >= this.ttlMs) {
      this.lists.delete(key);
      return undefined;
    }
    entry.lastUsed = now;
    this.lists.delete(key);
    this.lists.set(key, entry);
    return entry.list;
  }

  rememberTools(key: string, itemId: string, list: CachedToolList, epoch?: number): void {
    if (this.closed || (epoch !== undefined && epoch !== this.invalidations)) return;
    this.lists.delete(key);
    while (this.lists.size >= DEFAULT_MCP_MAX_TOOL_LISTS) this.lists.delete(this.lists.keys().next().value!);
    this.lists.set(key, { itemId, list, lastUsed: this.now() });
  }

  forgetTools(key: string): void {
    this.lists.delete(key);
  }

  /** While the server under `key` is backing off after a failure: when it may be tried again, and the note recorded with the failure. */
  backingOff(key: string): { retryAt: number; note: string | undefined } | null {
    const failure = this.currentFailure(key, this.now());
    return failure ? { retryAt: failure.retryAt, note: failure.note } : null;
  }

  /** Records that the server under `key` could not be reached: it is left alone for a while, longer after each failure in a row. */
  recordFailure(key: string, itemId: string | undefined, note?: string, epoch?: number): void {
    if (this.closed || (epoch !== undefined && epoch !== this.invalidations)) return;
    const now = this.now();
    const previous = this.failures.get(key);
    // A failure long after the previous one's wait ended starts the doubling over.
    const continued = previous && now - previous.retryAt < this.maxBackoffMs;
    const delayMs = continued ? Math.min(previous.delayMs * 2, this.maxBackoffMs) : this.backoffMs;
    this.failures.delete(key);
    this.failures.set(key, { itemId, delayMs, retryAt: now + delayMs, note });
  }

  recordSuccess(key: string): void {
    this.failures.delete(key);
  }

  /** Invalidates cached clients, tool lists and failures for `itemId` (or all of them when omitted). */
  async invalidate(itemId?: string): Promise<void> {
    this.invalidations++;
    const matches = (entryItem: string | undefined) => itemId === undefined || entryItem === undefined || entryItem === itemId;
    for (const [key, failure] of [...this.failures]) if (matches(failure.itemId)) this.failures.delete(key);
    for (const [key, list] of [...this.lists]) if (matches(list.itemId)) this.lists.delete(key);
    const pending: Promise<void>[] = [];
    for (const entry of [...this.entries.values()]) {
      if (matches(entry.itemId)) {
        entry.stale = true;
        pending.push(this.evictEntry(entry));
      }
    }
    await Promise.all(pending);
  }

  /** Evicts idle or too old clients, and forgets expired tool lists and failures. */
  async prune(): Promise<void> {
    const now = this.now();
    for (const [key, list] of [...this.lists]) if (now - list.lastUsed >= this.ttlMs) this.lists.delete(key);
    for (const [key, failure] of [...this.failures]) if (now - failure.retryAt >= this.maxBackoffMs) this.failures.delete(key);
    const pending: Promise<void>[] = [];
    for (const entry of [...this.entries.values()]) {
      if (this.expired(entry, now)) pending.push(this.evictEntry(entry));
    }
    await Promise.all(pending);
  }

  /** Stops event subscriptions and closes all cached and tracked clients. */
  async close(): Promise<void> {
    this.closed = true;
    this.unsubscribe?.();
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    const all = [...this.tracked];
    this.entries.clear();
    this.lists.clear();
    this.failures.clear();
    for (const entry of all) entry.evicted = true;
    await Promise.all(all.map((entry) => this.closeEntry(entry, true)));
  }

  private expired(entry: CacheEntry<TClient>, now: number): boolean {
    if (now - entry.createdAt >= this.maxAgeMs) return true;
    // A connection under way is bounded by its own deadline, not by idleness.
    return entry.connected && entry.inUse <= 0 && now - entry.lastUsed >= this.ttlMs;
  }

  private currentFailure(key: string, now: number): Failure | undefined {
    const failure = this.failures.get(key);
    return failure && now < failure.retryAt ? failure : undefined;
  }

  private createEntry(
    key: string,
    itemId: string | undefined,
    createdAt: number,
    connect: () => Promise<TClient>,
  ): CacheEntry<TClient> {
    const entry: CacheEntry<TClient> = {
      key,
      itemId,
      createdAt,
      lastUsed: createdAt,
      inUse: 0,
      evicted: false,
      connected: false,
      stale: false,
      ready: undefined as unknown as Promise<{ client: TClient; tools: ToolSet }>,
    };
    entry.ready = (async () => {
      let client: TClient | undefined;
      try {
        client = await connect();
        entry.client = client;
        const tools = await client.tools();
        entry.connected = true;
        entry.lastUsed = this.now();
        if (!entry.stale) this.recordSuccess(key);
        return { client, tools };
      } catch (error) {
        // A connection an install change overtook says nothing about the server as it is installed now.
        if (!entry.stale) this.recordFailure(key, itemId);
        entry.evicted = true;
        if (this.entries.get(key) === entry) this.entries.delete(key);
        this.tracked.delete(entry);
        if (client) await this.safeClose(client);
        throw error;
      }
    })();
    // Prevent unhandled rejection warnings if every caller aborted before ready rejected.
    void entry.ready.catch(() => {});
    return entry;
  }

  private async evictEntry(entry: CacheEntry<TClient>): Promise<void> {
    entry.evicted = true;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (entry.inUse <= 0) await this.closeEntry(entry);
  }

  private closeEntry(entry: CacheEntry<TClient>, force = false): Promise<void> {
    if (!force && entry.inUse > 0) return Promise.resolve();
    entry.closePromise ??= (async () => {
      let client = entry.client;
      if (!client) {
        try {
          client = (await entry.ready).client;
        } catch {
          this.tracked.delete(entry);
          return;
        }
      }
      this.tracked.delete(entry);
      await this.safeClose(client);
    })();
    return entry.closePromise;
  }

  private async safeClose(client: TClient): Promise<void> {
    try {
      await client.close();
    } catch (error) {
      this.onCloseError?.(error);
    }
  }
}

/** A remote tool server from a registry. */
function checked(item: Item): item is Item & { mcp: { transport: "http"; url: string } } {
  return item.source !== BUILTIN_SOURCE && item.mcp?.transport === "http";
}

function hostKey(host: string) {
  return host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}
