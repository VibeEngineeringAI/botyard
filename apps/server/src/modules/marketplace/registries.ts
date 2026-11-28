/**
 * Remote registries: `BOTYARD_REGISTRIES` is a comma-separated list of https
 * URLs, each serving `{ "items": MarketplaceItem[] }`. Their content is
 * untrusted: it is size-capped, validated item by item, tagged with the
 * registry's host as `source`, and never executed here. Nothing a registry
 * says can replace a built-in item.
 */
import { randomUUID } from "node:crypto";
import { ConditionFailedError, MAX_TRANSACT_BYTES, MAX_TRANSACT_OPS, StorageError, keys, type Doc, type DocumentStore, type MarketplaceItem, type TransactOp } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { parseItem } from "./validate.ts";

export interface RegistrySettings {
  fetch: () => typeof fetch;
  timeoutMs: number;
  maxBytes: number;
  maxItems: number;
  /** Why a valid item may still not be listed (its tool server's address), or null. */
  itemProblem: (item: MarketplaceItem) => string | null;
}

/** Largest cached item; the document store takes 256 KiB per document. */
const MAX_CACHED_ITEM_BYTES = 200 * 1024;

export interface RegistryReport {
  /** The registry's address without user info or query, which may carry credentials. */
  url: string;
  /** The registry's host; items from it carry this as `source`. */
  source: string;
  ok: boolean;
  /** Valid items now listed from this registry. */
  items: number;
  /** Items skipped because they failed validation. */
  invalid: number;
  /** Items skipped because a built-in item or an earlier registry already uses the id. */
  shadowed: number;
  /** Why the registry could not be read, in a plain sentence. */
  error?: string;
  /** The first few validation problems, for whoever runs the registry. */
  problems: string[];
}

export interface ConfiguredRegistry {
  url: string;
  /** What logs and reports show: scheme, host and path. */
  shown: string;
  host: string;
}

const shown = (url: URL) => `${url.protocol}//${url.host}${url.pathname}`;

