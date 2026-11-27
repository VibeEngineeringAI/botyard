import type { Bot } from "@botyard/core";
import type { ChatEngine } from "./engine.ts";

/**
 * Bots @mentioned in `text`, in the order they first appear. Names may contain spaces; where one
 * name starts another ("Ops" and "Ops Lead"), the longest one at a spot is the mention.
 */
export function mentionedBots(text: string, members: Bot[]): Bot[] {
  const lower = text.toLowerCase();
  const hits: { bot: Bot; at: number; end: number }[] = [];
  for (const bot of members) {
    const needle = `@${bot.name.toLowerCase()}`;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
      // Whole mentions only, as the composer reads them: not "email@Juno" or "@Junot".
      const before = lower[at - 1];
      const after = lower[at + needle.length];
      if ((before === undefined || !/[\p{L}\p{N}_]/u.test(before)) && (after === undefined || !/[\p{L}\p{N}_-]/u.test(after))) hits.push({ bot, at, end: at + needle.length });
    }
  }
  hits.sort((a, b) => a.at - b.at || b.end - a.end);
  const found: Bot[] = [];
  let covered = -1;
  for (const hit of hits) {
    if (hit.at < covered) continue;
    covered = hit.end;
    if (!found.includes(hit.bot)) found.push(hit.bot);
  }
  return found;
}

const STOP = new Set(["the", "and", "for", "you", "your", "with", "that", "this", "what", "can", "how", "are", "please", "about", "from", "have", "our", "into", "who", "should", "would", "could", "them", "they"]);

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => !STOP.has(word));
}

/** The demo model's routing: the bot whose name, role and instructions share most words with the message. */
export function keywordPick(text: string, members: Bot[]): Bot {
  const wanted = words(text);
  let best = members[0]!;
  let bestScore = 0;
  for (const bot of members) {
    const name = new Set(words(bot.name));
    const role = words(bot.role);
    const instructions = new Set(words(bot.instructions));
    let score = 0;
    for (const word of wanted) {
      if (name.has(word)) score += 5;
      if (role.some((r) => r.startsWith(word.slice(0, 5)) || word.startsWith(r.slice(0, 5)))) score += 3;
      if (instructions.has(word)) score += 1;
    }
    if (score > bestScore) {
      best = bot;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Who answers a user message in a group: the `mentions` (in order), else the
 * @Named bots in the text, else one bot chosen by the first bot's `route`
 * model (keyword match with the demo model), else the first bot.
 */
export async function chooseResponders(
  engine: ChatEngine,
  members: Bot[],
  text: string,
  mentions: string[] | undefined,
  context: { conversationId: string; userId?: string },
): Promise<Bot[]> {
  const byId = new Map(members.map((bot) => [bot.id, bot]));
  const explicit = [...new Set(mentions ?? [])].map((id) => byId.get(id)).filter((bot): bot is Bot => Boolean(bot));
  if (explicit.length) return explicit;
  const named = mentionedBots(text, members);
  if (named.length) return named;
  const first = members[0]!;
  if (members.length === 1) return [first];
  if (await engine.lightIsDemo(first, "route")) return [keywordPick(text, members)];
  const roster = members.map((bot) => `- ${bot.name}${bot.role ? `: ${bot.role}` : ""}`).join("\n");
  const answer = await engine.lightText(
    first,
    "route",
    context.conversationId,
    `A user wrote in a group chat with these bots:\n${roster}\n\nMessage:\n${text.slice(0, 2_000)}\n\nWhich one bot should answer? Reply with its name only.`,
    context.userId,
  );
  const pick = answer ? members.find((bot) => answer.toLowerCase().includes(bot.name.toLowerCase())) : undefined;
  return [pick ?? first];
}
