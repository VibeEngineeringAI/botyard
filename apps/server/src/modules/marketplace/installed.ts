/**
 * What an install keeps in the object store, so it keeps working when the
 * catalog entry changes or its registry disappears:
 *
 *   skills/<itemId>/<snapshotId>/<path>           the skill's files
 *   marketplace/<itemId>/<snapshotId>/item.json   the item as installed (skill files left out)
 *
 * Older records use their version as the snapshot id. New records own a unique copy. MCP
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

/** Writes a private copy before the install transaction publishes its prefix. */
export async function materialize(objects: ObjectStore, item: MarketplaceItem, copy: string): Promise<void> {
  const prefix = skillPrefix(item.id, copy);
  const files = item.skill?.files ?? [];
  for (const file of files) {
    await objects.put(prefix + file.path, new TextEncoder().encode(file.content), { contentType: file.path.endsWith(".md") ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8" });
  }
  const { skill: _files, ...rest } = item;
  const snapshotBody = files.length ? { ...rest, skillFiles: files.map((file) => file.path) } : rest;
  await objects.put(snapshotKey(item.id, copy), new TextEncoder().encode(JSON.stringify(snapshotBody)), { contentType: "application/json" });
}

/** Only the retired install points to this prefix. */
export async function removeMaterialized(objects: ObjectStore, itemId: string, copy: string): Promise<void> {
  for (const prefix of [skillPrefix(itemId, copy), snapshotPrefix(itemId, copy)]) {
    for (const key of await listKeys(objects, prefix)) await objects.delete(key);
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
  const read = await Promise.all((await listKeys(objects, prefix)).map(async (key) => {
    const body = await objects.get(key);
    return body ? ([key, new TextDecoder().decode(await body.bytes())] as const) : null;
  }));
  for (const entry of read) {
    if (!entry) continue;
    const [key, text] = entry;
    const path = key.slice(prefix.length);
    if (path === "SKILL.md") main = text;
    else files[path] = text;
  }
  const parsed = main === null ? null : parseSkillMarkdown(main);
  if (!parsed) return null;
  return { itemId, name: parsed.name, description: parsed.description, instructions: parsed.body, files };
}
