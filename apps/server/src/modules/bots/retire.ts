import { botUpdatedAt, ConditionFailedError, computerIdForBot, CoordinatorError, keys, type Bot, type Computer, type Routine } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";
import { listConversations, requestStop } from "../chat/store.ts";
import { nextTime, schedule } from "../routines/cron.ts";
import { changeWorkspace } from "./workspace.ts";

const listRoutines = (ctx: AppContext) => queryAll<Routine>(ctx.docs, keys.workspace, { prefix: keys.routine("") });

/**
 * Cleanup for a bot about to be deleted. Routines are disabled through their
 * documents (they cannot be re-enabled without a bot), the complexity history
 * people built up with the bot is dropped (it only steers that bot's model
 * choice), and the computer is stopped through the coordinator without a snapshot.
 * A turn it is answering is stopped, and so is any turn in a group chat it is in:
 * those chats are read-only from now on (the chat module refuses new turns there).
 * A bot's own policy reference and pinned routing go with its record.
 */
export async function retireBot(ctx: AppContext, botId: string, by: string) {
  for (const conversation of await listConversations(ctx)) {
    if (!conversation.botIds.includes(botId)) continue;
    // Asked of the turn the stop names, so a direct chat's next turn is not mistaken for this bot's.
    await requestStop(ctx, conversation.id, by, turn => conversation.kind === "group" || turn.botId === botId);
  }
  const history = await queryAll(ctx.docs, keys.workspace, { prefix: keys.complexityHistory("", "").slice(0, -1) });
  for (const doc of history.filter(doc => doc.sk.endsWith(`#${botId}`))) await ctx.docs.delete(doc.pk, doc.sk);
  const routines = await listRoutines(ctx);
  for (const { data } of routines.filter(doc => doc.data.botId === botId && (doc.data.enabled || doc.data.nextRunAt !== undefined))) {
    await update<Routine>(ctx.docs, keys.workspace, keys.routine(data.id), current => {
      if (!current || (!current.enabled && current.nextRunAt === undefined)) return null;
      const { nextRunAt: _nextRunAt, ...rest } = current;
      return { ...rest, enabled: false, updatedAt: ctx.now() };
    });
    ctx.events.publish({ type: "routine.changed", routineId: data.id });
  }
  await stopComputer(ctx, botId, { force: true, snapshot: false, reason: "bot-deleted" });
}

async function stopComputer(ctx: AppContext, botId: string, options: { force: boolean; snapshot: boolean; reason: string; whileArchived?: number }) {
  const coordinator = ctx.services.coordinator;
  if (!coordinator) return;
  try {
    await coordinator.stop(computerIdForBot(botId), options);
  } catch (error) {
    if (!(error instanceof CoordinatorError && error.code === "not_found")) throw error;
  }
}

/**
 * Whether a cleanup is still acting for the archive it was started for. A cleanup
 * is bound to one archive (its `archived.at`): once the bot is restored, or
 * archived again, a late one stops and leaves the bot to whoever changed it last.
 */
const isArchive = (bot: Bot | null | undefined, archivedAt: number) => bot?.archived?.at === archivedAt;

/** How an archive or restore cleanup ended: it finished, or the bot changed state under it and it stopped. */
export type Cleanup = "done" | "superseded";

/**
 * Changes one routine only while its bot is in the state the caller acts for,
 * in one transaction with a check on the bot's version, so a restore racing an
 * archive (or the reverse) cannot leave routines paused on a live bot or running
 * for an archived one. Returns whether it wrote.
 */
async function changeRoutineWhile(ctx: AppContext, botId: string, routineId: string, holds: (bot: Bot) => boolean, change: (routine: Routine) => Routine | null) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const [bot, doc] = await Promise.all([
      ctx.docs.get<Bot>(keys.workspace, keys.bot(botId)),
      ctx.docs.get<Routine>(keys.workspace, keys.routine(routineId)),
    ]);
    if (!bot || !doc || !holds(bot.data)) return false;
    const next = change(doc.data);
    if (!next) return false;
    try {
      await ctx.docs.transact(keys.workspace, [
        { type: "check", sk: keys.bot(botId), condition: { version: bot.version } },
        { type: "put", sk: keys.routine(routineId), data: next, condition: { version: doc.version } },
      ]);
      return true;
    } catch (error) {
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  throw new Error("The bot's routines kept changing while they were being updated. Try again.");
}

