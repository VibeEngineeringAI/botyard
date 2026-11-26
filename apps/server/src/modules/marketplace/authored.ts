/**
 * Bot-authored skills: published by a bot's `create_skill` tool, stored with
 * their text inside the install record (`install#bot-skill-…`), so publishing
 * and installing is one document.
 *
 * Who may put one on a bot: an admin, or whoever manages that bot. Everyone
 * may opt the bots they manage into or out of anyone's published skill, but
 * nobody except an admin may touch another person's bots or choose "all".
 * Each assignment records who made it (`assignedBy`), and capabilities check
 * that person against the bot again on every load, so a record written
 * before these rules (or by a person who has since lost the bot or their
 * admin role) cannot hand a skill to a bot its manager did not choose.
 */
import { KEY_PATTERN, MarketplaceItem, keys, type Bot, type Doc, type DocumentStore, type Install, type TransactOp } from "@botyard/core";
import { queryAll } from "../../lib/http.ts";
import { isBotSkillId, parseSkillMarkdown } from "./validate.ts";

export const BOT_SKILL_SOURCE = "workspace:bots";
/** Bumped by every marketplace transaction; see `InstallService.commit`. */
export const REVISION_KEY = "marketplace#revision";

export type AuthoredInstall = Install & {
  authoredItem?: MarketplaceItem;
  /** Bot id -> the user who put this skill on that bot. Absent entries were assigned by `installedBy`. */
  assignedBy?: Record<string, string>;
  /** Who chose `botIds: "all"` (admins only). Absent means `installedBy`. */
  allAssignedBy?: string;
};

export function authoredInstall(bot: Bot, userId: string, now: number, id: string, name: string, description: string, instructions: string): AuthoredInstall {
  const item = MarketplaceItem.parse({
    id, type: "skill", name, description, publisher: bot.name, version: "1.0.0",
    source: BOT_SKILL_SOURCE, icon: { glyph: bot.glyph, color: bot.color },
    skill: { files: [{ path: "SKILL.md", content: `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}` }] },
  });
  return {
    id, itemId: id, type: "skill", version: item.version, botIds: [bot.id], installedBy: userId, installedAt: now, updatedAt: now,
    secretsEnc: {}, authoredItem: item, assignedBy: { [bot.id]: userId },
  };
}

/**
 * The operations that publish a new bot-authored skill, for a caller's own
 * transaction in the workspace partition. The revision bump makes concurrent
 * marketplace changes retry instead of deciding on a list without it.
 */
export async function authoredPublishOps(docs: DocumentStore, record: AuthoredInstall): Promise<TransactOp[]> {
  const revision = await docs.get(keys.workspace, REVISION_KEY);
  return [
    { type: "put", sk: REVISION_KEY, data: {}, condition: revision ? { version: revision.version } : "absent" },
    { type: "put", sk: keys.install(record.itemId), data: record, condition: "absent" },
  ];
}

/**
 * The published item of a stored record, or null when the record is not a
 * well-formed bot-authored skill. Records are read back from a shared store,
 * so one bad record must not break the catalog or another skill.
 */
export function readAuthored(install: AuthoredInstall): MarketplaceItem | null {
  if (install.authoredItem === undefined) return null;
  const parsed = MarketplaceItem.safeParse(install.authoredItem);
  if (!parsed.success) return null;
  const item = parsed.data;
  if (item.id !== install.itemId || !isBotSkillId(item.id) || item.type !== "skill" || item.source !== BOT_SKILL_SOURCE || install.type !== "skill") return null;
  const main = item.skill?.files.find((file) => file.path === "SKILL.md");
  if (!main || !parseSkillMarkdown(main.content)) return null;
  return item;
}

export function isAuthored(install: Pick<AuthoredInstall, "authoredItem"> | undefined): boolean {
  return install?.authoredItem !== undefined;
}

/** Who put this skill on `botId` (or on every bot), as recorded. */
export function assignerOf(install: AuthoredInstall, botId: string): string | undefined {
  if (install.botIds === "all") return install.allAssignedBy ?? install.installedBy;
  if (!install.botIds.includes(botId)) return undefined;
  return install.assignedBy?.[botId] ?? install.installedBy;
}


/** Shared within one request so independent bot transfers and role changes are visible on the next read. */
export class AuthoredAssignments {
  private readonly docs: DocumentStore;
  private readonly bots = new Map<string, Promise<Doc<Bot> | null>>();
  private readonly admins = new Map<string, Promise<boolean>>();
  private allBots?: Promise<Doc<Bot>[]>;

  constructor(docs: DocumentStore) {
    this.docs = docs;
  }

  bot(id: string): Promise<Doc<Bot> | null> {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) return Promise.resolve(null);
    let result = this.bots.get(id);
    if (!result) {
      result = this.docs.get<Bot>(keys.workspace, keys.bot(id));
      this.bots.set(id, result);
    }
    return result;
  }

  private isAdmin(id: string): Promise<boolean> {
    if (id === "service") return Promise.resolve(true);
    if (!KEY_PATTERN.test(keys.user(id))) return Promise.resolve(false);
    let result = this.admins.get(id);
    if (!result) {
      result = this.docs.get<{ role: string; disabled?: boolean }>(keys.workspace, keys.user(id))
        .then(user => user?.data.role === "admin" && !user.data.disabled);
      this.admins.set(id, result);
    }
    return result;
  }

  async allows(install: AuthoredInstall, botId: string): Promise<boolean> {
    const who = assignerOf(install, botId);
    if (!who) return false;
    const bot = await this.bot(botId);
    return !!bot && (bot.data.createdBy === who || await this.isAdmin(who));
  }

  async targets(install: AuthoredInstall): Promise<Install["botIds"]> {
    if (install.botIds === "all") {
      const who = install.allAssignedBy ?? install.installedBy;
      if (!who) return [];
      if (await this.isAdmin(who)) return "all";
      this.allBots ??= queryAll<Bot>(this.docs, keys.workspace, { prefix: keys.bot("") });
      return (await this.allBots).filter(bot => bot.data.createdBy === who).map(bot => bot.data.id).sort();
    }
    const allowed = await Promise.all(install.botIds.map(id => this.allows(install, id)));
    return install.botIds.filter((_, i) => allowed[i]);
  }
}
