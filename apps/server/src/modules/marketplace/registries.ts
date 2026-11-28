/**
 * Remote registries: `BOTYARD_REGISTRIES` is a comma-separated list of https
 * URLs, each serving `{ "items": MarketplaceItem[] }`. Their content is
 * untrusted: it is size-capped, validated item by item, tagged with the
 * registry's host as `source`, and never executed here. Nothing a registry
 * says can replace a built-in item.
 */
import { keys, type MarketplaceItem } from "@botyard/core";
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
 * Fetches every configured registry and rewrites the cached copy. A registry
 * that fails keeps its previously cached items; one that succeeds replaces
 * them. Items of registries that are no longer configured are removed.
 * Concurrent refreshes from several processes write the same content, so
 * plain (unconditional) writes are fine here.
 */
export async function refreshRegistries(
  ctx: AppContext,
  builtinIds: Set<string>,
  configured: { registries: ConfiguredRegistry[]; rejected: RegistryReport[] },
  settings: RegistrySettings,
  shutdown: AbortSignal,
): Promise<RegistryReport[]> {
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

  const cached = await queryAll<MarketplaceItem>(ctx.docs, keys.catalog, { prefix: keys.catalogItem("") });
  const cachedById = new Map(cached.map((doc) => [doc.sk.slice(keys.catalogItem("").length), doc.data]));

  for (const [id, item] of claimed) {
    const existing = cachedById.get(id);
    // A failed host's cached item keeps its id rather than being overwritten by another registry.
    if (existing && existing.source !== item.source && failedHosts.has(existing.source)) continue;
    if (existing && JSON.stringify(existing) === JSON.stringify(item)) continue;
    await ctx.docs.put(keys.catalog, keys.catalogItem(id), item);
  }
  for (const [id, existing] of cachedById) {
    const source = typeof existing?.source === "string" ? existing.source : "";
    if (claimed.has(id) || failedHosts.has(source)) continue;
    await ctx.docs.delete(keys.catalog, keys.catalogItem(id));
  }
  return [...configured.rejected, ...reports];
}

function describe(raw: unknown, reason: string): string {
  const id = raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string" ? (raw as { id: string }).id.slice(0, 64) : "(no id)";
  return `${id}: ${reason}`.slice(0, 300);
}