/** Pauses an enabled routine while its bot is still in archive `archivedAt`, marking it so a restore turns it back on. */
async function pauseRoutine(ctx: AppContext, botId: string, routineId: string, archivedAt: number) {
  const paused = await changeRoutineWhile(ctx, botId, routineId, bot => isArchive(bot, archivedAt), current => {
    if (current.botId !== botId || !current.enabled) return null;
    const { nextRunAt: _nextRunAt, ...rest } = current;
    return { ...rest, enabled: false, pausedByArchive: true, updatedAt: ctx.now() };
  });
  if (paused) ctx.events.publish({ type: "routine.changed", routineId });
}

/** Turns back on a routine an archive paused, while its bot is not archived. One someone changed since has lost its mark and stays as they left it. */
async function resumeRoutine(ctx: AppContext, botId: string, routineId: string) {
  const resumed = await changeRoutineWhile(ctx, botId, routineId, bot => bot.archived === undefined, current => {
    if (current.botId !== botId || !current.pausedByArchive) return null;
    const { pausedByArchive: _paused, nextRunAt: _nextRunAt, ...rest } = current;
    const now = ctx.now();
    const next: Routine = { ...rest, enabled: true, updatedAt: now };
    if (next.trigger.type === "schedule") next.nextRunAt = nextTime(schedule(next.trigger.cron, next.trigger.timezone), now);
    return next;
  });
  if (resumed) ctx.events.publish({ type: "routine.changed", routineId });
}

/**
 * What archive `archivedAt` does besides marking the bot: a turn the bot is
 * answering is stopped, its enabled routines are paused (and marked, so a
 * restore turns back on only those), and its computer is stopped with a
 * snapshot so a restore gets its files back. Safe to run again. Each step first
 * checks the bot is still in that archive, so a cleanup that runs late, after a
 * restore, leaves the restored bot's new chats and computer alone.
 */
export async function shelveBot(ctx: AppContext, botId: string, by: string, archivedAt: number): Promise<Cleanup> {
  const current = async () => isArchive((await ctx.docs.get<Bot>(keys.workspace, keys.bot(botId)))?.data, archivedAt);
  // A turn the bot is answering right now is stopped, on whichever server runs it. Only one it
  // answers that began before this archive: archived bots start no turns, so a later one belongs
  // to a restore that came since. (A turn whose start the lock does not tell is stopped while the
  // bot is still in this archive.)
  for (const conversation of await listConversations(ctx)) {
    if (!conversation.botIds.includes(botId)) continue;
    if (!(await current())) return "superseded";
    await requestStop(ctx, conversation.id, by, turn => turn.botId === botId && (turn.startedAt ?? archivedAt) <= archivedAt);
  }
  for (const { data } of await listRoutines(ctx)) {
    if (data.botId === botId && data.enabled) await pauseRoutine(ctx, botId, data.id, archivedAt);
  }
  if (!(await current())) return "superseded";
  // Forced, so the stopped turn's lease does not keep it up, yet bound to this archive: the coordinator
  // checks the bot in the same write that starts the stop, so a restore that lands first keeps its
  // computer and the leases its new chats hold. A lease renewed meanwhile fails that write; try again.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await stopComputer(ctx, botId, { force: true, snapshot: true, reason: "bot-archived", whileArchived: archivedAt });
      return "done";
    } catch (error) {
      if (error instanceof CoordinatorError && error.code === "superseded") return "superseded";
      // Run by another host: that host's sweep stops it, bound to this archive the same way.
      if (error instanceof CoordinatorError && error.code === "not_running") return "done";
      if (!(error instanceof ConditionFailedError)) throw error;
    }
  }
  // Still changing after every try: the coordinator's sweep stops it, bound to the archive as here.
  ctx.log("bots", "An archived bot's computer kept changing, so the coordinator's sweep will stop it.", { botId });
  return "done";
}

/** Turns back on the routines that archiving paused. Safe to run again. The computer starts on its next use. */
export async function unshelveBot(ctx: AppContext, botId: string): Promise<Cleanup> {
  for (const { data } of await listRoutines(ctx)) {
    if (data.botId === botId && data.pausedByArchive) await resumeRoutine(ctx, botId, data.id);
  }
  return (await ctx.docs.get<Bot>(keys.workspace, keys.bot(botId)))?.data.archived ? "superseded" : "done";
}

