/**
 * Bot tools for reading and managing layered structured memory, plus boundary-scoped
 * prompt-cache-safe snapshots captured at conversation start or compaction checkpoint and
 * re-captured only when text they hold has been revoked.
 */
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import {
  ConditionFailedError,
  keys,
  mayManage,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_TAG_CHARS,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_CHARS,
  MemoryScope,
  type Bot,
  type Conversation,
  type MemoryEntry,
  type MemoryService,
  type MemoryTarget,
  type Viewer,
} from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { redactProvenance } from "../memory/provenance.ts";
import { ToolError } from "./tools.ts";

export interface MemoryToolsOptions {
  memory: MemoryService;
  bot: Bot;
  conversation: Conversation;
  mode: "interactive" | "unattended";
  /** Single user whose private `user` memory is accessible (direct chat owner or enabled run owner). Never set for groups or bot-dm. */
  owner?: Viewer;
  /** The person initiating this turn (viewer in interactive chats, run owner in unattended runs). */
  actor?: Viewer;
  /** Checks whether text contains a decrypted credential from an installed MCP server. */
  containsCredential?: (value: unknown) => boolean;
}

interface StoredSnapshot {
  text: string;
  capturedAt: number;
  /** `MemoryService.revocationToken` when `text` was captured. Absent on snapshots from before revocation was tracked. */
  revocationToken?: string;
}

/**
 * What a tool result says about an entry. The result is stored in the conversation, so who a shared entry
 * came from is shown as it would be to `reader`: the one person the conversation belongs to, or nobody when
 * several people read it.
 */
function summarizeEntry(stored: MemoryEntry, reader: Viewer | undefined, bot: Bot) {
  const entry = redactProvenance(stored, reader, bot);
  return {
    id: entry.id,
    scope: entry.scope,
    title: entry.title,
    content: entry.content,
    tags: entry.tags,
    pinned: entry.pinned,
    revision: entry.revision,
    source: entry.source,
    updatedAt: entry.updatedAt,
  };
}

function resolveReadTargets(
  options: MemoryToolsOptions,
  scope: MemoryScope | undefined,
): MemoryTarget[] {
  if (scope === "user") {
    if (!options.owner) {
      throw new ToolError("Private user memory is not available in this conversation.");
    }
    return [{ scope: "user", ownerId: options.owner.userId }];
  }
  if (scope === "bot") {
    return [{ scope: "bot", botId: options.bot.id }];
  }
  if (scope === "workspace") {
    return [{ scope: "workspace" }];
  }
  const targets: MemoryTarget[] = [];
  if (options.owner) targets.push({ scope: "user", ownerId: options.owner.userId });
  targets.push({ scope: "bot", botId: options.bot.id });
  targets.push({ scope: "workspace" });
  return targets;
}

function resolveWriteTarget(options: MemoryToolsOptions, scope: MemoryScope): MemoryTarget {
  if (scope === "user") {
    if (!options.owner) {
      throw new ToolError("Private user memory is not available in this conversation.");
    }
    return { scope: "user", ownerId: options.owner.userId };
  }
  if (scope === "bot") {
    if (!options.actor || !mayManage(options.actor, options.bot.createdBy)) {
      throw new ToolError("Only this bot's creator or an admin can change its bot memory.");
    }
    if (options.bot.archived) {
      throw new ToolError(`${options.bot.name} is archived, so its memory cannot be changed.`);
    }
    return { scope: "bot", botId: options.bot.id };
  }
  // Workspace memory: never mutable by unattended runs, and only editable by admins interactively.
  if (options.mode === "unattended" || options.conversation.kind === "run" || options.conversation.kind === "bot-dm") {
    throw new ToolError("Unattended runs cannot modify workspace memory.");
  }
  if (options.actor?.role !== "admin") {
    throw new ToolError("Only an admin can change workspace memory.");
  }
  return { scope: "workspace" };
}

