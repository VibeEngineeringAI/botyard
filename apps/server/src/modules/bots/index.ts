import { Bot, BotGlyph, BotInput, BotPatch, KEY_PATTERN, keys, newId, type TransactOp } from "@botyard/core";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { readJson, update } from "../../lib/http.ts";
import { registerProviders } from "./providers.ts";
import { removeComputerRecord, retireBot } from "./retire.ts";
import { seed } from "./seed.ts";
import { changeWorkspace, listBots, palette, providerIds, readPatch } from "./workspace.ts";

async function validate(ctx: AppContext, input: unknown, bots: Bot[], previous?: Bot) {
  const parsed = Bot.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new HttpError(400, "invalid_request", `The bot settings are invalid: ${where}${issue?.message ?? "unknown problem"}`);
  }
  const bot = parsed.data;
  if (bots.some(other => other.id !== bot.id && other.name.toLowerCase() === bot.name.toLowerCase())) {
    throw new HttpError(409, "conflict", `A bot named ${bot.name} already exists.`);
  }
  for (const id of providerIds(bot.routing)) {
    const sk = keys.provider(id);
    if (!KEY_PATTERN.test(sk) || !(await ctx.docs.get(keys.workspace, sk))) {
      throw new HttpError(400, "invalid_request", `Provider ${id} does not exist.`);
    }
  }
  if (Array.isArray(bot.canMessage)) {
    const existing = new Set(bots.map(other => other.id));
    // A deleted bot can linger in another bot's list. Drop it rather than block unrelated edits.
    const kept = new Set(Array.isArray(previous?.canMessage) ? previous.canMessage : []);
    for (const id of bot.canMessage) {
      if (!existing.has(id) && !kept.has(id)) throw new HttpError(400, "invalid_request", `Bot ${id} does not exist.`);
    }
    bot.canMessage = bot.canMessage.filter(id => existing.has(id));
  }
  return bot;
}

function nextValue<T extends string>(choices: T[], used: string[]): T {
  return choices.find(value => !used.includes(value)) ?? choices[used.length % choices.length]!;
}

const botsModule: ServerModule = {
  name: "bots",
  async setup(app, ctx) {
    await seed(ctx);
    registerProviders(app, ctx);
    const changed = (botId: string) => ctx.events.publish({ type: "bot.changed", botId });

    app.get("/api/bots", async c => c.json({ items: (await listBots(ctx)).sort((a, b) => a.name.localeCompare(b.name)) }));
    app.get("/api/bots/:id", async c => {
      const bot = await ctx.docs.get<Bot>(keys.workspace, keys.bot(c.req.param("id")));
      if (!bot) throw notFound("Bot");
      return c.json(bot.data);
    });
    app.post("/api/bots", async c => {
      const input = await readJson(c, BotInput);
      const now = ctx.now();
      const id = newId("bot", now);
      const bot = await changeWorkspace(ctx, async () => {
        const bots = await listBots(ctx);
        const result = await validate(ctx, {
          ...input, id, createdAt: now, updatedAt: now, computer: input.computer ?? {},
          color: input.color ?? nextValue(palette, bots.map(b => b.color.toUpperCase())),
          glyph: input.glyph ?? nextValue(BotGlyph.options, bots.map(b => b.glyph)),
        }, bots);
        const ops: TransactOp[] = [{ type: "put", sk: keys.bot(id), data: result, condition: "absent" }];
        return { ops, result };
      });
      changed(id);
      return c.json(bot, 201);
    });
    app.patch("/api/bots/:id", async c => {
      const patch = await readPatch(c, BotPatch);
      const id = c.req.param("id");
      const sk = keys.bot(id);
      const merge = async (current: Bot | null) => {
        if (!current) throw notFound("Bot");
        return validate(ctx, { ...current, ...patch, updatedAt: ctx.now() }, await listBots(ctx), current);
      };
      // Changes visible to other bots' validation/default selection must also
      // advance the workspace revision. Ordinary edits only need the bot CAS.
      const shared = ["name", "routing", "canMessage", "color", "glyph"].some(key => Object.hasOwn(patch, key));
      const bot = shared ? await changeWorkspace(ctx, async () => {
        const doc = await ctx.docs.get<Bot>(keys.workspace, sk);
        if (!doc) throw notFound("Bot");
        const result = await merge(doc.data);
        return { ops: [{ type: "put", sk, data: result, condition: { version: doc.version } }], result };
      }) : await update<Bot>(ctx.docs, keys.workspace, sk, merge);
      changed(id);
      return c.json(bot);
    });
    app.delete("/api/bots/:id", async c => {
      const id = c.req.param("id");
      if (!KEY_PATTERN.test(keys.bot(id)) || !(await ctx.docs.get(keys.workspace, keys.bot(id)))) throw notFound("Bot");
      // Before the bot record goes, so a failed cleanup can be finished by deleting again.
      await retireBot(ctx, id);
      await changeWorkspace(ctx, async () => {
        const sk = keys.bot(id);
        if (!(await ctx.docs.get(keys.workspace, sk))) throw notFound("Bot");
        return { ops: [{ type: "delete", sk, condition: "exists" }], result: true };
      });
      await removeComputerRecord(ctx, id);
      changed(id);
      return c.json({ ok: true });
    });
  },
};

export default botsModule;
