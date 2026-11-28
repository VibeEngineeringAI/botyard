import { Bot, BotGlyph, Conversation, keys, type Provider, type TransactOp } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { openRouterUrl } from "./providers.ts";
import { changeWorkspace, palette } from "./workspace.ts";

const team = [
  ["Atlas", "Research", "Investigate the team's questions and cite the sources behind your conclusions. Call out uncertainty and suggest a way to resolve it."],
  ["Juno", "Ops", "Keep the launch on schedule. Track dependencies and blockers, and give each next step an owner."],
  ["Pike", "Support triage", "Turn incoming support requests into concise issue summaries. Assess impact, collect missing details and suggest who can help."],
  ["Wren", "Release notes", "Write release notes from verified changes. Describe what users can now do and flag any steps they need to take."],
] as const;

export async function seed(ctx: AppContext) {
  if (ctx.config.env.BOTYARD_SEED === "off") return;
  const created = await changeWorkspace(ctx, async () => {
    const ops: TransactOp[] = [];
    const result: string[] = [];
    const marker = "meta#bots-seeded";
    if (await ctx.docs.get(keys.workspace, marker)) return { ops, result };
    for (const prefix of [keys.provider(""), keys.bot("")]) {
      if ((await ctx.docs.query(keys.workspace, { prefix, limit: 1 })).items.length) return { ops, result };
    }
    const now = ctx.now();
    const timestamps = { createdAt: now, updatedAt: now };
    function put(sk: string, data: object) {
      ops.push({ type: "put", sk, data, condition: "absent" });
    }
    put(marker, {});
    const demo = { provider: "prv_demo", model: "demo" };
    put(keys.provider(demo.provider), {
      ...timestamps, id: demo.provider, name: "Built-in demo model", kind: "mock", headers: {},
    } satisfies Provider);
    const key = ctx.config.env.OPENROUTER_API_KEY;
    if (key) put(keys.provider("prv_openrouter"), {
      ...timestamps, id: "prv_openrouter", name: "OpenRouter", kind: "openrouter", baseUrl: openRouterUrl,
      headers: {}, apiKeyEnc: ctx.secrets.encrypt(key),
    } satisfies Provider);
    // Providers are ready for the first user-created bot. The sample team is opt-in.
    if (ctx.config.env.BOTYARD_SEED !== "on") return { ops, result };
    const routing = key ? { primary: { provider: "prv_openrouter", model: "openrouter/auto" }, fallbacks: [demo] } : { primary: demo };
    async function conversation(id: string, kind: "group" | "direct", title: string, botIds: string[]) {
      const sk = keys.conversation(id);
      if (!(await ctx.docs.get(keys.workspace, sk))) put(sk, Conversation.parse({ ...timestamps, id, kind, title, botIds }));
    }
    for (const [i, [name, role, instructions]] of team.entries()) {
      const slug = name.toLowerCase();
      const id = "bot_" + slug;
      put(keys.bot(id), Bot.parse({ ...timestamps, id, name, role, instructions, routing, color: palette[i], glyph: BotGlyph.options[i], computer: {} }));
      result.push(id);
      await conversation("conv_" + slug, "direct", name, [id]);
    }
    await conversation("conv_launch", "group", "Launch room", ["bot_atlas", "bot_juno", "bot_wren"]);
    return { ops, result };
  });
  if (created.length) ctx.events.publish({ type: "models.changed" });
  for (const botId of created) ctx.events.publish({ type: "bot.changed", botId });
}
