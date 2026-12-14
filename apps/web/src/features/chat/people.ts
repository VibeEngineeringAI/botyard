/**
 * The people in a conversation. Conversations carry user ids only
 * (`ownerId`, `memberIds`); `GET /api/conversations/:id/people` gives every
 * participant their names. Admins also have the user list (for emails, and as
 * a fallback on a server without the people route).
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Conversation, PublicUser } from "@botyard/core";
import { api, ApiError } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { useViewer } from "../../lib/viewer.tsx";

export interface Person {
  id: string;
  /** "You", a name (admins), or undefined when the name isn't available. */
  name?: string;
  email?: string;
  isYou: boolean;
  isOwner: boolean;
}

/**
 * Everyone in the workspace, for admins only (members get undefined and no request is made).
 * `needed`: false until something on screen would show it, so nothing is asked for before then;
 * a list already loaded is still returned.
 */
export function useDirectory(needed = true): ReadonlyMap<string, PublicUser> | undefined {
  const { isAdmin } = useViewer();
  const q = useQuery({ queryKey: qk.users.list, queryFn: api.users.list, enabled: isAdmin && needed, staleTime: 60_000, retry: false });
  return useMemo(() => (isAdmin && q.data ? new Map(q.data.items.map((u) => [u.id, u])) : undefined), [isAdmin, q.data]);
}

export type PeopleNames = ReadonlyMap<string, string> & {
  /** The route answered (a failed refresh keeps its last answer): someone it does not list has left the chat. */
  loaded: boolean;
  /** The route failed: names are unknown, not gone. */
  failed: boolean;
  retry: () => void;
};

/**
 * Whether the admin directory is needed to name the people with these ids: someone other than
 * the viewer whom the conversation's own people route did not name. In a group this waits only
 * while that route is still loading; once it has answered or failed, the directory is the fallback.
 */
export function namesMissing(
  ids: Iterable<string | undefined>,
  viewerId: string,
  names: ReadonlyMap<string, string> & Pick<PeopleNames, "loaded" | "failed">,
  isGroup: boolean,
): boolean {
  if (isGroup && !names.loaded && !names.failed) return false;
  for (const id of ids) if (id && id !== viewerId && !names.has(id)) return true;
  return false;
}

/**
 * Names of the people in a conversation, by user id, from the participants'
 * own route. Empty for direct chats (no one else is in them), while loading
 * and when the lookup failed.
 */
export function usePeopleNames(conversation: Pick<Conversation, "id" | "kind">): PeopleNames {
  const q = useQuery({
    queryKey: qk.conversations.people(conversation.id),
    queryFn: async () => {
      try {
        return (await api.conversations.people(conversation.id)).items;
      } catch (err) {
        // A server without the route yet: names fall back to the admin directory.
        if (err instanceof ApiError && err.isNotFound) return [];
        throw err;
      }
    },
    enabled: conversation.kind === "group",
    staleTime: 60_000,
    retry: false,
  });
  const { data, isError, refetch } = q;
  return useMemo(
    () => Object.assign(new Map((data ?? []).map((p) => [p.id, p.name])), { loaded: data !== undefined, failed: isError, retry: () => void refetch() }),
    [data, isError, refetch],
  );
}

/**
 * What to call another person in a group: their name from the people route,
 * else from the admin directory (also when the route failed). The route alone
 * decides membership: "A former member" only once it answered without them.
 * "…" (wait) only while the route is still loading; once it failed, the
 * directory or "Someone" stands in, and `names.retry` asks again.
 */
export function personLabel(id: string, names: PeopleNames, directory?: ReadonlyMap<string, PublicUser>): string {
  const name = names.get(id) ?? directory?.get(id)?.name;
  if (name) return name;
  if (names.loaded) return "A former member";
  if (!names.failed) return "…";
  return "Someone";
}

/** The owner first, then the other members, with the viewer marked. */
export function conversationPeople(
  conversation: Pick<Conversation, "ownerId" | "memberIds">,
  viewerId: string,
  directory?: ReadonlyMap<string, PublicUser>,
  names: ReadonlyMap<string, string> = new Map(),
): Person[] {
  const ids = [conversation.ownerId, ...(conversation.memberIds ?? [])].filter((id): id is string => !!id);
  if (!ids.includes(viewerId)) ids.unshift(viewerId); // Chats from before accounts existed have no owner.
  const seen = new Set<string>();
  const out: Person[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const user = directory?.get(id);
    out.push({ id, name: id === viewerId ? "You" : (names.get(id) ?? user?.name), email: user?.email, isYou: id === viewerId, isOwner: id === conversation.ownerId });
  }
  return out;
}

