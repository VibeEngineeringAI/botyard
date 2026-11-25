import { computerIdForBot, CoordinatorError, keys, type Computer, type Routine } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { queryAll, update } from "../../lib/http.ts";

/**
 * Cleanup for a bot about to be deleted. Routines are disabled through their
 * documents (they cannot be re-enabled without a bot), the complexity history
 * people built up with the bot is dropped (it only steers that bot's model
 * choice), and the computer is stopped through the coordinator without a snapshot.
 * A bot's own policy reference and pinned routing go with its record.
 */
export async function retireBot(ctx: AppContext, botId: string) {
  const history = await queryAll(ctx.docs, keys.workspace, { prefix: keys.complexityHistory("", "").slice(0, -1) });
  for (const doc of history.filter(doc => doc.sk.endsWith(`#${botId}`))) await ctx.docs.delete(doc.pk, doc.sk);
  const routines = await queryAll<Routine>(ctx.docs, keys.workspace, { prefix: keys.routine("") });
  for (const { data } of routines.filter(doc => doc.data.botId === botId && (doc.data.enabled || doc.data.nextRunAt !== undefined))) {
    await update<Routine>(ctx.docs, keys.workspace, keys.routine(data.id), current => {
      if (!current || (!current.enabled && current.nextRunAt === undefined)) return null;
      const { nextRunAt: _nextRunAt, ...rest } = current;
      return { ...rest, enabled: false, updatedAt: ctx.now() };
    });
    ctx.events.publish({ type: "routine.changed", routineId: data.id });
  }
  const coordinator = ctx.services.coordinator;
  if (!coordinator) return;
  try {
    await coordinator.stop(computerIdForBot(botId), { force: true, snapshot: false, reason: "bot-deleted" });
  } catch (error) {
    if (!(error instanceof CoordinatorError && error.code === "not_found")) throw error;
  }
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