/** Parses the env value. Entries that are not https URLs are returned as errors. */
export function parseRegistryList(value: string | undefined): { registries: ConfiguredRegistry[]; rejected: RegistryReport[] } {
  const registries: ConfiguredRegistry[] = [];
  const rejected: RegistryReport[] = [];
  for (const entry of (value ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    let url: URL | null = null;
    try {
      url = new URL(entry);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== "https:") {
      rejected.push({ url: url ? shown(url) : "(not a URL)", source: "", ok: false, items: 0, invalid: 0, shadowed: 0, error: "Registry URLs must start with https://.", problems: [] });
      continue;
    }
    if (registries.some((registry) => registry.url === url.href)) continue;
    registries.push({ url: url.href, shown: shown(url), host: url.host });
  }
  return { registries, rejected };
}

class FetchProblem extends Error {}

async function readCapped(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new FetchProblem(`The registry response is larger than ${formatBytes(maxBytes)}.`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new FetchProblem(`The registry response is larger than ${formatBytes(maxBytes)}.`);
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MiB` : `${Math.round(bytes / 1024)} KiB`;
}

async function fetchRegistry(url: string, settings: RegistrySettings, shutdown: AbortSignal): Promise<unknown[]> {
  const signal = AbortSignal.any([AbortSignal.timeout(settings.timeoutMs), shutdown]);
  try {
    const response = await settings.fetch()(url, { signal, redirect: "error", headers: { accept: "application/json" } });
    if (!response.ok) throw new FetchProblem(`The registry answered with HTTP ${response.status}.`);
    const text = await readCapped(response, settings.maxBytes, signal);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new FetchProblem("The registry response is not valid JSON.");
    }
    const items = (body as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new FetchProblem('The registry response has no "items" list.');
    if (items.length > settings.maxItems) throw new FetchProblem(`The registry lists more than ${settings.maxItems} items.`);
    return items;
  } catch (error) {
    if (error instanceof FetchProblem) throw error;
    if (signal.aborted) {
      throw new FetchProblem(shutdown.aborted ? "The server is shutting down." : `The registry did not answer within ${settings.timeoutMs / 1000} seconds.`);
    }
    throw new FetchProblem(`The registry could not be reached (${error instanceof Error ? error.message : String(error)}).`);
  }
}

/**
 * Sort keys of the refresh bookkeeping. They live in the catalog partition so
 * they can be checked in the same transaction as the item writes, and outside
 * the `item#` prefix so they are never read as items.
 *
 * - `refresh#ticket` hands out increasing refresh numbers.
 * - `refresh#fence` holds the number of the newest refresh allowed to save;
 *   claims are serialized by conditional writes on it.
 * - `refresh#holder#<uuid>` exists only while its refresh may save. Every item
 *   write checks that its own holder exists, so a claim that deletes it stops
 *   that refresh. A unique key per claim, rather than a version of the fence,
 *   cannot be fooled by the fence being deleted and recreated at version 1.
 */
const TICKET_SK = "refresh#ticket";
const FENCE_SK = "refresh#fence";
const HOLDER_PREFIX = "refresh#holder#";

/** Puts and deletes per transaction; one more slot is the holder check. */
const OPS_PER_WRITE = MAX_TRANSACT_OPS - 1;
/**
 * Item data per transaction. Half the contract limit, because the Cosmos DB
 * adapter sends each document as escaped JSON inside the batch body, which can
 * double quote-heavy data against Cosmos DB's 2 MB batch limit.
 */
const BYTES_PER_WRITE = MAX_TRANSACT_BYTES / 2;
/** Retries of a bookkeeping write that lost a race or hit backend contention. */
const MAX_ATTEMPTS = 20;

const SUPERSEDED = "A newer refresh saved the catalog first, so this refresh's results were discarded.";

const ticketOf = (doc: Doc<unknown> | null): number => {
  const ticket = (doc?.data as { ticket?: unknown } | undefined)?.ticket;
  return typeof ticket === "number" && Number.isSafeInteger(ticket) ? ticket : 0;
};

/** A lost optimistic race, or a backend that gave up retrying its own contention. */
const contended = (error: unknown) => error instanceof ConditionFailedError || (error instanceof StorageError && error.code === "conflict");

async function retrying<T>(shutdown: AbortSignal, attempt: () => Promise<T | typeof RETRY>): Promise<T> {
  for (let tries = 1; ; tries++) {
    shutdown.throwIfAborted();
    try {
      const result = await attempt();
      if (result !== RETRY) return result;
    } catch (error) {
      if (!contended(error)) throw error;
    }
    if (tries === MAX_ATTEMPTS) throw new StorageError("conflict", "Too many registry refreshes are running at once; try again.");
    await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(200, 5 * 2 ** tries)));
  }
}
const RETRY = Symbol("retry");

const listHolders = (docs: DocumentStore) => queryAll(docs, keys.catalog, { prefix: HOLDER_PREFIX });

/**
 * Hands out increasing refresh numbers, shared by every server process. Also
 * above the fence and every holder, so lost bookkeeping documents cannot lock
 * refreshes out.
 */
function issueTicket(docs: DocumentStore, shutdown: AbortSignal): Promise<number> {
  return retrying(shutdown, async () => {
    const [counter, fence, holders] = await Promise.all([docs.get(keys.catalog, TICKET_SK), docs.get(keys.catalog, FENCE_SK), listHolders(docs)]);
    const ticket = Math.max(ticketOf(counter), ticketOf(fence), ...holders.map(ticketOf)) + 1;
    await docs.put(keys.catalog, TICKET_SK, { ticket }, { condition: counter ? { version: counter.version } : "absent" });
    return ticket;
  });
}

/**
 * Makes refresh `ticket` the only one allowed to save, unless a newer refresh
 * already is. Returns the holder key its writes must check, or null when this
 * refresh is stale.
 */
function claim(docs: DocumentStore, ticket: number, shutdown: AbortSignal): Promise<string | null> {
  return retrying(shutdown, async () => {
    // Fence first, then holders: a holder created after the fence was read
    // comes with a fence change, which fails this claim's condition.
    const fence = await docs.get(keys.catalog, FENCE_SK);
    const holders = await listHolders(docs);
    if (Math.max(ticketOf(fence), ...holders.map(ticketOf)) >= ticket) return null;
    if (holders.length > MAX_TRANSACT_OPS - 2) {
      // Each claim removes every earlier holder, so this only follows lost
      // bookkeeping. All of them are older than this refresh, so removing
      // them on their own is safe; then claim again.
      for (let i = 0; i < holders.length; i += MAX_TRANSACT_OPS) {
        const ops = holders.slice(i, i + MAX_TRANSACT_OPS).map((doc): TransactOp => ({ type: "delete", sk: doc.sk, condition: { version: doc.version } }));
        await docs.transact(keys.catalog, ops);
      }
      return RETRY;
    }
    const holder = `${HOLDER_PREFIX}${randomUUID()}`;
    await docs.transact(keys.catalog, [
      { type: "put", sk: FENCE_SK, data: { ticket }, condition: fence ? { version: fence.version } : "absent" },
      ...holders.map((doc): TransactOp => ({ type: "delete", sk: doc.sk, condition: { version: doc.version } })),
      { type: "put", sk: holder, data: { ticket }, condition: "absent" },
    ]);
    return holder;
  });
}

/**
 * Applies `ops` in transactions that each also check this refresh's holder
 * still exists, so once a newer refresh claims the catalog nothing more of
 * this one lands. Returns false when that happened. A writer that dies halfway
 * leaves a partial catalog that the next refresh, which diffs against the
 * stored items after claiming, finishes.
 */
async function writeFenced(docs: DocumentStore, holder: string, ops: TransactOp[], shutdown: AbortSignal): Promise<boolean> {
  const check: TransactOp = { type: "check", sk: holder, condition: "exists" };
  const batches: TransactOp[][] = [];
  let batch: TransactOp[] = [];
  let bytes = 0;
  for (const op of ops) {
    const size = op.type === "put" ? Buffer.byteLength(JSON.stringify(op.data)) : 0;
    if (batch.length && (batch.length === OPS_PER_WRITE || bytes + size > BYTES_PER_WRITE)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(op);
    bytes += size;
  }
  // Even with nothing to change, check once so a superseded refresh says so.
  if (batch.length || !batches.length) batches.push(batch);

  for (const ops of batches) {
    const applied = await retrying(shutdown, async () => {
      try {
        await docs.transact(keys.catalog, [check, ...ops]);
        return true;
      } catch (error) {
        // The puts and deletes carry no condition, so only the holder check can fail.
        if (error instanceof ConditionFailedError) return false;
        throw error;
      }
    });
    if (!applied) return false;
  }
  return true;
}

/**
 * Fetches every configured registry and rewrites the cached copy. A registry
 * that fails keeps its previously cached items; one that succeeds replaces
 * them. Items of registries that are no longer configured are removed.
 *
 * Several processes may refresh at once, and a slow fetch can finish after a
 * newer refresh has saved its results. Each refresh therefore takes a number
 * before fetching and saves only after claiming the catalog with that number
 * (see `claim`); every item write checks the claim in the same transaction.
 * An older refresh that finds a newer claim saves nothing and reports that.
 */
export async function refreshRegistries(
  ctx: AppContext,
  builtinIds: Set<string>,
  configured: { registries: ConfiguredRegistry[]; rejected: RegistryReport[] },
  settings: RegistrySettings,
  shutdown: AbortSignal,
): Promise<RegistryReport[]> {
  const ticket = await issueTicket(ctx.docs, shutdown);
  const results = await Promise.all(
    configured.registries.map(async (registry) => {
      try {
        return { registry, items: await fetchRegistry(registry.url, settings, shutdown) };
      } catch (error) {
        return { registry, error: (error as Error).message };
      }
    }),
  );

  const failedHosts = new Set(results.filter((result) => result.error !== undefined).map((result) => result.registry.host));
  const claimed = new Map<string, MarketplaceItem>();
  const reports: RegistryReport[] = [];

  for (const result of results) {
    const { registry } = result;
    const report: RegistryReport = { url: registry.shown, source: registry.host, ok: result.error === undefined, items: 0, invalid: 0, shadowed: 0, problems: [] };
    if (result.error !== undefined) report.error = result.error;
    reports.push(report);
    // Two URLs on one host share a source; if either failed, keep that host's cache as it is.
    if (!result.items || failedHosts.has(registry.host)) continue;
    for (const raw of result.items) {
      const parsed = parseItem(raw && typeof raw === "object" ? { ...raw, source: registry.host } : raw);
      if (!parsed.ok) {
        report.invalid++;
        if (report.problems.length < 5) report.problems.push(describe(raw, parsed.reason));
        continue;
      }
      const problem = settings.itemProblem(parsed.item);
      if (problem) {
        report.invalid++;
        if (report.problems.length < 5) report.problems.push(describe(raw, problem));
        continue;
      }
      if (Buffer.byteLength(JSON.stringify(parsed.item)) > MAX_CACHED_ITEM_BYTES) {
        report.invalid++;
        if (report.problems.length < 5) report.problems.push(describe(raw, `the item is larger than ${formatBytes(MAX_CACHED_ITEM_BYTES)}.`));
        continue;
      }
      if (builtinIds.has(parsed.item.id) || claimed.has(parsed.item.id)) {
        report.shadowed++;
        continue;
      }
      claimed.set(parsed.item.id, parsed.item);
      report.items++;
    }
  }

  // A refresh that will save no registry's items (each one failed, or shares
  // a host with one that failed) learned nothing newer than what is stored.
  // It changes nothing, so it cannot discard or race an older refresh that
  // did reach them. Items of unconfigured registries are already hidden and
  // are removed by the next refresh that saves.
  const learned = configured.registries.length === 0 || results.some((result) => result.error === undefined && !failedHosts.has(result.registry.host));
  if (!learned) return [...configured.rejected, ...reports];
  const holder = await claim(ctx.docs, ticket, shutdown);
  if (holder === null) return [...configured.rejected, ...reports.map(supersede)];

  // Read after claiming: no older refresh can write from here on.
  const cached = await queryAll<MarketplaceItem>(ctx.docs, keys.catalog, { prefix: keys.catalogItem("") });
  const cachedById = new Map(cached.map((doc) => [doc.sk.slice(keys.catalogItem("").length), doc.data]));

  const ops: TransactOp[] = [];
  for (const [id, item] of claimed) {
    const existing = cachedById.get(id);
    // A failed host's cached item keeps its id rather than being overwritten by another registry.
    if (existing && existing.source !== item.source && failedHosts.has(existing.source)) continue;
    if (existing && JSON.stringify(existing) === JSON.stringify(item)) continue;
    ops.push({ type: "put", sk: keys.catalogItem(id), data: item });
  }
  for (const [id, existing] of cachedById) {
    const source = typeof existing?.source === "string" ? existing.source : "";
    if (claimed.has(id) || failedHosts.has(source)) continue;
    ops.push({ type: "delete", sk: keys.catalogItem(id) });
  }
  const saved = await writeFenced(ctx.docs, holder, ops, shutdown);
  return [...configured.rejected, ...(saved ? reports : reports.map(supersede))];
}

/** A registry that was read but whose items were not saved. Failed registries keep their own error. */
function supersede(report: RegistryReport): RegistryReport {
  return report.ok ? { ...report, ok: false, items: 0, error: SUPERSEDED } : report;
}

function describe(raw: unknown, reason: string): string {
  const id = raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string" ? (raw as { id: string }).id.slice(0, 64) : "(no id)";
  return `${id}: ${reason}`.slice(0, 300);
}
