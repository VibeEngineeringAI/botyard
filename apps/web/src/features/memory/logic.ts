import { MAX_MEMORY_TAG_CHARS, MAX_MEMORY_TAGS } from "@botyard/core/rules";
import type { Bot, MemoryEntry, MemoryScope } from "@botyard/core";

export interface MemorySearch {
  scope?: MemoryScope;
  botId?: string;
  q?: string;
  tag?: string;
}

export function parseMemorySearch(search: Record<string, unknown>): MemorySearch {
  const scope = search.scope === "user" || search.scope === "bot" || search.scope === "workspace" ? search.scope : undefined;
  const botId = typeof search.botId === "string" && search.botId.trim() ? search.botId.trim() : undefined;
  const q = typeof search.q === "string" && search.q.trim() ? search.q.trim() : undefined;
  const tag = typeof search.tag === "string" && search.tag.trim() ? search.tag.trim() : undefined;
  return {
    ...(scope ? { scope } : {}),
    ...(botId ? { botId } : {}),
    ...(q ? { q } : {}),
    ...(tag ? { tag } : {}),
  };
}

/** Validates comma-separated tags without silently truncating or dropping values. */
export function validateTagsInput(raw: string): { tags: string[]; error?: string } {
  const seen = new Set<string>();
  const out: string[] = [];
  const tooLong: string[] = [];
  for (const part of raw.split(",")) {
    const tag = part.trim();
    if (!tag) continue;
    if (tag.length > MAX_MEMORY_TAG_CHARS) {
      tooLong.push(tag);
      continue;
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (tooLong.length > 0) {
    return {
      tags: out,
      error:
        tooLong.length === 1
          ? `Tag "${tooLong[0]!.slice(0, 20)}…" exceeds ${MAX_MEMORY_TAG_CHARS} characters.`
          : `${tooLong.length} tags exceed the ${MAX_MEMORY_TAG_CHARS}-character limit.`,
    };
  }
  if (out.length > MAX_MEMORY_TAGS) {
    return {
      tags: out.slice(0, MAX_MEMORY_TAGS),
      error: `Use at most ${MAX_MEMORY_TAGS} tags (you entered ${out.length}).`,
    };
  }
  return { tags: out };
}

/** Parses a comma-separated tag field into trimmed, deduplicated tags within the contract bounds. */
export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const tag = part.trim().slice(0, MAX_MEMORY_TAG_CHARS);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_MEMORY_TAGS) break;
  }
  return out;
}

export interface ProvenanceView {
  label: string;
  conversationId?: string;
}

export function formatProvenance(
  entry: MemoryEntry,
  bots: ReadonlyMap<string, Bot>,
  currentUserId: string,
): ProvenanceView {
  if (entry.source.type === "manual") {
    const by = entry.source.userId === currentUserId ? "you" : "a manager";
    const verb = entry.revision > 1 ? "Edited" : "Added";
    return { label: `${verb} manually by ${by}` };
  }
  const botName = bots.get(entry.source.botId)?.name ?? "a bot";
  const verb = entry.revision > 1 ? "Updated" : "Saved";
  return {
    label: `${verb} by ${botName}`,
    ...(entry.source.conversationId ? { conversationId: entry.source.conversationId } : {}),
  };
}

function stripOuterQuotes(value: string): string {
  const s = value.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function extractTagAndQuery(raw: string): { tag?: string; q?: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let tag: string | undefined;
  const rest: string[] = [];
  for (const tok of tokens) {
    if (!tag && /^tag:/i.test(tok)) {
      const val = stripOuterQuotes(tok.slice(4));
      if (val) {
        tag = val;
        continue;
      }
    }
    rest.push(tok);
  }
  const q = stripOuterQuotes(rest.join(" "));
  return {
    ...(tag ? { tag } : {}),
    ...(q ? { q } : {}),
  };
}

/**
 * Unescapes `//memory ...` into literal `/memory ...` text when someone wants to
 * send a message starting with `/memory` to the bot.
 */
export function unescapeMemorySlashCommand(text: string): string | null {
  const match = /^(\s*)\/(\/memory(?:\s+.*)?)$/is.exec(text);
  return match ? `${match[1]}${match[2]}` : null;
}

/** Parses a `/memory` slash command from chat composer text. Returns null for regular messages. */
export function parseMemorySlashCommand(
  text: string,
  defaultBotId?: string,
): MemorySearch | null {
  if (/^\s*\/\/memory(?:\s|$)/i.test(text)) return null;
  const trimmed = text.trim();
  const match = /^\/memory(?:\s+(.*))?$/i.exec(trimmed);
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (!rest) {
    return defaultBotId ? { scope: "bot", botId: defaultBotId } : { scope: "user" };
  }
  const [first, ...others] = rest.split(/\s+/);
  const lower = first!.toLowerCase();
  const tail = extractTagAndQuery(others.join(" "));
  if (lower === "user" || lower === "mine" || lower === "my" || lower === "me") {
    return { scope: "user", ...tail };
  }
  if (lower === "workspace" || lower === "ws") {
    return { scope: "workspace", ...tail };
  }
  if (lower === "bot") {
    return { scope: "bot", ...(defaultBotId ? { botId: defaultBotId } : {}), ...tail };
  }
  return {
    ...(defaultBotId ? { scope: "bot", botId: defaultBotId } : { scope: "user" }),
    ...extractTagAndQuery(rest),
  };
}
