import { mayManage, type Bot, type MemoryEntry, type Viewer } from "@botyard/core";

/**
 * Shared memory (`bot`, `workspace`) is readable by everyone signed in, but who had it written and in
 * which conversation is not: that would tell any member who talks to which bot, and hand them the ids of
 * conversations that are not theirs. Those two fields are shown only to an admin, to the person
 * the entry came from, and (for bot memory) to whoever manages the bot. `type` and `botId` stay.
 *
 * `viewer` is whoever will read the result; leave it out when that is more than one person.
 */
export function redactProvenance(entry: MemoryEntry, viewer: Viewer | undefined, bot?: Pick<Bot, "createdBy">): MemoryEntry {
  if (entry.scope === "user") return entry;
  const { source } = entry;
  if (viewer) {
    if (viewer.role === "admin") return entry;
    if (source.userId !== undefined && source.userId === viewer.userId) return entry;
    if (entry.scope === "bot" && bot && mayManage(viewer, bot.createdBy)) return entry;
  }
  return { ...entry, source: source.type === "bot" ? { type: "bot", botId: source.botId } : { type: "manual" } };
}