export function memoryTools(options: MemoryToolsOptions): ToolSet {
  const { memory, bot, conversation, owner, actor, containsCredential } = options;
  // Everyone in a group chat reads the tool results, so provenance is shown to none of them.
  const reader = conversation.kind === "group" ? undefined : actor;
  const summarize = (entry: MemoryEntry) => summarizeEntry(entry, reader, bot);
  const readableScopes: MemoryScope[] = [
    ...(owner ? (["user"] as const) : []),
    "bot",
    "workspace",
  ];

  return {
    memory_list: tool({
      description:
        "List saved memories from readable scopes (user, bot, workspace). Returns pinned entries first, then newest.",
      inputSchema: z.object({
        scope: MemoryScope.optional().describe("Limit to one scope: 'user', 'bot', or 'workspace'. Omit to list all readable scopes."),
        tag: z.string().trim().max(MAX_MEMORY_TAG_CHARS).optional().describe("Only entries with this tag."),
        pinnedOnly: z.boolean().optional().describe("Only pinned entries."),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum entries to return (default 20)."),
      }),
      execute: async ({ scope, tag, pinnedOnly, limit }) => {
        const targets = resolveReadTargets(options, scope);
        const batches = await Promise.all(
          targets.map((target) =>
            memory.list(target, {
              ...(tag ? { tag } : {}),
              ...(pinnedOnly ? { pinnedOnly } : {}),
              limit,
            }),
          ),
        );
        const merged = batches
          .flat()
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
          .slice(0, limit);
        return { scopes: readableScopes, items: merged.map(summarize) };
      },
    }),

    memory_search: tool({
      description:
        "Search saved memories by keyword across titles, content, and tags.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).describe("Search terms to match against memory titles, content, or tags."),
        scope: MemoryScope.optional().describe("Limit search to one scope ('user', 'bot', or 'workspace')."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      execute: async ({ query, scope, limit }) => {
        const targets = resolveReadTargets(options, scope);
        const batches = await Promise.all(
          targets.map((target) => memory.list(target, { q: query, limit })),
        );
        const merged = batches
          .flat()
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
          .slice(0, limit);
        return { query, scopes: readableScopes, items: merged.map(summarize) };
      },
    }),

    memory_write: tool({
      description:
        "Save a lasting fact, preference, or convention to structured memory (create new, or pass `id` to update an existing entry). Never store secrets, passwords, API keys, or tokens.",
      inputSchema: z.object({
        scope: MemoryScope.describe("Target scope: 'user' (private to this user), 'bot' (shared for this bot, requires bot manager), or 'workspace' (shared workspace-wide, admin only in interactive chat)."),
        id: z.string().trim().min(1).max(80).optional().describe("Existing memory entry id to update. Omit to create a new entry."),
        title: z.string().trim().min(1).max(MAX_MEMORY_TITLE_CHARS).describe("Short heading for this memory."),
        content: z.string().trim().min(1).max(MAX_MEMORY_CONTENT_CHARS).describe("Plain-text lasting fact, preference, or convention. Never include credentials or secrets."),
        tags: z.array(z.string().trim().min(1).max(MAX_MEMORY_TAG_CHARS)).max(MAX_MEMORY_TAGS).optional(),
        pinned: z.boolean().optional().describe("Pin to include in new conversation snapshots."),
      }),
      execute: async ({ scope, id, title, content, tags, pinned }) => {
        if (containsCredential?.([title, content, tags])) {
          throw new ToolError("The memory text contained a stored credential and was rejected. Never store secrets in memory.");
        }
        const target = resolveWriteTarget(options, scope);
        const source = {
          type: "bot" as const,
          botId: bot.id,
          conversationId: conversation.id,
          ...(actor ? { userId: actor.userId } : {}),
        };
        if (id) {
          const updated = await memory.update(target, id, {
            title,
            content,
            ...(tags !== undefined ? { tags } : {}),
            ...(pinned !== undefined ? { pinned } : {}),
            source,
          });
          return { action: "updated" as const, entry: summarize(updated) };
        }
        const created = await memory.create(target, {
          title,
          content,
          ...(tags !== undefined ? { tags } : {}),
          ...(pinned !== undefined ? { pinned } : {}),
          source,
        });
        return { action: "created" as const, entry: summarize(created) };
      },
    }),

    memory_delete: tool({
      description: "Delete an outdated or incorrect memory entry by scope and id.",
      inputSchema: z.object({
        scope: MemoryScope.describe("The scope the entry belongs to ('user', 'bot', or 'workspace')."),
        id: z.string().trim().min(1).max(80).describe("The id of the memory entry to delete."),
      }),
      execute: async ({ scope, id }) => {
        const target = resolveWriteTarget(options, scope);
        const removed = await memory.remove(target, id);
        if (!removed) throw new ToolError("That memory entry was not found.");
        return { deleted: true as const, scope, id };
      },
    }),
  };
}

/**
 * The pinned-memory snapshot a turn injects for `(conversation, bot, boundary)`.
 *
 * It is captured once per boundary and stored under `memsnap#<botId>#<boundary>`, so every turn until
 * the next compaction checkpoint sees the exact same bytes (keeping provider prompt caches warm). Even
 * an empty snapshot is recorded, so pinning a memory mid-conversation does not shift the prompt prefix
 * on the next turn.
 *
 * The one thing that replaces a stored snapshot is revocation: when a pinned entry it may hold was
 * edited, unpinned or deleted (or a whole scope purged), the scopes' revocation token no longer matches
 * the one stored with the snapshot, and the text is captured afresh. Taken-back text is then gone from
 * the next prompt instead of being repeated until the next checkpoint. Additions never change the token.
 *
 * Capturing a new boundary deletes the bot's snapshots of earlier boundaries in this conversation.
 *
 * Untrusted webhook runs omit private `user` memory from the auto-injected snapshot to limit
 * accidental prompt-injection exfiltration.
 */
export async function loadOrCaptureMemorySnapshot(
  ctx: AppContext,
  options: {
    memory: MemoryService;
    conversationId: string;
    botId: string;
    ownerId?: string;
    boundary: string;
    webhookTriggered: boolean;
  },
): Promise<string> {
  const pk = keys.messages(options.conversationId);
  const sk = keys.memorySnapshot(options.botId, options.boundary);
  const scopes = {
    botId: options.botId,
    ...(options.ownerId && !options.webhookTriggered ? { userId: options.ownerId } : {}),
  };
  // Read before the entries: a revocation that lands in between leaves a token older than the text,
  // which costs one extra capture on the next turn and never keeps revoked text.
  const token = await options.memory.revocationToken(scopes);
  const existing = await ctx.docs.get<StoredSnapshot>(pk, sk);
  if (existing && existing.data.revocationToken === token) return existing.data.text;

  const text = await options.memory.snapshot(scopes);
  const fresh: StoredSnapshot = { text, capturedAt: ctx.now(), revocationToken: token };
  try {
    await ctx.docs.put<StoredSnapshot>(pk, sk, fresh, { condition: existing ? { version: existing.version } : "absent" });
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) throw error;
    // Another process captured this boundary at the same moment. Its copy is used only if it is as recent as ours.
    const theirs = await ctx.docs.get<StoredSnapshot>(pk, sk);
    return theirs?.data.revocationToken === token ? theirs.data.text : text;
  }
  if (!existing) await dropSupersededSnapshots(ctx, pk, options.botId, sk);
  return text;
}

/** Deletes a bot's snapshots of earlier boundaries, so a long conversation keeps one per bot, not one per checkpoint. */
async function dropSupersededSnapshots(ctx: AppContext, pk: string, botId: string, currentSk: string): Promise<void> {
  try {
    const stale = await queryAll(ctx.docs, pk, { prefix: keys.memorySnapshot(botId, "") });
    for (const doc of stale) {
      if (doc.sk !== currentSk) await ctx.docs.delete(pk, doc.sk);
    }
  } catch (error) {
    // Leftovers are only clutter (the next boundary tries again); the turn that is waiting matters more.
    ctx.log("chat", "superseded memory snapshots could not be removed", { botId, error: String(error) });
  }
}
