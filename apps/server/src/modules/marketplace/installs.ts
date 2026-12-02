/**
 * Install records (`ws#default` / `install#<itemId>`, one per item).
 *
 * Bundles: installing a bundle writes the bundle's record and a record for
 * each member with `viaBundle` set. A member that is already installed
 * directly is left alone (its own bot list stays the user's); the bundle's
 * bots get it anyway, because a bot's capabilities are computed as
 * "record bots ∪ bots of every installed bundle containing the item".
 * A member installed through bundles stores that union as its own bot list,
 * and is removed when no installed bundle contains it any more.
 *
 * Every change (bundle plus members) is one single-partition transaction with
 * version conditions on everything it read, so a concurrent change makes it
 * retry instead of leaving a half-installed bundle. Skill files and item
 * snapshots are copied to the object store before the transaction and old
 * versions are removed after it; a crash in between leaves only unreferenced
 * objects in the interrupted operation's private prefix.
 */
import { z } from "zod";
import { ConditionFailedError, InstallInput, MAX_TRANSACT_OPS, keys, mayManage, newId, type Bot, type Doc, type Install, type MarketplaceItem, type PublicInstall, type TransactOp, type Viewer } from "@botyard/core";
import { HttpError, notFound, type AppContext } from "../../context.ts";
import { queryAll } from "../../lib/http.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { AuthoredAssignments, assignerOf, BOT_SKILL_SOURCE, isAuthored, REVISION_KEY, type AuthoredInstall } from "./authored.ts";
import type { Catalog } from "./catalog.ts";
import { materialize, readSnapshot, removeMaterialized } from "./installed.ts";
import type { ToolServerGuard } from "./toolservers.ts";
import { expandSpec, isBotMcpId } from "./validate.ts";

export type BotList = "all" | string[];

/**
 * PUT /api/installs/:itemId body. `version` is not in the core InstallInput yet (contract request): when set it must
 * equal the catalog's current version, and it is the only way an existing install changes version.
 */
export const InstallRequest = InstallInput.extend({ version: z.string().min(1).max(64).optional() });
export type InstallRequest = z.infer<typeof InstallRequest>;

const MAX_BOTS_PER_INSTALL = 200;

export function unionBots(lists: BotList[]): BotList {
  if (lists.some((list) => list === "all")) return "all";
  return [...new Set((lists as string[][]).flat())].sort();
}

function sameBots(a: BotList, b: BotList): boolean {
  return JSON.stringify(a === "all" ? a : [...a].sort()) === JSON.stringify(b === "all" ? b : [...b].sort());
}

// Each new installation or version owns a separate object prefix. Records
// written before this field existed use their original version-only prefix.
type StoredInstall = AuthoredInstall & { snapshotId?: string };
export const contentId = (install: StoredInstall) => install.snapshotId ?? install.version;

export function toPublic(install: StoredInstall): PublicInstall {
  const { secretsEnc, snapshotId: _snapshotId, authoredItem: _authoredItem, assignedBy: _assignedBy, allAssignedBy: _allAssignedBy, ...rest } = install;
  return { ...rest, secretNames: Object.keys(secretsEnc).sort() };
}

export type Installs = Map<string, Doc<StoredInstall>>;
/** Installed bundle id -> member item ids, as installed. */
export type BundleIndex = Map<string, string[]>;

/** The bots each installed skill or MCP server applies to, bundles included. */
export function effectiveBots(installs: Installs, bundles: BundleIndex): Map<string, BotList> {
  const out = new Map<string, BotList>();
  for (const [id, doc] of installs) {
    if (doc.data.type === "bundle") continue;
    const lists: BotList[] = [doc.data.botIds];
    // A bundle never extends a bot-created skill: that would put it on bots their managers did not choose.
    if (isAuthored(doc.data)) {
      out.set(id, doc.data.botIds);
      continue;
    }
    for (const [bundleId, members] of bundles) {
      const bundle = installs.get(bundleId);
      if (bundle && members.includes(id)) lists.push(bundle.data.botIds);
    }
    out.set(id, unionBots(lists));
  }
  return out;
}

/** One install record that puts an item on bots: its own ("direct"), or an installed bundle containing it. */
export interface Grant {
  kind: "direct" | "bundle";
  bundleId?: string;
  botIds: BotList;
  installedBy?: string;
}

