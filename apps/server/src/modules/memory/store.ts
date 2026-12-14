/**
 * Layered structured memory built strictly on DocumentStore single-partition transactions.
 *
 * Each scope lives in its own partition:
 *   - user:      `memory#user#<userId>`
 *   - bot:       `memory#bot#<botId>`
 *   - workspace: `memory#workspace`
 *
 * Every create, update, and delete updates both the entry document (`mem#<id>`) and the
 * partition's `meta` document (`MemoryMeta`: usage counters and the revocation version) in one
 * atomic single-partition transaction with optimistic concurrency (`ConditionFailedError` retry loop).
 *
 * `meta.revocationVersion` grows whenever text that was pinned is taken back (a pinned entry is
 * edited, unpinned or deleted, or the scope is purged). Conversations compare it with the version
 * their pinned-memory snapshot was captured at, so revoked text leaves prompts on the next turn
 * while additions and unpinned edits leave stored snapshots, and so prompt caches, untouched.
 */
import {
  ConditionFailedError,
  DEFAULT_MEMORY_MAX_BYTES,
  DEFAULT_MEMORY_MAX_ENTRIES,
  KEY_PATTERN,
  keys,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MemoryEntry,
  newId,
  type Bot,
  type MemoryMeta,
  type MemoryPurgeResult,
  type MemoryService,
  type MemorySource,
  type MemoryTarget,
  type MemoryUsage,
} from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { assertNoSecrets } from "./secrets.ts";

const ENTRY_ID = /^mem_[0-9a-hjkmnp-tv-z]{26}$/;
const COMMIT_ATTEMPTS = 12;

export interface MemoryLimits {
  maxEntries: number;
  maxBytes: number;
}

const EMPTY_META: MemoryMeta = { entries: 0, bytes: 0 };
const PURGED_MESSAGE = "This memory was deleted along with its owner and can no longer be changed.";

/** The next `meta` document: new counters, everything else carried over, the revocation version bumped on request. */
function nextMeta(current: MemoryMeta, counters: { entries: number; bytes: number }, revoke: boolean): MemoryMeta {
  const revocationVersion = (current.revocationVersion ?? 0) + (revoke ? 1 : 0);
  return { ...current, ...counters, ...(revocationVersion > 0 ? { revocationVersion } : {}) };
}

const sameTags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((tag, i) => tag === b[i]);

