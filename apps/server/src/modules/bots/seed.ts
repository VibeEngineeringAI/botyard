import { Bot, BotGlyph, Conversation, INBOX_WORKSPACE, keys, type Provider, type TransactOp } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { flushInbox, inboxWork, indexExisting, readers } from "../chat/inbox.ts";
import { getConversation } from "../chat/store.ts";
import { defaultBaseUrl } from "./providers.ts";
import { changeWorkspace, palette } from "./workspace.ts";

const envProviders = [
  { id: "prv_openrouter", name: "OpenRouter", kind: "openrouter", envKeys: ["OPENROUTER_API_KEY"], defaultModel: "openrouter/auto" },
  { id: "prv_openai", name: "OpenAI", kind: "openai", envKeys: ["OPENAI_API_KEY"], defaultModel: "gpt-5.4-mini" },
  { id: "prv_anthropic", name: "Anthropic", kind: "anthropic", envKeys: ["ANTHROPIC_API_KEY"], defaultModel: "claude-sonnet-5-5" },
  { id: "prv_google", name: "Google Gemini", kind: "google", envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], defaultModel: "gemini-3-pro" },
  { id: "prv_xai", name: "xAI Grok", kind: "xai", envKeys: ["XAI_API_KEY"], defaultModel: "grok-5" },
  { id: "prv_subq", name: "SubQ", kind: "subq", envKeys: ["SUBQ_API_KEY"], defaultModel: "subq-savant-1.5" },
] as const;

const team = [
  ["Atlas", "Research", "Investigate the team's questions and cite the sources behind your conclusions. Call out uncertainty and suggest a way to resolve it."],
  ["Juno", "Ops", "Keep the launch on schedule. Track dependencies and blockers, and give each next step an owner."],
  ["Pike", "Support triage", "Turn incoming support requests into concise issue summaries. Assess impact, collect missing details and suggest who can help."],
  ["Wren", "Release notes", "Write release notes from verified changes. Describe what users can now do and flag any steps they need to take."],
] as const;

const sampleChats = [...team.map(([name]) => "conv_" + name.toLowerCase()), "conv_launch"];

export async function seed(ctx: AppContext) {
  if (ctx.config.env.BOTYARD_SEED !== "off") await seedTeam(ctx);
  await repairSampleInbox(ctx);
}

/**
 * Earlier versions wrote the sample chats without inbox work, so a store whose inbox backfill had
 * already finished never listed them. Index any that still exist and are still shared but have no
 * shared inbox entry. Removed chats stay removed, and an existing entry (its unread count and
 * activity) is left as it is. Cheap enough to run on every start, so it needs no marker.
 */
export async function repairSampleInbox(ctx: AppContext) {
  for (const id of sampleChats) {
    const doc = await ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id));
    if (!doc || (await ctx.docs.get(keys.inbox(INBOX_WORKSPACE), keys.inboxEntry(id)))) continue;
    if (!(await readers(doc.data, other => getConversation(ctx, other))).includes(INBOX_WORKSPACE)) continue;
    try {
      // Writes work at the record's current version, conditional on it; a racing change or delivery wins.
      await indexExisting(ctx, doc);
    } catch (error) {
      ctx.log("bots", "Could not list a sample chat yet. Delivery will be retried.", { conversationId: id, error: String(error) });
    }
  }
}

async function seedTeam(ctx: AppContext) {
  const created = await changeWorkspace(ctx, async () => {
    const ops: TransactOp[] = [];
    const result = { bots: [] as string[], conversations: [] as string[] };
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
    let primary: { provider: string; model: string } | undefined;
    for (const entry of envProviders) {
      const apiKey = entry.envKeys.map((name) => ctx.config.env[name]?.trim()).find(Boolean);
      if (!apiKey) continue;
      const baseUrl = defaultBaseUrl[entry.kind];
      put(keys.provider(entry.id), {
        ...timestamps,
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        ...(baseUrl ? { baseUrl } : {}),
        headers: {},
        apiKeyEnc: ctx.secrets.encrypt(apiKey, { aad: secretAad.provider(entry.id) }),
      } satisfies Provider);
      primary ??= { provider: entry.id, model: entry.defaultModel };
    }
    // Providers are ready for the first user-created bot. The sample team is opt-in.
    if (ctx.config.env.BOTYARD_SEED !== "on") return { ops, result };
    const routing = primary ? { primary, fallbacks: [demo] } : { primary: demo };
    async function conversation(id: string, kind: "group" | "direct", title: string, botIds: string[]) {
      const sk = keys.conversation(id);
      if (await ctx.docs.get(keys.workspace, sk)) return;
      const created = Conversation.parse({ ...timestamps, id, kind, title, botIds });
      put(sk, created);
      // The inbox backfill may already have finished (an earlier boot without the sample
      // team), so list the chat the way any new one is: with its inbox work in the same commit.
      ops.push(inboxWork(1, created));
      result.conversations.push(id);
    }
    for (const [i, [name, role, instructions]] of team.entries()) {
      const slug = name.toLowerCase();
      const id = "bot_" + slug;
      put(keys.bot(id), Bot.parse({ ...timestamps, id, name, role, instructions, routing, color: palette[i], glyph: BotGlyph.options[i], computer: {} }));
      result.bots.push(id);
      await conversation("conv_" + slug, "direct", name, [id]);
    }
    await conversation("conv_launch", "group", "Launch room", ["bot_atlas", "bot_juno", "bot_wren"]);
    return { ops, result };
  });
  if (created.bots.length) ctx.events.publish({ type: "models.changed" });
  for (const botId of created.bots) ctx.events.publish({ type: "bot.changed", botId });
  for (const conversationId of created.conversations) {
    // Work left undelivered here is replayed by the chat module's maintenance.
    await flushInbox(ctx, conversationId).catch(error => {
      ctx.log("bots", "Could not list a sample chat yet. Delivery will be retried.", { conversationId, error: String(error) });
    });
  }
}