/** The grants behind one skill or MCP server, by the same rule as `effectiveBots` and the capability cache. */
export function grantsOf(installs: Installs, bundles: BundleIndex, itemId: string): Grant[] {
  const record = installs.get(itemId)?.data;
  if (!record || record.type === "bundle") return [];
  const own: Grant = { kind: "direct", botIds: record.botIds, ...(record.installedBy ? { installedBy: record.installedBy } : {}) };
  if (isAuthored(record)) return [own];
  // A record a bundle installed holds the union of its bundles' bots: those bundles are its grants.
  const grants: Grant[] = record.viaBundle ? [] : [own];
  for (const [bundleId, members] of bundles) {
    const bundle = installs.get(bundleId)?.data;
    if (!bundle || !members.includes(itemId)) continue;
    grants.push({ kind: "bundle", bundleId, botIds: bundle.botIds, ...(bundle.installedBy ? { installedBy: bundle.installedBy } : {}) });
  }
  return grants;
}

/** What uninstalling would do to one item. `after` null: the item is gone. */
export interface RemovalEffect {
  itemId: string;
  type: Install["type"];
  before: BotList;
  after: BotList | null;
  grantsAfter: Grant[];
  secretsKept: string[];
  secretsDeleted: string[];
}

export type RemovalPreview =
  | { allowed: true; effects: RemovalEffect[] }
  | { allowed: false; code: string; message: string };

const TOO_MANY_CHANGES = "This change touches too many installs at once. Uninstall some bundles first.";

/** How many operations `commit` would put in its transaction for this plan (keep in step with it). */
function operationCount(plan: Plan, installs: Installs): number {
  let count = 0;
  for (const [id, record] of plan.changes) if (record !== null || installs.has(id)) count++;
  for (const id of plan.reads) if (installs.has(id) && !plan.changes.has(id)) count++;
  if (count === 0) return 0;
  return count + (plan.checks?.size ?? 0) + 1;
}

interface Plan {
  /** itemId -> new record, or null to delete it. */
  changes: Map<string, StoredInstall | null>;
  /** Items whose content must be in the object store before the records are written. */
  materialize: MarketplaceItem[];
  /** Records the decision depended on without changing them; checked in the transaction. */
  reads: Set<string>;
  /** Other workspace documents (bots) the decision depended on, at the version read. */
  checks?: Map<string, number>;
}

export class InstallService {
  private readonly ctx: AppContext;
  private readonly catalog: Catalog;
  private readonly onChange: (itemIds: string[]) => void;
  private readonly guard: ToolServerGuard;
  private readonly memberCache = new Map<string, string[]>();

  constructor(ctx: AppContext, catalog: Catalog, guard: ToolServerGuard, onChange: (itemIds: string[]) => void) {
    this.ctx = ctx;
    this.catalog = catalog;
    this.guard = guard;
    this.onChange = onChange;
  }

  async load(): Promise<Installs> {
    const docs = await queryAll<StoredInstall>(this.ctx.docs, keys.workspace, { prefix: keys.install("") });
    return new Map(docs.map((doc) => [doc.data.itemId, doc]));
  }

  async bundleIndex(installs: Installs): Promise<BundleIndex> {
    const index: BundleIndex = new Map();
    for (const [id, doc] of installs) {
      if (doc.data.type !== "bundle") continue;
      const cacheKey = `${id}@${contentId(doc.data)}`;
      let members = this.memberCache.get(cacheKey);
      if (!members) {
        const snapshot = await readSnapshot(this.ctx.objects, id, contentId(doc.data));
        if (snapshot?.bundle) {
          members = snapshot.bundle.items;
          this.memberCache.set(cacheKey, members);
        } else {
          this.ctx.log("marketplace", "installed bundle has no readable snapshot; using recorded member ownership", { itemId: id });
          members = [...installs.values()].filter(member => member.data.viaBundle === id).map(member => member.data.itemId);
        }
      }
      index.set(id, members);
    }
    return index;
  }

