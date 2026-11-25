import { createHash } from "node:crypto";
import { CompactionSettings, forMemberMessage, keys, type CompactOptions, type Compactor, type Conversation } from "@botyard/core";
import { z } from "zod";
import { HttpError, need, type AppContext, type ServerModule } from "../../context.ts";
import { conversationFor, isAdmin, requireAdmin } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { compact, rebuildCheckpoint } from "./compact.ts";
import { chain, context, conversationDoc, setPin } from "./store.ts";
export { rebuildCheckpoint } from "./compact.ts";

async function manualOptions(ctx: AppContext, conversation: Conversation) {
  const botId = conversation.botIds[0]!;
  const policy = await ctx.services.models?.policyForBot(botId);
  return { botId, settings: policy?.compaction ?? CompactionSettings.parse({}), budgetTokens: 0 };
}

function requireResult<T>(result: T | null) {
  if (!result) throw new HttpError(409, "nothing_to_compact", "There is nothing to compact.");
  return result;
}

interface Payload { conversationId: string; options: CompactOptions; expectedPointer: string | null }

export default {
  name: "compaction",
  setup(app, ctx) {
    ctx.services.compactor = {
      contextFor: async (id: string) => context(ctx, (await conversationDoc(ctx, id)).data),
      compact: (id, options) => compact(ctx, id, options),
      async schedule(conversationId, options) {
        const newest = await ctx.docs.query(keys.messages(conversationId), { prefix: keys.message(""), limit: 1, reverse: true });
        if (!newest.items.length) return;
        const id = createHash("sha256").update(JSON.stringify([conversationId, newest.items[0]!.sk])).digest("hex");
        const doc = await conversationDoc(ctx, conversationId);
        await need(ctx, "queue").enqueue<Payload>("compaction", {
          conversationId, options, expectedPointer: doc.data.latestCheckpointId ?? null,
        }, { id });
      },
    } satisfies Compactor;
    let worker: { stop(): Promise<void> } | undefined;
    let retry: NodeJS.Timeout | undefined;
    const start = () => {
      if (!ctx.services.queue) {
        retry = setTimeout(start, 250).unref();
        return;
      }
      worker = ctx.services.queue.process<Payload>("compaction", async ({ payload }) => {
        // A worker can crash after linking the checkpoint but before acknowledging.
        // Check the scheduled pointer under the lease so redelivery cannot roll it again.
        const policy = await ctx.services.models?.policyForBot(payload.options.botId);
        if (!payload.options.settings.enabled || policy?.compaction.enabled === false) return;
        await compact(ctx, payload.conversationId, { ...payload.options, reason: "threshold" }, {
          expectedPointer: payload.expectedPointer,
        });
      });
    };
    start();
    ctx.onShutdown(async () => {
      clearTimeout(retry);
      await worker?.stop();
    });

    app.get("/api/conversations/:id/checkpoints", async c =>
      c.json({ items: await chain(ctx, await conversationFor(ctx, c, c.req.param("id"))) }));
    app.post("/api/conversations/:id/compact", async c => {
      const conversation = await conversationFor(ctx, c, c.req.param("id"));
      const options = await manualOptions(ctx, conversation);
      return c.json(requireResult(await compact(ctx, conversation.id, { ...options, reason: "manual", force: true }, "manual")));
    });
    app.post("/api/conversations/:id/checkpoints/rebuild", async c => {
      const conversation = await conversationFor(ctx, c, c.req.param("id"));
      return c.json(requireResult(await rebuildCheckpoint(ctx, conversation.id, await manualOptions(ctx, conversation), c.req.raw.signal)));
    });
    app.put("/api/conversations/:id/messages/:messageId/pin", async c => {
      const id = c.req.param("id");
      await conversationFor(ctx, c, id);
      const { pinned } = await readJson(c, z.object({ pinned: z.boolean() }));
      const message = await setPin(ctx, id, c.req.param("messageId"), pinned);
      return c.json(isAdmin(c) ? message : forMemberMessage(message));
    });
    app.get("/api/routing/checkpoints", async c => {
      requireAdmin(c);
      const id = c.req.query("conversationId");
      if (!id) throw new HttpError(400, "invalid_request", "A conversation ID is required.");
      const items = await chain(ctx, (await conversationDoc(ctx, id)).data);
      return c.json(items.map(({ summary: _summary, ...info }) => info));
    });
  },
} satisfies ServerModule;