/**
 * Finishes archive and restore cleanups that stopped part-way (a failed scan,
 * a server that went down) from what is stored, so it survives restarts and
 * needs no record of its own: an archived bot's enabled routines are paused for
 * the archive it is in now, and a live bot's routines an archive paused are
 * turned back on. Every write checks the bot in the same transaction, so it is
 * safe beside requests and on several servers at once. Computers are left to
 * the coordinator's sweep, which stops archived bots' computers.
 */
export async function finishArchiveCleanups(ctx: AppContext) {
  const bots = new Map((await queryAll<Bot>(ctx.docs, keys.workspace, { prefix: keys.bot("") })).map(doc => [doc.data.id, doc.data]));
  for (const { data } of await listRoutines(ctx)) {
    const bot = bots.get(data.botId);
    if (!bot) continue;
    // One routine that cannot be changed (a write that keeps losing races, a schedule that no longer
    // parses) is logged and left for the next pass; it must not hold up every other bot's.
    try {
      if (bot.archived && data.enabled) await pauseRoutine(ctx, bot.id, data.id, bot.archived.at);
      else if (!bot.archived && data.pausedByArchive) await resumeRoutine(ctx, bot.id, data.id);
    } catch (error) {
      ctx.log("bots", "Could not pause or resume a routine for its bot's archive.", { routineId: data.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/**
 * Deletes a bot for good. It first marks the bot archived with its time already
 * up: from then on it cannot be restored, and if this process stops part-way the
 * purge finishes the job. Then the cleanup above, the computer's record and saved
 * disk, and last the bot record. `still` must hold for the bot when it is claimed
 * and when its record is deleted (the purge passes "still expired", so a restore
 * that lands first keeps the bot). Returns false when there was nothing to delete.
 */
export async function deleteBot(ctx: AppContext, botId: string, by: { userId: string; name: string }, still: (bot: Bot) => boolean = () => true) {
  const sk = keys.bot(botId);
  const due = (bot: Bot) => bot.archived !== undefined && bot.archived.purgeAt <= ctx.now();
  const claimed = await update<Bot>(ctx.docs, keys.workspace, sk, current => {
    if (!current || !still(current) || due(current)) return null;
    const now = ctx.now();
    return { ...current, archived: { at: current.archived?.at ?? botUpdatedAt(current, now), by: by.userId, byName: by.name, purgeAt: now }, updatedAt: botUpdatedAt(current, now) };
  });
  if (!claimed || !still(claimed) || !due(claimed)) return false;
  // Cleanup can take time or fail after this bot has already become archived.
  ctx.events.publish({ type: "bot.changed", botId });
  await retireBot(ctx, botId, by.userId);
  await removeComputerRecord(ctx, botId);
  return changeWorkspace(ctx, async () => {
    const doc = await ctx.docs.get<Bot>(keys.workspace, sk);
    if (!doc || !still(doc.data) || !due(doc.data)) return { ops: [], result: false };
    return { ops: [{ type: "delete", sk, condition: { version: doc.version } }], result: true };
  });
}

/** Deletes every archived bot whose 30 days are up. Several servers may run it at once; each bot is deleted once. */
export async function purgeArchivedBots(ctx: AppContext): Promise<string[]> {
  const now = ctx.now();
  const expired = (bot: Bot) => bot.archived !== undefined && bot.archived.purgeAt <= now;
  const due = (await queryAll<Bot>(ctx.docs, keys.workspace, { prefix: keys.bot("") })).map(doc => doc.data).filter(expired);
  const purged: string[] = [];
  for (const bot of due) {
    if (await deleteBot(ctx, bot.id, { userId: bot.archived!.by, name: bot.archived!.byName }, expired)) {
      purged.push(bot.id);
      ctx.events.publish({ type: "bot.changed", botId: bot.id });
    }
  }
  return purged;
}

/** Removes a stopped computer's record, saved disk and local disk folder once its bot is gone. */
export async function removeComputerRecord(ctx: AppContext, botId: string) {
  const coordinator = ctx.services.coordinator;
  if (coordinator?.remove) return coordinator.remove(computerIdForBot(botId));
  const doc = await ctx.docs.get<Computer>(keys.workspace, keys.computer(computerIdForBot(botId)));
  if (!doc || (doc.data.state !== "stopped" && doc.data.state !== "failed")) return;
  await ctx.docs.delete(doc.pk, doc.sk, { condition: { version: doc.version } });
  if (doc.data.lastSnapshot) await ctx.objects.delete(doc.data.lastSnapshot.key);
}