  /**
   * Installs or changes an item. Its installer (or an admin) may change it, and
   * may add only bots they manage; only an admin may choose "all". Anyone may
   * take a bot they manage off someone else's install, which changes nothing else
   * about it.
   */
  async put(itemId: string, input: InstallRequest, viewer: Viewer): Promise<Install> {
    const listed = await this.catalog.get(itemId);
    if (!listed) throw notFound("Marketplace item");
    if (listed.source === BOT_SKILL_SOURCE) return this.putAuthored(itemId, listed.name, input, viewer);
    // The form was built from what the person saw; a catalog that moved since then would install something else.
    if (input.version !== undefined && input.version !== listed.version) {
      throw new HttpError(409, "version_changed", `${listed.name} is now version ${listed.version} in the catalog, not ${input.version}. Reload the page and try again.`);
    }
    const botIds: BotList = input.botIds === "all" ? "all" : [...new Set(input.botIds)].sort();
    return this.write(itemId, listed, input, viewer, () => botIds);
  }

  /**
   * Puts an item on one more bot, deciding from the install record as it is inside the transaction, so a
   * change someone makes meanwhile is neither lost nor undone. Never takes secrets. Resolves `present` when the
   * record already names the bot (for a bot-created skill: when its assignment still holds) and nothing changed.
   */
  async addBot(itemId: string, botId: string, viewer: Viewer): Promise<"added" | "present"> {
    const listed = await this.catalog.get(itemId);
    if (!listed) throw notFound("Marketplace item");
    let outcome: "added" | "present" = "added";
    if (listed.source === BOT_SKILL_SOURCE) {
      await this.commit(async (installs, _bundles, now) => {
        const current = installs.get(itemId)?.data;
        if (!current || !isAuthored(current)) throw notFound("Marketplace item");
        const assignments = new AuthoredAssignments(this.ctx.docs);
        outcome = (await assignments.allows(current, botId)) ? "present" : "added";
        if (outcome === "present") return { changes: new Map(), materialize: [], reads: new Set() };
        if (current.botIds === "all") throw new HttpError(409, "conflict", `An admin put ${listed.name} on every bot. Ask an admin to add it to this bot.`);
        const bot = await assignments.bot(botId);
        if (!bot) throw new HttpError(400, "invalid_request", `Bot ${botId} does not exist.`);
        if (!mayManage(viewer, bot.data.createdBy)) throw new HttpError(403, "not_owner", `You can only add ${listed.name} to bots you manage.`);
        // Only this bot's assignment is (re)made; every other entry keeps its recorded assigner, lapsed or not.
        const record: StoredInstall = {
          ...current,
          botIds: [...new Set([...current.botIds, botId])].sort(),
          assignedBy: { ...current.assignedBy, [botId]: viewer.userId },
          updatedAt: now,
        };
        return { changes: new Map([[itemId, record]]), materialize: [], reads: new Set(), checks: new Map([[bot.sk, bot.version]]) };
      });
      return outcome;
    }
    await this.write(itemId, listed, { botIds: [botId] }, viewer, (current) => {
      if (!current) {
        outcome = "added";
        return [botId];
      }
      if (current.botIds === "all" || current.botIds.includes(botId)) {
        outcome = "present";
        return null;
      }
      if (!mayManage(viewer, current.installedBy)) {
        throw new HttpError(403, "not_owner", `Someone else installed ${listed.name}. Ask them or an admin to add it to this bot.`);
      }
      outcome = "added";
      return [...current.botIds, botId].sort();
    });
    return outcome;
  }

