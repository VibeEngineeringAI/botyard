/**
 * The people in a conversation. Conversations carry user ids only
 * (`ownerId`, `memberIds`). Admins can turn ids into names with the
 * admin-only user list; the contract has no way for a member to look up
 * another person's name, so members see "You" and a count.
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Conversation, PublicUser } from "@botyard/core";
import { api } from "../../lib/api.ts";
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

/** Everyone in the workspace, for admins only (members get undefined and no request is made). */
export function useDirectory(): ReadonlyMap<string, PublicUser> | undefined {
  const { isAdmin } = useViewer();
  const q = useQuery({ queryKey: qk.users.list, queryFn: api.users.list, enabled: isAdmin, staleTime: 60_000, retry: false });
  return useMemo(() => (isAdmin && q.data ? new Map(q.data.items.map((u) => [u.id, u])) : undefined), [isAdmin, q.data]);
}

/** The owner first, then the other members, with the viewer marked. */
export function conversationPeople(conversation: Pick<Conversation, "ownerId" | "memberIds">, viewerId: string, directory?: ReadonlyMap<string, PublicUser>): Person[] {
  const ids = [conversation.ownerId, ...(conversation.memberIds ?? [])].filter((id): id is string => !!id);
  if (!ids.includes(viewerId)) ids.unshift(viewerId); // Chats from before accounts existed have no owner.
  const seen = new Set<string>();
  const out: Person[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const user = directory?.get(id);
    out.push({ id, name: id === viewerId ? "You" : user?.name, email: user?.email, isYou: id === viewerId, isOwner: id === conversation.ownerId });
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
