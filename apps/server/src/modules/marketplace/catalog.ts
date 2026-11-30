/**
 * The catalog: built-in items shipped in `catalog/` plus items from remote
 * registries, cached in the document store (`catalog` partition) so every
 * server process sees the same list and a restart without network still has it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { keys, type MarketplaceItem } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { readAuthored, type AuthoredInstall } from "./authored.ts";
import { readCustom } from "./custom.ts";
import { bundleProblems, isBotMcpId, isBotSkillId, parseItem } from "./validate.ts";

export const BUILTIN_SOURCE = "builtin";
export const DEFAULT_CATALOG_DIR = fileURLToPath(new URL("./catalog/", import.meta.url));

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/**
 * Loads `<dir>/<id>/item.json` for every folder in `dir`. A skill's files are
 * the contents of `<dir>/<id>/skill/`. With `strict`, any invalid item throws;
 * otherwise it is reported through `onInvalid` and skipped.
 */
export function loadBuiltinCatalog(dir: string, options: { strict: boolean; onInvalid?: (id: string, reason: string) => void }): Map<string, MarketplaceItem> {
  const items = new Map<string, MarketplaceItem>();
  const failures: string[] = [];
  const fail = (id: string, reason: string) => {
    if (options.strict) failures.push(`${id}: ${reason}`);
    else options.onInvalid?.(id, reason);
  };

  for (const folder of readdirSync(dir).sort()) {
    const root = join(dir, folder);
    if (!statSync(root).isDirectory()) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(readFileSync(join(root, "item.json"), "utf8")) as Record<string, unknown>;
    } catch (error) {
      fail(folder, `item.json could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const skillDir = join(root, "skill");
    let hasSkillDir = false;
    try {
      hasSkillDir = statSync(skillDir).isDirectory();
    } catch {
      hasSkillDir = false;
    }
    if (hasSkillDir) {
      const files = walk(skillDir).map((file) => ({ path: relative(skillDir, file).split(sep).join("/"), content: readFileSync(file, "utf8") }));
      raw = { ...raw, skill: { files } };
    }
    const result = parseItem({ ...raw, source: BUILTIN_SOURCE });
    if (!result.ok) {
      fail(folder, result.reason);
      continue;
    }
    if (result.item.id !== folder) {
      fail(folder, `the folder name must equal the item id "${result.item.id}"`);
      continue;
    }
    items.set(result.item.id, result.item);
  }

  for (const item of [...items.values()]) {
    const problems = bundleProblems(item, (id) => items.get(id));
    if (problems.length) {
      fail(item.id, problems.join(" "));
      items.delete(item.id);
    }
  }
  if (failures.length) throw new Error(`The built-in marketplace catalog is invalid:\n${failures.join("\n")}`);
  return items;
}

export class Catalog {
  readonly builtin: Map<string, MarketplaceItem>;
  private readonly ctx: AppContext;
  private readonly registryHosts: () => Set<string>;

  constructor(ctx: AppContext, builtin: Map<string, MarketplaceItem>, registryHosts: () => Set<string>) {
    this.ctx = ctx;
    this.builtin = builtin;
    this.registryHosts = registryHosts;
  }

  /** Cached remote items from registries that are still configured, minus ids a built-in item owns. */
  async remote(): Promise<MarketplaceItem[]> {
    const hosts = this.registryHosts();
    if (hosts.size === 0) return [];
    const docs = await queryAll<unknown>(this.ctx.docs, keys.catalog, { prefix: keys.catalogItem("") });
    const items: MarketplaceItem[] = [];
    for (const doc of docs) {
      // Cached documents were validated when fetched; check again because the store is shared with other versions of the server.
      const result = parseItem(doc.data);
      if (!result.ok || !hosts.has(result.item.source) || this.builtin.has(result.item.id)) continue;
      items.push(result.item);
    }
    return items;
  }

  /** Tool servers added from a chat. A malformed record is left out rather than breaking the list. */
  async custom(): Promise<MarketplaceItem[]> {
    const docs = await queryAll<unknown>(this.ctx.docs, keys.workspace, { prefix: keys.customItem("") });
    return docs.flatMap((doc) => readCustom(doc.data, doc.sk.slice(keys.customItem("").length)) ?? []);
  }

  /** `authored`: bot-created skills already read with `readAuthored`. */
  async all(authored: MarketplaceItem[] = []): Promise<MarketplaceItem[]> {
    const [remote, custom] = await Promise.all([this.remote(), this.custom()]);
    const items = new Map([...this.builtin.values(), ...remote, ...authored, ...custom].map(item => [item.id, item]));
    return [...items.values()];
  }

  async get(id: string): Promise<MarketplaceItem | null> {
    if (isBotMcpId(id)) {
      const doc = await this.ctx.docs.get<unknown>(keys.workspace, keys.customItem(id));
      return doc ? readCustom(doc.data, id) : null;
    }
    if (isBotSkillId(id)) {
      // Published only while its record exists; built-ins and registries cannot use the prefix.
      const install = await this.ctx.docs.get<AuthoredInstall>(keys.workspace, keys.install(id));
      return install ? readAuthored(install.data) : null;
    }
    const builtin = this.builtin.get(id);
    if (builtin) return builtin;
    const hosts = this.registryHosts();
    if (hosts.size === 0 || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(id)) return null;
    const doc = await this.ctx.docs.get<unknown>(keys.catalog, keys.catalogItem(id));
    if (!doc) return null;
    const result = parseItem(doc.data);
    return result.ok && hosts.has(result.item.source) ? result.item : null;
  }
}