  /** `chooseBots` decides the bot list from the record read inside the transaction; null leaves the record as it is. */
  private async write(itemId: string, listed: MarketplaceItem, input: InstallRequest, viewer: Viewer, chooseBots: (current: StoredInstall | undefined) => BotList | null): Promise<Install> {
    const changes = await this.commit(async (installs, bundles, now) => {
      const current = installs.get(itemId)?.data;
      const botIds = chooseBots(current);
      if (botIds === null) return { changes: new Map(), materialize: [], reads: new Set() };
      if (botIds !== "all" && botIds.length > MAX_BOTS_PER_INSTALL) {
        throw new HttpError(400, "invalid_request", `An install can name at most ${MAX_BOTS_PER_INSTALL} bots; use "all" instead.`);
      }
      if (current && !mayManage(viewer, current.installedBy)) return this.takeOff(current, botIds, input, listed.name, viewer, now);
      if (botIds === "all" && viewer.role !== "admin") {
        throw new HttpError(403, "forbidden", `Only an admin can put ${listed.name} on every bot. Choose the bots you manage instead.`);
      }
      if (botIds !== "all" && botIds.length === 0) throw new HttpError(400, "invalid_request", 'Choose at least one bot, or "all".');
      await this.requireAddable(botIds, current?.botIds ?? [], listed.name, viewer);
      const installedCopy = async (id: string, name: string): Promise<MarketplaceItem> => {
        const snapshot = await readSnapshot(this.ctx.objects, id, contentId(installs.get(id)!.data));
        if (!snapshot) throw new HttpError(409, "missing_snapshot", `The installed copy of ${name} could not be read. Update it to the catalog version to repair it.`);
        return snapshot;
      };
      // An existing install keeps the manifest it was installed with (even when the catalog republished the same
      // version) until the request names a different version. A rollback is a version change like any other.
      const switching = !current || (input.version !== undefined && input.version !== current.version);
      const item = switching ? listed : await installedCopy(itemId, listed.name);
      const members = new Map<string, MarketplaceItem>();
      /** Members installed on their own: the bundle leaves their records alone. */
      const independent = new Set<string>();
      for (const id of item.bundle?.items ?? []) {
        const record = installs.get(id)?.data;
        if (isAuthored(record)) {
          throw new HttpError(409, "bundle_incomplete", `${item.name} includes a skill created by a workspace bot, which bundles cannot install.`);
        }
        // A bundle extends its members to the bundle's bots. If a member is someone else's install, that would hand
        // their stored credentials to bots they did not choose, with no way for them to take it back. Refuse.
        if (record && !mayManage(viewer, record.installedBy)) {
          const name = (await this.catalog.get(id))?.name ?? id;
          throw new HttpError(403, "not_owner", `${item.name} includes ${name}, which someone else installed. Ask them or an admin to install ${item.name}.`);
        }
        if (record && !record.viaBundle) {
          independent.add(id);
          continue;
        }
        // Only an explicit version change of this bundle moves the members it owns; a member another bundle
        // owns, or any member on an ordinary save, stays at its installed manifest.
        const moves = !record || (switching && record.viaBundle === item.id);
        let entry: MarketplaceItem;
        if (moves) {
          const member = await this.catalog.get(id);
          if (!member) throw new HttpError(409, "bundle_incomplete", `${item.name} includes "${id}", which is not in the catalog.`);
          if (member.source === BOT_SKILL_SOURCE) {
            throw new HttpError(409, "bundle_incomplete", `${item.name} includes a skill created by a workspace bot, which bundles cannot install.`);
          }
          entry = record && record.version === member.version ? await installedCopy(id, member.name) : member;
        } else {
          entry = await installedCopy(id, id);
        }
        if (entry.type === "bundle") throw new HttpError(409, "bundle_incomplete", `${item.name} includes another bundle, which is not supported.`);
        members.set(id, entry);
      }
      if (viewer.role !== "admin" && [item, ...members.values()].some((entry) => entry.mcp?.transport === "stdio" && entry.mcp.runsOn === "host")) {
        throw new HttpError(403, "forbidden", "Only an admin can install items that run on the server itself.");
      }
      for (const entry of [item, ...members.values()]) {
        const problem = this.guard.urlProblem(entry);
        if (problem) throw new HttpError(400, "invalid_request", `${entry.name} cannot be installed. ${problem}`);
      }
      const declared = new Set([item, ...members.values()].flatMap(entry => entry.secrets.map(secret => secret.name)));
      for (const name of Object.keys(input.secrets ?? {})) {
        if (!declared.has(name)) throw new HttpError(400, "invalid_request", `${item.name} has no secret named ${name}.`);
      }
      const plan: Plan = { changes: new Map(), materialize: [item], reads: new Set() };
      if (isBotMcpId(itemId)) {
        // A tool server added from a chat can be removed while nothing has it installed: install only while it is listed.
        const listing = await this.ctx.docs.get(keys.workspace, keys.customItem(itemId));
        if (!listing) throw notFound("Marketplace item");
        plan.checks = new Map([[listing.sk, listing.version]]);
      }
      plan.changes.set(item.id, this.buildRecord(item, current, botIds, input.secrets, undefined, now, viewer.userId));
      if (item.bundle) {
        bundles.set(item.id, item.bundle.items);
        for (const id of independent) plan.reads.add(id);
        for (const [id, member] of members) {
          const current = installs.get(id)?.data;
          // Bot list is a placeholder; normalisation sets the union over the bundles containing it.
          plan.changes.set(id, this.buildRecord(member, current, botIds, input.secrets, current?.viaBundle ?? item.id, now, viewer.userId));
          plan.materialize.push(member);
        }
      }
      return plan;
    });
    const saved = changes.get(itemId) ?? (await this.load()).get(itemId)?.data;
    if (!saved) throw notFound("Install");
    return saved;
  }

