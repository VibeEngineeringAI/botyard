import { MarketplaceItem, type Bot, type Install } from "@botyard/core";

/** Bot-authored skills are small enough to publish their text and install in one document. */
export type AuthoredInstall = Install & { authoredItem?: MarketplaceItem };

export function authoredInstall(bot: Bot, userId: string, now: number, id: string, name: string, description: string, instructions: string): AuthoredInstall {
  const item = MarketplaceItem.parse({
    id, type: "skill", name, description, publisher: bot.name, version: "1.0.0",
    source: "workspace:bots", icon: { glyph: bot.glyph, color: bot.color },
    skill: { files: [{ path: "SKILL.md", content: `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}` }] },
  });
  return { id, itemId: id, type: "skill", version: item.version, botIds: [bot.id], installedBy: userId, installedAt: now, updatedAt: now, secretsEnc: {}, authoredItem: item };
}