/** One line of text: titles and tags are shown inside a snapshot line, so they must not be able to start a new line or heading. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number, not "${raw}".`);
  return value;
}

export function memoryLimits(env: Record<string, string | undefined>): MemoryLimits {
  return {
    maxEntries: positiveInt(env, "BOTYARD_MEMORY_MAX_ENTRIES", DEFAULT_MEMORY_MAX_ENTRIES),
    maxBytes: positiveInt(env, "BOTYARD_MEMORY_MAX_BYTES", DEFAULT_MEMORY_MAX_BYTES),
  };
}

function partitionKey(target: MemoryTarget): string {
  const pk =
    target.scope === "user"
      ? keys.userMemory(target.ownerId)
      : target.scope === "bot"
        ? keys.botMemory(target.botId)
        : keys.workspaceMemory;
  if (!KEY_PATTERN.test(pk)) throw new HttpError(400, "invalid_request", "Invalid memory scope key.");
  return pk;
}

function entryBytes(entry: MemoryEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

function normalizeTags(raw: readonly string[] | undefined): string[] {
  if (!raw?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of raw) {
    const trimmed = tag.trim().slice(0, MAX_MEMORY_TAG_CHARS);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_MEMORY_TAGS) break;
  }
  return out;
}

const pause = (attempt: number) =>
  new Promise((resolve) => setTimeout(resolve, Math.min(120, 4 * 2 ** attempt) * Math.random()));

function sortEntries(entries: MemoryEntry[]): MemoryEntry[] {
  return [...entries].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id),
  );
}

function matchesQuery(entry: MemoryEntry, q: string): boolean {
  return (
    entry.title.toLowerCase().includes(q) ||
    entry.content.toLowerCase().includes(q) ||
    entry.tags.some((t) => t.toLowerCase().includes(q))
  );
}

export class MemoryStore implements MemoryService {
  private readonly ctx: AppContext;
  readonly limits: MemoryLimits;

  constructor(ctx: AppContext, limits: MemoryLimits) {
    this.ctx = ctx;
    this.limits = limits;
  }

  private serverSecrets(): string[] {
    const out = [...this.ctx.secrets.allRawKeys()];
    if (this.ctx.config.apiToken) out.push(this.ctx.config.apiToken);
    return out;
  }

  /**
   * Refuses writes to the memory of a bot that is archived or gone, whoever is asking: a turn that started
   * before the bot was retired must not leave entries behind. The purge tombstone (`meta.purged`) closes the
   * same door atomically for a deleted bot; this check also covers an archived one.
   */
  private async assertWritable(target: MemoryTarget): Promise<void> {
    if (target.scope !== "bot") return;
    const bot = (await this.ctx.docs.get<Bot>(keys.workspace, keys.bot(target.botId)))?.data;
    if (!bot) throw notFound("Bot");
    if (bot.archived) throw new HttpError(409, "archived", `${bot.name} is archived. Restore it before changing its memory.`);
  }

  private publishChanged(target: MemoryTarget, entryId: string): void {
    this.ctx.events.publish({
      type: "memory.changed",
      scope: target.scope,
      ...(target.scope === "user" ? { ownerId: target.ownerId } : {}),
      ...(target.scope === "bot" ? { botId: target.botId } : {}),
      entryId,
    });
  }

  private quotaError(what: "entries" | "bytes"): HttpError {
    if (what === "entries") {
      return new HttpError(
        507,
        "quota_exceeded",
        `This memory scope already holds the maximum of ${this.limits.maxEntries} entries. Delete or consolidate entries before adding more.`,
      );
    }
    return new HttpError(
      507,
      "quota_exceeded",
      `This memory scope has reached its ${Math.round(this.limits.maxBytes / 1024)} KiB limit. Shorten or delete entries before adding more.`,
    );
  }

  async usage(target: MemoryTarget): Promise<MemoryUsage> {
    const pk = partitionKey(target);
    const meta = (await this.ctx.docs.get<MemoryMeta>(pk, keys.memoryMeta))?.data ?? EMPTY_META;
    return {
      entries: meta.entries,
      maxEntries: this.limits.maxEntries,
      bytes: meta.bytes,
      maxBytes: this.limits.maxBytes,
    };
  }

  async get(target: MemoryTarget, entryId: string): Promise<MemoryEntry | null> {
    if (!ENTRY_ID.test(entryId)) return null;
    const pk = partitionKey(target);
    return (await this.ctx.docs.get<MemoryEntry>(pk, keys.memoryEntry(entryId)))?.data ?? null;
  }

  async list(
    target: MemoryTarget,
    options: { q?: string; tag?: string; pinnedOnly?: boolean; limit?: number } = {},
  ): Promise<MemoryEntry[]> {
    const pk = partitionKey(target);
    const docs = await queryAll<MemoryEntry>(this.ctx.docs, pk, { prefix: keys.memoryEntry(""), reverse: true });
    let items = docs.map((doc) => doc.data);
    if (options.pinnedOnly) items = items.filter((entry) => entry.pinned);
    const tag = options.tag?.trim().toLowerCase();
    if (tag) items = items.filter((entry) => entry.tags.some((t) => t.toLowerCase() === tag));
    const q = options.q?.trim().toLowerCase();
    if (q) items = items.filter((entry) => matchesQuery(entry, q));
    const sorted = sortEntries(items);
    if (options.limit !== undefined) return sorted.slice(0, Math.max(1, options.limit));
    return sorted;
  }

  async create(
    target: MemoryTarget,
    input: { title: string; content: string; tags?: string[]; pinned?: boolean; source: MemorySource },
  ): Promise<MemoryEntry> {
    const pk = partitionKey(target);
    const tags = normalizeTags(input.tags);
    assertNoSecrets([input.title, input.content, ...tags], this.serverSecrets());
    const now = this.ctx.now();
    const id = newId("mem", now);
    const parsed = MemoryEntry.safeParse({
      id,
      scope: target.scope,
      ...(target.scope === "user" ? { ownerId: target.ownerId } : {}),
      ...(target.scope === "bot" ? { botId: target.botId } : {}),
      title: input.title,
      content: input.content,
      tags,
      pinned: input.pinned ?? false,
      source: input.source,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid memory entry."}`);
    }
    const entry = parsed.data;
    const size = entryBytes(entry);
    await this.assertWritable(target);

    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const metaDoc = await this.ctx.docs.get<MemoryMeta>(pk, keys.memoryMeta);
      const current = metaDoc?.data ?? EMPTY_META;
      if (current.purged) throw new HttpError(409, "purged", PURGED_MESSAGE);
      if (current.entries + 1 > this.limits.maxEntries) throw this.quotaError("entries");
      if (current.bytes + size > this.limits.maxBytes) throw this.quotaError("bytes");
      try {
        await this.ctx.docs.transact(pk, [
          {
            type: "put",
            sk: keys.memoryMeta,
            // A new entry takes nothing back, so the revocation version stays as it is.
            data: nextMeta(current, { entries: current.entries + 1, bytes: current.bytes + size }, false),
            condition: metaDoc ? { version: metaDoc.version } : "absent",
          },
          { type: "put", sk: keys.memoryEntry(id), data: entry, condition: "absent" },
        ]);
        this.publishChanged(target, id);
        return entry;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await pause(attempt);
      }
    }
    throw new HttpError(503, "busy", "Memory is busy with other changes. Try again.");
  }

  async update(
    target: MemoryTarget,
    entryId: string,
    patch: { title?: string; content?: string; tags?: string[]; pinned?: boolean; source?: MemorySource; ifRevision?: number },
  ): Promise<MemoryEntry> {
    if (!ENTRY_ID.test(entryId)) throw notFound("Memory entry");
    const pk = partitionKey(target);
    const normalizedTags = patch.tags !== undefined ? normalizeTags(patch.tags) : undefined;
    assertNoSecrets([patch.title, patch.content, ...(normalizedTags ?? [])], this.serverSecrets());
    await this.assertWritable(target);

    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const [entryDoc, metaDoc] = await Promise.all([
        this.ctx.docs.get<MemoryEntry>(pk, keys.memoryEntry(entryId)),
        this.ctx.docs.get<MemoryMeta>(pk, keys.memoryMeta),
      ]);
      if (!entryDoc) throw notFound("Memory entry");
      const prev = entryDoc.data;
      if (patch.ifRevision !== undefined && prev.revision !== patch.ifRevision) {
        throw new HttpError(412, "precondition_failed", "This memory was changed elsewhere. Reload to see the latest version.");
      }
      const nextRaw: MemoryEntry = {
        ...prev,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(normalizedTags !== undefined ? { tags: normalizedTags } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        revision: prev.revision + 1,
        updatedAt: Math.max(this.ctx.now(), prev.updatedAt + 1),
      };
      const parsed = MemoryEntry.safeParse(nextRaw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
        throw new HttpError(400, "invalid_request", `${where}${issue?.message ?? "Invalid memory entry."}`);
      }
      const next = parsed.data;
      const oldSize = entryBytes(prev);
      const newSize = entryBytes(next);
      const currentMeta: MemoryMeta = metaDoc?.data ?? { entries: 1, bytes: oldSize };
      if (currentMeta.purged) throw new HttpError(409, "purged", PURGED_MESSAGE);
      const nextBytes = Math.max(0, currentMeta.bytes - oldSize + newSize);
      if (nextBytes > this.limits.maxBytes) throw this.quotaError("bytes");
      // Text conversations may already hold is taken back only when the entry was pinned and what they saw changes.
      const revokes =
        prev.pinned && (!next.pinned || next.title !== prev.title || next.content !== prev.content || !sameTags(next.tags, prev.tags));

      try {
        await this.ctx.docs.transact(pk, [
          { type: "put", sk: keys.memoryEntry(entryId), data: next, condition: { version: entryDoc.version } },
          {
            type: "put",
            sk: keys.memoryMeta,
            data: nextMeta(currentMeta, { entries: currentMeta.entries, bytes: nextBytes }, revokes),
            condition: metaDoc ? { version: metaDoc.version } : "absent",
          },
        ]);
        this.publishChanged(target, entryId);
        return next;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await pause(attempt);
      }
    }
    throw new HttpError(503, "busy", "Memory is busy with other changes. Try again.");
  }

  async remove(target: MemoryTarget, entryId: string, options: { ifRevision?: number } = {}): Promise<boolean> {
    if (!ENTRY_ID.test(entryId)) return false;
    const pk = partitionKey(target);
    await this.assertWritable(target);

    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt++) {
      const [entryDoc, metaDoc] = await Promise.all([
        this.ctx.docs.get<MemoryEntry>(pk, keys.memoryEntry(entryId)),
        this.ctx.docs.get<MemoryMeta>(pk, keys.memoryMeta),
      ]);
      if (!entryDoc) return false;
      if (options.ifRevision !== undefined && entryDoc.data.revision !== options.ifRevision) {
        throw new HttpError(412, "precondition_failed", "This memory was changed elsewhere. Reload to see the latest version.");
      }
      const oldSize = entryBytes(entryDoc.data);
      const currentMeta: MemoryMeta = metaDoc?.data ?? { entries: 1, bytes: oldSize };
      try {
        await this.ctx.docs.transact(pk, [
          { type: "delete", sk: keys.memoryEntry(entryId), condition: { version: entryDoc.version } },
          {
            type: "put",
            sk: keys.memoryMeta,
            data: nextMeta(
              currentMeta,
              { entries: Math.max(0, currentMeta.entries - 1), bytes: Math.max(0, currentMeta.bytes - oldSize) },
              entryDoc.data.pinned,
            ),
            condition: metaDoc ? { version: metaDoc.version } : "absent",
          },
        ]);
        this.publishChanged(target, entryId);
        return true;
      } catch (error) {
        if (!(error instanceof ConditionFailedError)) throw error;
        await pause(attempt);
      }
    }
    throw new HttpError(503, "busy", "Memory is busy with other changes. Try again.");
  }

  async snapshot(options: { botId: string; userId?: string; maxEntries?: number; maxChars?: number }): Promise<string> {
    const maxEntries = options.maxEntries ?? 20;
    const maxChars = options.maxChars ?? 3500;
    const sections: { heading: string; entries: MemoryEntry[] }[] = [];
    // Three partitions, read side by side.
    const [userEntries, botEntries, wsEntries] = await Promise.all([
      options.userId ? this.list({ scope: "user", ownerId: options.userId }, { pinnedOnly: true, limit: maxEntries }) : [],
      this.list({ scope: "bot", botId: options.botId }, { pinnedOnly: true, limit: maxEntries }),
      this.list({ scope: "workspace" }, { pinnedOnly: true, limit: maxEntries }),
    ]);
    if (userEntries.length) sections.push({ heading: "User memory (private to this user)", entries: userEntries });
    if (botEntries.length) sections.push({ heading: "Bot memory", entries: botEntries });
    if (wsEntries.length) sections.push({ heading: "Workspace memory", entries: wsEntries });
    if (!sections.length) return "";

    const lines: string[] = [];
    let count = 0;
    let chars = 0;
    for (const section of sections) {
      const sectionLines: string[] = [];
      for (const entry of section.entries) {
        if (count >= maxEntries) break;
        const tags = entry.tags.map(flat).filter(Boolean);
        const tagText = tags.length ? ` [${tags.join(", ")}]` : "";
        const line = `- ${flat(entry.title)}${tagText}: ${flat(entry.content)}`;
        const clipped = line.length > 400 ? `${line.slice(0, 399)}…` : line;
        if (chars + clipped.length + 2 > maxChars && count > 0) break;
        sectionLines.push(clipped);
        chars += clipped.length + 1;
        count++;
      }
      if (sectionLines.length) {
        lines.push(`### ${section.heading}`, ...sectionLines);
      }
      if (count >= maxEntries) break;
    }
    return lines.join("\n");
  }

  async revocationToken(options: { botId: string; userId?: string }): Promise<string> {
    const version = async (target: MemoryTarget) =>
      (await this.ctx.docs.get<MemoryMeta>(partitionKey(target), keys.memoryMeta))?.data.revocationVersion ?? 0;
    const [user, bot, workspace] = await Promise.all([
      options.userId ? version({ scope: "user", ownerId: options.userId }) : undefined,
      version({ scope: "bot", botId: options.botId }),
      version({ scope: "workspace" }),
    ]);
    // A snapshot taken with a user's memory never matches one taken without it.
    return `${user === undefined ? "" : `u${user}.`}b${bot}.w${workspace}`;
  }

  deleteBotMemory(botId: string): Promise<MemoryPurgeResult> {
    return this.purge({ scope: "bot", botId });
  }

  deleteUserMemory(userId: string): Promise<MemoryPurgeResult> {
    return this.purge({ scope: "user", ownerId: userId });
  }

  /**
   * Empties the partition of a deleted bot or user. The tombstone goes in first: every write carries a
   * condition on `meta`, so a write racing the purge either lands before it (and is deleted below) or
   * retries, sees `purged` and stops. Entries that cannot be deleted are logged and counted, not hidden.
   */
  private async purge(target: Exclude<MemoryTarget, { scope: "workspace" }>): Promise<MemoryPurgeResult> {
    const pk = target.scope === "bot" ? keys.botMemory(target.botId) : keys.userMemory(target.ownerId);
    if (!KEY_PATTERN.test(pk)) return { deleted: 0, failed: 0 };
    const subject = target.scope === "bot" ? { botId: target.botId } : { userId: target.ownerId };

    for (let attempt = 0; ; attempt++) {
      const metaDoc = await this.ctx.docs.get<MemoryMeta>(pk, keys.memoryMeta);
      const tombstone: MemoryMeta = { ...nextMeta(metaDoc?.data ?? EMPTY_META, { entries: 0, bytes: 0 }, true), purged: true };
      try {
        await this.ctx.docs.put(pk, keys.memoryMeta, tombstone, { condition: metaDoc ? { version: metaDoc.version } : "absent" });
        break;
      } catch (error) {
        if (!(error instanceof ConditionFailedError) || attempt + 1 >= COMMIT_ATTEMPTS) throw error;
        await pause(attempt);
      }
    }

    const docs = await queryAll(this.ctx.docs, pk, { prefix: keys.memoryEntry("") });
    let failed = 0;
    for (const doc of docs) {
      try {
        await this.ctx.docs.delete(pk, doc.sk);
      } catch (error) {
        failed++;
        this.ctx.log("memory", "A memory entry could not be deleted while purging a scope.", { scope: target.scope, ...subject, entry: doc.sk, error: String(error) });
      }
    }
    if (failed) {
      this.ctx.log("memory", `${failed} of ${docs.length} memory entries were left behind by a purge.`, { scope: target.scope, ...subject });
    }
    this.publishChanged(target, "*");
    return { deleted: docs.length - failed, failed };
  }
}
