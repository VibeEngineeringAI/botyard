/**
 * What an install keeps in the object store, so it keeps working when the
 * catalog entry changes or its registry disappears:
 *
 *   skills/<itemId>/<version>/<path>           the skill's files
 *   marketplace/<itemId>/<version>/item.json   the item as installed (skill files left out)
 *
 * The item.json snapshot is written last and marks the copy as complete. MCP
 * specs and bundle member lists are read from it, so a registry changing a
 * server's URL cannot redirect an installed server (and its secrets) until the
 * user updates the install.
 */
import { MarketplaceItem, type InstalledSkill, type ObjectStore } from "@botyard/core";
import { parseSkillMarkdown } from "./validate.ts";

export const skillPrefix = (itemId: string, version?: string) => `skills/${itemId}/${version === undefined ? "" : `${version}/`}`;
export const snapshotPrefix = (itemId: string, version?: string) => `marketplace/${itemId}/${version === undefined ? "" : `${version}/`}`;
const snapshotKey = (itemId: string, version: string) => `${snapshotPrefix(itemId, version)}item.json`;

async function listKeys(objects: ObjectStore, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await objects.list(prefix, { limit: 1000, ...(cursor ? { cursor } : {}) });
    out.push(...page.items.map((info) => info.key));
    cursor = page.cursor;
  } while (cursor);
  return out;
}

/**
 * Copies the item's content into the object store. With `overwrite` false and
 * a complete copy already present, does nothing. Writing never removes a file
 * a reader of the same version could need before its replacement is in place.
 */
export async function materialize(objects: ObjectStore, item: MarketplaceItem, overwrite: boolean): Promise<void> {
  if (!overwrite && (await objects.head(snapshotKey(item.id, item.version)))) return;
  const prefix = skillPrefix(item.id, item.version);
  const files = item.skill?.files ?? [];
  const wanted = new Set(files.map((file) => prefix + file.path));
  for (const key of await listKeys(objects, prefix)) if (!wanted.has(key)) await objects.delete(key);
  for (const file of files) {
    await objects.put(prefix + file.path, new TextEncoder().encode(file.content), { contentType: file.path.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8" });
  }
  const { skill: _files, ...rest } = item;
  await objects.put(snapshotKey(item.id, item.version), new TextEncoder().encode(JSON.stringify(rest)), { contentType: "application/json" });
}

/** Removes stored content of an item: every version, or every version except `keepVersion`. */
export async function removeMaterialized(objects: ObjectStore, itemId: string, keepVersion?: string): Promise<void> {
  for (const prefix of [skillPrefix(itemId), snapshotPrefix(itemId)]) {
    const keep = keepVersion === undefined ? null : `${prefix}${keepVersion}/`;
    for (const key of await listKeys(objects, prefix)) if (!keep || !key.startsWith(keep)) await objects.delete(key);
  }
}

/** The item as installed, or null when its snapshot is missing or unreadable. */
export async function readSnapshot(objects: ObjectStore, itemId: string, version: string): Promise<MarketplaceItem | null> {
  const body = await objects.get(snapshotKey(itemId, version));
  if (!body) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(await body.bytes()));
  } catch {
    return null;
  }
  const parsed = MarketplaceItem.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The installed skill's files, or null when SKILL.md is missing or has no front matter. */
export async function readSkill(objects: ObjectStore, itemId: string, version: string): Promise<InstalledSkill | null> {
  const prefix = skillPrefix(itemId, version);
  const files: Record<string, string> = {};
  let main: string | null = null;
  for (const key of await listKeys(objects, prefix)) {
    const body = await objects.get(key);
    if (!body) continue;
    const text = new TextDecoder().decode(await body.bytes());
    const path = key.slice(prefix.length);
    if (path === "SKILL.md") main = text;
    else files[path] = text;
  }
  const parsed = main === null ? null : parseSkillMarkdown(main);
  if (!parsed) return null;
  return { itemId, name: parsed.name, description: parsed.description, instructions: parsed.body, files };
}