/** "You", "You and Sam", "You and 2 others". */
export function peopleLabel(people: Person[]): string {
  const others = people.filter((p) => !p.isYou);
  if (others.length === 0) return "You";
  if (others.length === 1 && others[0]!.name) return `You and ${others[0]!.name}`;
  return `You and ${others.length} ${others.length === 1 ? "other" : "others"}`;
}

/**
 * The addresses a "no account uses …" answer names. The server rejects unknown
 * addresses by name in its message; each one it names is shown next to that
 * address. Empty when the message names none of them.
 */
export function unknownAddresses(err: unknown, emails: string[]): string[] {
  if (!(err instanceof ApiError) || err.status >= 500) return [];
  const text = err.message.toLowerCase();
  return emails.filter((e) => text.includes(e.toLowerCase()));
}

export function parseEmails(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter((s) => /^[^@\s]+@[^@\s]+$/.test(s)))];
}

/**
 * The server's own rule for one address (`ConversationInput.memberEmails`, zod's email pattern), so the
 * dialog never sends what the server would refuse. A copy, because reading it from core's schema would
 * load zod and every schema with this page; people.test.ts checks it against the schema.
 */
const SERVER_EMAIL = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;
export const isServerEmail = (email: string): boolean => SERVER_EMAIL.test(email);
/** `ConversationInput.memberEmails` takes at most this many addresses. */
export const MAX_PEOPLE_BY_EMAIL = 50;

export interface RecipientCheck {
  /** Valid addresses, lowercased, each once, in the order typed. */
  emails: string[];
  /** Tokens that are not email addresses, as typed, each once. */
  invalid: string[];
  /** Valid addresses typed more than once (they are sent once). */
  duplicates: string[];
  /** More addresses than one request may carry. */
  tooMany: boolean;
}

/**
 * Every token typed or pasted into an "Add people by email" field, sorted into
 * what will be sent and what will not. Entries are separated by commas,
 * semicolons or line breaks, and the addresses in one entry by spaces. An
 * entry shaped `Sam Reyes <sam@example.com>` or `"Reyes, Sam" <sam@…>` counts
 * as its address; any other text is checked as an address in its own right,
 * so nothing typed is ever dropped without being named.
 */
export function checkRecipients(text: string): RecipientCheck {
  const tokens = splitEntries(text).flatMap(entryTokens);
  const emails: string[] = [];
  const invalid: string[] = [];
  const duplicates: string[] = [];
  for (const token of tokens) {
    const email = token.toLowerCase();
    if (!isServerEmail(email)) {
      if (!invalid.includes(token)) invalid.push(token);
    } else if (emails.includes(email)) {
      if (!duplicates.includes(email)) duplicates.push(email);
    } else {
      emails.push(email);
    }
  }
  return { emails, invalid, duplicates, tooMany: emails.length > MAX_PEOPLE_BY_EMAIL };
}

/** What stops a recipient list from being sent, as one sentence; undefined when it can be sent. */
export function recipientProblem(check: RecipientCheck): string | undefined {
  if (check.invalid.length === 1) return `“${check.invalid[0]}” is not an email address. Fix or remove it.`;
  if (check.invalid.length > 1) return `These are not email addresses: ${check.invalid.map((t) => `“${t}”`).join(", ")}. Fix or remove them.`;
  if (check.tooMany) return `You can add up to ${MAX_PEOPLE_BY_EMAIL} people at once; this lists ${check.emails.length}.`;
  return undefined;
}

/** Split on `,` `;` and line breaks, except inside double quotes or angle brackets. */
function splitEntries(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let bracketed = false;
  for (const ch of text) {
    if (ch === '"' && !bracketed) quoted = !quoted;
    else if (ch === "<" && !quoted) bracketed = true;
    else if (ch === ">" && !quoted) bracketed = false;
    if (!quoted && !bracketed && /[,;\r\n]/.test(ch)) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

/** A word that reads as an address or a domain, so it cannot be part of someone's display name. */
const addressLike = /@|\w\.\w/;

function entryTokens(entry: string): string[] {
  const named = /^\s*(?:"([^"]*)"|([^"<>]*?))\s*<([^<>]*)>\s*$/.exec(entry);
  if (named) {
    const [, quotedName, bareName = "", address = ""] = named;
    const nameWords = bareName.split(/\s+/).filter(Boolean);
    const addr = address.trim() || `<${address}>`;
    if (quotedName !== undefined || !nameWords.some((w) => addressLike.test(w))) return [addr];
    // "alice@example.com Bob <bob@…>": the words before the brackets are not a name; check each one.
    return [...nameWords, addr];
  }
  // A lone `<addr>` among other words still counts as its address.
  // Splitting on separators again covers an unclosed quote or bracket that kept the rest of the text in one entry.
  return entry
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map((w) => /^<[^<>]+>$/.test(w) ? w.slice(1, -1) : w);
}
