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