  /** The manifest an install was made from, or null when its snapshot cannot be read. */
  async installedManifest(record: Install): Promise<MarketplaceItem | null> {
    return readSnapshot(this.ctx.objects, record.itemId, contentId(record));
  }

  /** A change by someone who did not install the item: only taking bots they manage off it. */
  private async takeOff(current: StoredInstall, botIds: BotList, input: InstallRequest, name: string, viewer: Viewer, now: number): Promise<Plan> {
    const notOwner = new HttpError(403, "not_owner",
      `Only the person who installed ${name} or an admin can change it. You can take it off the bots you manage.`);
    const changesVersion = input.version !== undefined && input.version !== current.version;
    if (Object.keys(input.secrets ?? {}).length || changesVersion || current.botIds === "all" || botIds === "all") throw notOwner;
    const kept = new Set(botIds);
    if (botIds.some((id) => !current.botIds.includes(id))) throw notOwner;
    const removed = current.botIds.filter((id) => !kept.has(id));
    if (!removed.length) return { changes: new Map(), materialize: [], reads: new Set() };
    if (current.viaBundle) {
      const bundle = (await this.catalog.get(current.viaBundle))?.name ?? current.viaBundle;
      throw new HttpError(409, "installed_by_bundle", `${name} came with the ${bundle} bundle. Take your bots off that bundle instead.`);
    }
    for (const id of removed) {
      const bot = /^[A-Za-z0-9_-]{1,100}$/.test(id) ? await this.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)) : null;
      // A bot that no longer exists can be taken off by anyone.
      if (bot && !mayManage(viewer, bot.data.createdBy)) throw notOwner;
    }
    return { changes: new Map([[current.itemId, { ...current, botIds: [...kept].sort(), updatedAt: now }]]), materialize: [], reads: new Set() };
  }

  /**
   * Bots being added must exist, and a member may add only bots they manage. An old "all"
   * (members could choose it once) names no bot, so every bot in the new list counts as added.
   */
  private async requireAddable(botIds: BotList, before: BotList, name: string, viewer: Viewer) {
    if (botIds === "all") return;
    const listed = before === "all" ? [] : before;
    const added = botIds.filter((id) => !listed.includes(id));
    const found = await Promise.all(added.map((id) => (/^[A-Za-z0-9_-]{1,100}$/.test(id) ? this.ctx.docs.get<Bot>(keys.workspace, keys.bot(id)) : null)));
    const missing = added.filter((_id, index) => !found[index]);
    if (missing.length) throw new HttpError(400, "invalid_request", `Bot ${missing.join(", ")} does not exist.`);
    if (found.some((bot) => !mayManage(viewer, bot!.data.createdBy))) {
      throw new HttpError(403, "not_owner", `You can only put ${name} on bots you manage. Ask the bot's creator or an admin.`);
    }
  }

  /**
   * Bot lists of a bot-created skill. Anyone may add it to or remove it from
   * the bots they manage; only an admin may change other people's bots or
   * choose "all". Who made each assignment is recorded (see authored.ts).
   */
  private async putAuthored(itemId: string, name: string, input: { botIds: BotList; secrets?: Record<string, string> | undefined }, viewer: Viewer): Promise<Install> {
    if (Object.keys(input.secrets ?? {}).length) throw new HttpError(400, "invalid_request", `${name} has no secrets.`);
    const admin = viewer.role === "admin";
    if (input.botIds === "all" && !admin) {
      throw new HttpError(403, "forbidden", `Only an admin can put ${name} on every bot. Choose the bots you manage instead.`);
    }
    const requested: BotList = input.botIds === "all" ? "all" : [...new Set(input.botIds)].sort();
    if (requested !== "all" && requested.length > MAX_BOTS_PER_INSTALL) {
      throw new HttpError(400, "invalid_request", `An install can name at most ${MAX_BOTS_PER_INSTALL} bots.`);
    }
    const changes = await this.commit(async (installs, _bundles, now) => {
      const current = installs.get(itemId)?.data;
      if (!current || !isAuthored(current)) throw notFound("Marketplace item");
      const assignments = new AuthoredAssignments(this.ctx.docs);
      const targets = await assignments.targets(current);
      if (targets === "all" && !admin) {
        throw new HttpError(403, "not_owner", `An admin put ${name} on every bot. Only an admin can change that.`);
      }
      const before = new Set(targets === "all" ? [] : targets);
      const after = new Set(requested === "all" ? [] : requested);
      const added = [...after].filter((id) => !before.has(id));
      const removed = [...before].filter((id) => !after.has(id));
      const checks = new Map<string, number>();
      for (const id of [...added, ...removed]) {
        const bot = await assignments.bot(id);
        if (!bot) {
          // Removing a bot that no longer exists is harmless cleanup.
          if (after.has(id)) throw new HttpError(400, "invalid_request", `Bot ${id} does not exist.`);
          continue;
        }
        if (admin) continue;
        if (!mayManage(viewer, bot.data.createdBy)) {
          throw new HttpError(403, "not_owner", `You can only add ${name} to bots you manage, or remove it from them.`);
        }
        checks.set(bot.sk, bot.version);
      }
      if (checks.size > MAX_TRANSACT_OPS - 2) {
        throw new HttpError(400, "too_many_changes", `Change at most ${MAX_TRANSACT_OPS - 2} bots per save.`);
      }
      const assignedBy: Record<string, string> = {};
      // Kept bots keep their recorded assigner: saving the list must not lend this person's authority to someone else's choice.
      for (const id of after) {
        const assigner = before.has(id) ? assignerOf(current, id) : viewer.userId;
        if (assigner) assignedBy[id] = assigner;
      }
      const { allAssignedBy: _all, assignedBy: _assigned, ...rest } = current;
      const record: StoredInstall = { ...rest, botIds: requested, assignedBy, updatedAt: now };
      if (requested === "all") record.allAssignedBy = viewer.userId;
      return { changes: new Map([[itemId, record]]), materialize: [], reads: new Set(), checks };
    });
    return changes.get(itemId)!;
  }

  async remove(itemId: string, viewer: Viewer): Promise<void> {
    await this.commit((installs, bundles, now) => this.planRemoval(itemId, installs, bundles, now, viewer));
  }

  /**
   * What `remove` would do right now, computed from the same plan without
   * writing it: every item whose bots or secrets change. Bundle membership
   * comes from the installed snapshots, as for capabilities. A concurrent
   * change can still make the real removal differ; callers re-read afterwards.
   */
  async previewRemoval(itemId: string, viewer: Viewer, read?: { installs: Installs; bundles: BundleIndex }): Promise<RemovalPreview> {
    const installs = read?.installs ?? (await this.load());
    const bundles = read?.bundles ?? (await this.bundleIndex(installs));
    const now = this.ctx.now();
    let plan: Plan;
    try {
      plan = await this.planRemoval(itemId, installs, bundles, now, viewer);
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 409)) return { allowed: false, code: error.code, message: error.message };
      throw error;
    }
    this.normalize(plan, installs, bundles, now);
    if (operationCount(plan, installs) > MAX_TRANSACT_OPS) return { allowed: false, code: "too_many_changes", message: TOO_MANY_CHANGES };
    const after: Installs = new Map(installs);
    for (const [id, record] of plan.changes) {
      if (record === null) after.delete(id);
      else after.set(id, { ...(installs.get(id) as Doc<StoredInstall>), data: record });
    }
    const afterBundles: BundleIndex = new Map([...bundles].filter(([id]) => after.get(id)?.data.type === "bundle"));
    const beforeBots = effectiveBots(installs, bundles);
    const afterBots = effectiveBots(after, afterBundles);
    const effects: RemovalEffect[] = [];
    for (const [id, doc] of installs) {
      const next = after.get(id)?.data;
      const before = doc.data.type === "bundle" ? doc.data.botIds : (beforeBots.get(id) ?? doc.data.botIds);
      const reach = !next ? null : next.type === "bundle" ? next.botIds : (afterBots.get(id) ?? next.botIds);
      if (next && !plan.changes.has(id) && sameBots(before, reach!)) continue;
      const names = Object.keys(doc.data.secretsEnc).sort();
      const kept = next ? Object.keys(next.secretsEnc).sort() : [];
      effects.push({
        itemId: id,
        type: doc.data.type,
        before,
        after: reach,
        grantsAfter: next ? grantsOf(after, afterBundles, id) : [],
        secretsKept: kept,
        secretsDeleted: names.filter((name) => !kept.includes(name)),
      });
    }
    // The item itself first.
    effects.sort((a, b) => Number(b.itemId === itemId) - Number(a.itemId === itemId) || a.itemId.localeCompare(b.itemId));
    return { allowed: true, effects };
  }

  private async planRemoval(itemId: string, installs: Installs, bundles: BundleIndex, now: number, viewer: Viewer): Promise<Plan> {
    const current = installs.get(itemId)?.data;
    if (!current) throw notFound("Install");
    if (!mayManage(viewer, current.installedBy)) {
      const name = (await this.catalog.get(itemId))?.name ?? itemId;
      throw new HttpError(403, "not_owner", `Only the person who installed ${name} or an admin can remove it.`);
    }
    const plan: Plan = { changes: new Map([[itemId, null]]), materialize: [], reads: new Set() };
    if (current.type !== "bundle") {
      const containing = [...bundles].filter(([, members]) => members.includes(itemId)).map(([bundleId]) => bundleId);
      if (containing.length && current.viaBundle) {
        const name = (await this.catalog.get(containing[0]!))?.name ?? containing[0]!;
        throw new HttpError(409, "installed_by_bundle", `This item was installed by the ${name} bundle. Uninstall the bundle instead.`);
      }
      // Removing the direct install of an item a bundle also needs hands it back to the bundle.
      if (containing.length) plan.changes.set(itemId, { ...current, viaBundle: containing[0]!, updatedAt: now });
    }
    return plan;
  }

  private buildRecord(
    item: MarketplaceItem,
    current: StoredInstall | undefined,
    botIds: BotList,
    supplied: Record<string, string> | undefined,
    viaBundle: string | undefined,
    now: number,
    installer: string,
  ): StoredInstall {
    const declared = new Set(item.secrets.map((secret) => secret.name));
    const secretsEnc: Record<string, string> = {};
    for (const [name, value] of Object.entries(current?.secretsEnc ?? {})) if (declared.has(name)) secretsEnc[name] = value;
    for (const [name, value] of Object.entries(supplied ?? {})) {
      if (!declared.has(name)) continue;
      // An empty value clears a stored secret.
      if (value === "") delete secretsEnc[name];
      else secretsEnc[name] = this.ctx.secrets.encrypt(value, { aad: secretAad.install(item.id, name) });
    }
    const missing = item.secrets.filter((secret) => secret.required && !secretsEnc[secret.name]);
    if (missing.length) {
      throw new HttpError(400, "secret_required", `${item.name} needs ${missing.map((secret) => `${secret.label} (${secret.name})`).join(", ")}.`);
    }
    if (item.mcp?.transport === "http") {
      const values = Object.fromEntries(
        Object.entries(secretsEnc).map(([key, encrypted]) => [
          key,
          this.ctx.secrets.decrypt(encrypted, { aad: secretAad.install(item.id, key), allowUnbound: true }),
        ]),
      );
      const expanded = expandSpec(item.mcp, values);
      if (expanded.transport === "http") {
        try {
          new Headers(expanded.headers);
        } catch {
          throw new HttpError(400, "invalid_request", "The MCP configuration contains an invalid HTTP header.");
        }
      }
    }
    const record: StoredInstall = {
      id: item.id,
      itemId: item.id,
      type: item.type,
      version: item.version,
      botIds,
      secretsEnc,
      // Kept from the first install (records from before this field stay admin-only).
      ...(current ? (current.installedBy ? { installedBy: current.installedBy } : {}) : { installedBy: installer }),
      installedAt: current?.installedAt ?? now,
      updatedAt: now,
    };
    if (current?.version !== item.version) record.snapshotId = `${item.version}@${newId("copy", now)}`;
    else if (current.snapshotId) record.snapshotId = current.snapshotId;
    if (viaBundle) record.viaBundle = viaBundle;
    return record;
  }

  /** Makes every bundle-installed record match the bundles that will be installed. */
  private normalize(plan: Plan, installs: Installs, bundles: BundleIndex, now: number): void {
    const final = (id: string): Install | null => (plan.changes.has(id) ? plan.changes.get(id)! : (installs.get(id)?.data ?? null));
    const live = [...bundles].filter(([id]) => final(id)?.type === "bundle");
    for (const id of new Set([...installs.keys(), ...plan.changes.keys()])) {
      const record = final(id);
      if (!record?.viaBundle) continue;
      const containing = live.filter(([, members]) => members.includes(id)).map(([bundleId]) => bundleId);
      if (plan.changes.has(id)) for (const bundleId of containing) if (!plan.changes.has(bundleId)) plan.reads.add(bundleId);
      if (containing.length === 0) {
        if (installs.has(id) || plan.changes.has(id)) plan.changes.set(id, null);
        continue;
      }
      const owner = containing.includes(record.viaBundle) ? record.viaBundle : containing[0]!;
      const botIds = unionBots(containing.map((bundleId) => final(bundleId)!.botIds));
      if (owner !== record.viaBundle || !sameBots(botIds, record.botIds)) {
        plan.changes.set(id, { ...record, viaBundle: owner, botIds, updatedAt: plan.changes.has(id) ? record.updatedAt : now });
      }
    }
  }

  private async commit(build: (installs: Installs, bundles: BundleIndex, now: number) => Promise<Plan>): Promise<Map<string, StoredInstall | null>> {
    for (let attempt = 0; attempt < 8; attempt++) {
      // Version conditions on individual records cannot distinguish delete/recreate.
      const revision = await this.ctx.docs.get(keys.workspace, REVISION_KEY);
      const installs = await this.load();
      const bundles = await this.bundleIndex(installs);
      const now = this.ctx.now();
      const plan = await build(installs, bundles, now);
      this.normalize(plan, installs, bundles, now);

      const ops: TransactOp[] = [];
      for (const [id, record] of plan.changes) {
        const doc = installs.get(id);
        if (record === null) {
          if (doc) ops.push({ type: "delete", sk: keys.install(id), condition: { version: doc.version } });
        } else {
          ops.push({ type: "put", sk: keys.install(id), data: record, condition: doc ? { version: doc.version } : "absent" });
        }
      }
      for (const id of plan.reads) {
        const doc = installs.get(id);
        if (doc && !plan.changes.has(id)) ops.push({ type: "check", sk: keys.install(id), condition: { version: doc.version } });
      }
      if (ops.length === 0) return plan.changes;
      for (const [sk, version] of plan.checks ?? []) ops.push({ type: "check", sk, condition: { version } });
      ops.push({ type: "put", sk: REVISION_KEY, data: {}, condition: revision ? { version: revision.version } : "absent" });
      if (ops.length > MAX_TRANSACT_OPS) throw new HttpError(400, "too_many_changes", TOO_MANY_CHANGES);
      const staged: StoredInstall[] = [];

      for (const item of plan.materialize) {
        const record = plan.changes.get(item.id);
        if (!record) continue;
        const before = installs.get(item.id)?.data;
        if (before && contentId(before) === contentId(record)) continue;
        await materialize(this.ctx.objects, item, contentId(record));
        staged.push(record);
      }

      try {
        await this.ctx.docs.transact(keys.workspace, ops);
      } catch (error) {
        if (error instanceof ConditionFailedError) {
          for (const record of staged) await removeMaterialized(this.ctx.objects, record.itemId, contentId(record));
          await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** attempt * Math.random()));
          continue;
        }
        throw error;
      }

      for (const [id, record] of plan.changes) {
        const before = installs.get(id)?.data;
        if (!before || before.authoredItem) continue;
        if (!record || contentId(record) !== contentId(before)) await removeMaterialized(this.ctx.objects, id, contentId(before));
      }
      this.onChange([...plan.changes.keys()]);
      return plan.changes;
    }
    throw new HttpError(409, "conflict", "The installs kept changing while saving. Try again.");
  }
}
