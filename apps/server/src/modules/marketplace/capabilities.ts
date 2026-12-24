/**
 * `BotCapabilities.forBot`, called by the chat module on every turn.
 *
 * Results are cached per bot. The cache belongs to one view of the install
 * records; it is dropped when this process changes an install (`invalidate`)
 * and, for changes made by other server processes sharing the store, when a
 * revalidation (at most every `revalidateMs`) finds the marketplace revision
 * moved: every transaction that writes an install record bumps REVISION_KEY,
 * so the records are only scanned again when it has. (Secret rotation rewrites
 * install records without bumping it, but leaves the decrypted values as they
 * were.) Snapshots in the object store never change under a content id, so
 * they are read once. The bots and people behind assignments, and who stands
 * behind tool servers, are read at most every `revalidateMs`, and the address
 * a tool server's name resolves to at most every TOOL_SERVER_CHECK_MS.
 *
 * Results are shared between callers and frozen: callers must not change them.
 */
import { KEY_PATTERN, keys, mayManage, type Bot, type BotCapabilities, type Doc, type InstalledMcpServer, type InstalledSkill, type MarketplaceItem } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { readSkill, readSnapshot } from "./installed.ts";
import { contentId, effectiveBots, type BotList, type BundleIndex, type InstallService, type Installs } from "./installs.ts";
import { assignerOf, isAuthored, readAuthored, REVISION_KEY, type AuthoredInstall } from "./authored.ts";
import type { ToolServerGuard } from "./toolservers.ts";
import { expandSpec, parseSkillMarkdown } from "./validate.ts";

type Result = { skills: InstalledSkill[]; mcpServers: InstalledMcpServer[] };
/** A tool server, with what decides whether it may be handed to a bot right now. */
interface Candidate {
  server: InstalledMcpServer;
  item: MarketplaceItem;
  installedBy: string | undefined;
  /** Runs on the server host: needs an admin's install behind it. */
  hostRun: boolean;
  /** Carries the installer's stored secrets: needs its installer's account to be active. */
  credentialed: boolean;
}
type Computed = { skills: InstalledSkill[]; mcpServers: Candidate[] };
type Installer = { active: boolean; admin: boolean };
/** One install record that puts an item on bots: the item's own, or a bundle containing it. */
type Grant = { botIds: BotList; installedBy: string | undefined };
type Content = InstalledSkill | MarketplaceItem;

/**
 * How long a tool server's address check is trusted. Not a security boundary: every request to a tool server
 * goes through `toolServerFetch`, which checks the address it connects to (trusting a lookup for as long).
 */
const TOOL_SERVER_CHECK_MS = 30_000;
const MAX_ADDRESS_CHECKS = 256;

/** Freezes a result shared between callers, so one caller cannot change what another sees. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return value;
}

/** For each item a bot can get, the install records that put it on bots. */
function grantsOf(installs: Installs, bundles: BundleIndex): Map<string, Grant[]> {
  const grants = new Map<string, Grant[]>();
  for (const [id, doc] of installs) {
    if (doc.data.type === "bundle" || isAuthored(doc.data)) continue;
    // A record a bundle installed holds the union of its bundles' bots: those bundles are its grants.
    const list: Grant[] = doc.data.viaBundle ? [] : [{ botIds: doc.data.botIds, installedBy: doc.data.installedBy }];
    for (const [bundleId, members] of bundles) {
      const bundle = installs.get(bundleId);
      if (bundle && members.includes(id)) list.push({ botIds: bundle.data.botIds, installedBy: bundle.data.installedBy });
    }
    grants.set(id, list);
  }
  return grants;
}

interface View {
  /** Value of `invalidate`'s counter when this view was loaded or last confirmed. */
  generation: number;
  /** REVISION_KEY's version (null while absent) read before the records were. */
  revision: number | null;
  /** Every install key with its document version. */
  records: string;
  checkedAt: number;
  installs: Installs;
  effective: Map<string, BotList>;
  grants: Map<string, Grant[]>;
  perBot: Map<string, Promise<Computed>>;
  /** Reasons already logged, so a skipped server is reported once per view rather than every turn. */
  logged: Set<string>;
}

/** A snapshot read from the object store; `found` once it resolved to one. */
interface ContentEntry {
  value: Promise<Content | null>;
  found: boolean;
}

export class CapabilityCache implements BotCapabilities {
  private readonly ctx: AppContext;
  private readonly installs: InstallService;
  private readonly revalidateMs: number;
  private readonly guard: ToolServerGuard;
  private readonly installers = new Map<string, { at: number; value: Promise<Installer> }>();
  private readonly bots = new Map<string, { at: number; value: Promise<Doc<Bot> | null> }>();
  private readonly addressChecks = new Map<string, { at: number; value: Promise<string | null> }>();
  /** By `${type}:${itemId}@${contentId}`, shared by every view: what is stored under a content id never changes. */
  private content = new Map<string, ContentEntry>();
  private view: View | null = null;
  private generation = 0;
  private loading: { generation: number; promise: Promise<View> } | null = null;

  constructor(ctx: AppContext, installs: InstallService, revalidateMs: number, guard: ToolServerGuard) {
    this.ctx = ctx;
    this.installs = installs;
    this.revalidateMs = revalidateMs;
    this.guard = guard;
  }

  /** Call after this process changed an install. */
  invalidate(): void {
    this.generation++;
  }

  async forBot(botId: string): Promise<Result> {
    const view = await this.current();
    let result = view.perBot.get(botId);
    if (!result) {
      result = this.compute(view, botId);
      view.perBot.set(botId, result);
      result.catch(() => view.perBot.delete(botId));
    }
    const candidates = await result;
    let creator: Promise<string | undefined> | undefined;
    const createdBy = () => creator ??= this.bot(botId).then((bot) => bot?.data.createdBy);
    const allowed = await Promise.all(candidates.skills.map(skill => {
      const install = view.installs.get(skill.itemId)!.data;
      return isAuthored(install) ? this.assignmentAllows(install, botId) : this.reaches(view, skill.itemId, botId, createdBy);
    }));
    const usable = await Promise.all(candidates.mcpServers.map(async candidate =>
      await this.reaches(view, candidate.server.itemId, botId, createdBy) && await this.usable(view, candidate)));
    // The entries were frozen when computed, so they are handed out without copying.
    return {
      skills: candidates.skills.filter((_, i) => allowed[i]),
      mcpServers: candidates.mcpServers.filter((_, i) => usable[i]).map(candidate => candidate.server),
    };
  }

  /** Whether the person who put a bot-created skill on this bot may still decide for it: they manage it, or are an admin. */
  private async assignmentAllows(install: AuthoredInstall, botId: string): Promise<boolean> {
    const who = assignerOf(install, botId);
    if (!who || !/^[A-Za-z0-9_-]{1,100}$/.test(botId)) return false;
    const bot = await this.bot(botId);
    return !!bot && (bot.data.createdBy === who || (await this.installer(who)).admin);
  }

  /** The bot's record, read at most every `revalidateMs`. */
  private bot(botId: string): Promise<Doc<Bot> | null> {
    if (!KEY_PATTERN.test(keys.bot(botId))) return Promise.resolve(null);
    const cached = this.bots.get(botId);
    const now = this.ctx.now();
    if (cached && now - cached.at < this.revalidateMs) return cached.value;
    const value = this.ctx.docs.get<Bot>(keys.workspace, keys.bot(botId));
    const entry = { at: now, value };
    this.bots.set(botId, entry);
    value.catch(() => {
      if (this.bots.get(botId) === entry) this.bots.delete(botId);
    });
    return value;
  }

  /**
   * Whether an install record puts the item on this bot: its list names the bot, or is "all".
   * A record whose installer is not an active admin reaches only the bots that person manages,
   * whatever its list says (older records may name other people's bots, or "all").
   * Records from before installs had an owner keep their list.
   */
  private async reaches(view: View, itemId: string, botId: string, createdBy: () => Promise<string | undefined>): Promise<boolean> {
    for (const { botIds, installedBy } of view.grants.get(itemId) ?? []) {
      if (botIds !== "all" && !botIds.includes(botId)) continue;
      if (installedBy === undefined || (await this.installer(installedBy)).admin) return true;
      if (mayManage({ userId: installedBy, role: "member" }, await createdBy())) return true;
    }
    return false;
  }

  private async usable(view: View, candidate: Candidate): Promise<boolean> {
    const skip = (message: string) => {
      const key = `${candidate.server.itemId}:${message}`;
      if (!view.logged.has(key)) this.ctx.log("marketplace", message, { itemId: candidate.server.itemId });
      view.logged.add(key);
      return false;
    };
    // A tool server that runs on the server HOST is only handed to bots when an admin installed it.
    // Installs made before installs had an owner, or by someone who is not (or no longer) an admin, are skipped.
    if (candidate.hostRun && !(await this.installer(candidate.installedBy)).admin) {
      return skip("a host-run MCP server was not installed by an admin; skipping it until an admin installs it again");
    }
    // Stored credentials are their installer's: once that account is disabled or deleted, bots stop using them.
    // Installs from before installs had an owner cannot be told apart and keep working.
    if (candidate.credentialed && candidate.installedBy !== undefined && !(await this.installer(candidate.installedBy)).active) {
      return skip("an MCP server's installer is disabled or deleted; skipping it until someone installs it again with their own secrets");
    }
    const problem = await this.addressProblem(candidate.item);
    if (problem) return skip(`a registry MCP server's address was refused: ${problem}`);
    return true;
  }

  /** `guard.problem` for the item's tool server, trusted for TOOL_SERVER_CHECK_MS. */
  private addressProblem(item: MarketplaceItem): Promise<string | null> {
    const url = item.mcp?.transport === "http" ? item.mcp.url : undefined;
    if (url === undefined) return this.guard.problem(item);
    const key = JSON.stringify([item.source, url]);
    const now = this.ctx.now();
    const cached = this.addressChecks.get(key);
    if (cached && now - cached.at < TOOL_SERVER_CHECK_MS) return cached.value;
    if (cached) this.addressChecks.delete(key);
    while (this.addressChecks.size >= MAX_ADDRESS_CHECKS) this.addressChecks.delete(this.addressChecks.keys().next().value!);
    const value = this.guard.problem(item);
    const entry = { at: now, value };
    this.addressChecks.set(key, entry);
    value.catch(() => {
      if (this.addressChecks.get(key) === entry) this.addressChecks.delete(key);
    });
    return value;
  }

  /** Whether a person's account is active and an admin, read at most every `revalidateMs`. */
  private installer(userId: string | undefined): Promise<Installer> {
    if (userId === undefined) return Promise.resolve({ active: false, admin: false });
    if (userId === "service") return Promise.resolve({ active: true, admin: true });
    const cached = this.installers.get(userId);
    if (cached && this.ctx.now() - cached.at < this.revalidateMs) return cached.value;
    const value = (async (): Promise<Installer> => {
      if (!KEY_PATTERN.test(keys.user(userId))) return { active: false, admin: false };
      const user = await this.ctx.docs.get<{ role?: string; disabled?: boolean }>(keys.workspace, keys.user(userId));
      const active = Boolean(user && !user.data.disabled);
      return { active, admin: active && user!.data.role === "admin" };
    })();
    this.installers.set(userId, { at: this.ctx.now(), value });
    value.catch(() => this.installers.delete(userId));
    return value;
  }

  private async current(): Promise<View> {
    const generation = this.generation;
    const view = this.view;
    if (view && view.generation === generation && this.ctx.now() - view.checkedAt < this.revalidateMs) return view;
    if (this.loading?.generation !== generation) {
      const promise = this.revalidate(generation).finally(() => {
        if (this.loading?.promise === promise) this.loading = null;
      });
      this.loading = { generation, promise };
    }
    return this.loading!.promise;
  }

  private async revision(): Promise<number | null> {
    return (await this.ctx.docs.get(keys.workspace, REVISION_KEY))?.version ?? null;
  }

  /** Confirms the view when the marketplace revision has not moved since it was read; otherwise reads the records again. */
  private async revalidate(generation: number): Promise<View> {
    const revision = await this.revision();
    const previous = this.view;
    if (previous && previous.generation === generation && previous.revision === revision) {
      previous.checkedAt = this.ctx.now();
      return previous;
    }
    return this.reload(generation, revision);
  }

  private async reload(generation: number, revision: number | null): Promise<View> {
    // `revision` was read before the records, so a change landing in between is seen at the next revalidation.
    const installs = await this.installs.load();
    const records = [...installs.values()].map((doc) => `${doc.sk}:${contentId(doc.data)}:${doc.version}`).sort().join("|");
    const checkedAt = this.ctx.now();
    const previous = this.view;
    if (previous && previous.records === records) {
      // Nothing changed: keep the cached results.
      previous.generation = Math.max(previous.generation, generation);
      previous.revision = revision;
      previous.checkedAt = checkedAt;
      return previous;
    }
    const bundles = await this.installs.bundleIndex(installs);
    const view: View = { generation, revision, records, checkedAt, installs, effective: effectiveBots(installs, bundles), grants: grantsOf(installs, bundles), perBot: new Map(), logged: new Set() };
    if (generation === this.generation) {
      this.view = view;
      // Keep the snapshots still installed; one that was missing is looked for again.
      const wanted = new Set([...installs.values()].map((doc) => contentKey(doc.data.type, doc.data.itemId, contentId(doc.data))));
      this.content = new Map([...this.content].filter(([key, entry]) => entry.found && wanted.has(key)));
    }
    return view;
  }

  private cached<T extends Content>(key: string, load: () => Promise<T | null>): Promise<T | null> {
    let entry = this.content.get(key);
    if (!entry) {
      const created: ContentEntry = { value: load().then((value) => (value ? deepFreeze(value) : null)), found: false };
      created.value.then(
        (value) => { created.found = value !== null; },
        () => { if (this.content.get(key) === created) this.content.delete(key); },
      );
      this.content.set(key, created);
      entry = created;
    }
    return entry.value as Promise<T | null>;
  }

  private async compute(view: View, botId: string): Promise<Computed> {
    const skills: InstalledSkill[] = [];
    const mcpServers: Candidate[] = [];
    const reachable = [...view.installs]
      .sort(([a], [b]) => a.localeCompare(b))
      .filter(([itemId, doc]) => {
        if (doc.data.type === "bundle") return false;
        const bots = view.effective.get(itemId) ?? [];
        return bots === "all" || bots.includes(botId);
      });
    // Start every object-store read at once; the results are used in order below.
    const reads = new Map(reachable.flatMap(([itemId, doc]) => {
      const install = doc.data;
      if (install.type === "skill" && install.authoredItem !== undefined) return [];
      const key = contentKey(install.type, itemId, contentId(install));
      const read = install.type === "skill"
        ? this.cached(key, () => readSkill(this.ctx.objects, itemId, contentId(install)))
        : this.cached(key, () => readSnapshot(this.ctx.objects, itemId, contentId(install)));
      // Rejections are taken up below, in order; this keeps one that is never reached from going unhandled.
      read.catch(() => {});
      return [[itemId, read] as const];
    }));
    for (const [itemId, doc] of reachable) {
      const install = doc.data;

      if (install.type === "skill") {
        if (install.authoredItem !== undefined) {
          const item = readAuthored(install);
          const main = item?.skill?.files.find((file) => file.path === "SKILL.md");
          const parsed = main && parseSkillMarkdown(main.content);
          if (!item || !parsed) {
            this.ctx.log("marketplace", "a bot-created skill record is malformed; skipping it", { itemId });
            continue;
          }
          skills.push(deepFreeze({ itemId, name: item.name, description: item.description, instructions: parsed.body, files: {} }));
          continue;
        }
        const skill = (await reads.get(itemId)) as InstalledSkill | null;
        if (skill) skills.push(skill);
        else this.ctx.log("marketplace", "installed skill has no readable SKILL.md in the object store; skipping it", { itemId, version: install.version });
        continue;
      }

      const snapshot = (await reads.get(itemId)) as MarketplaceItem | null;
      if (!snapshot?.mcp) {
        this.ctx.log("marketplace", "installed MCP server has no readable snapshot in the object store; skipping it", { itemId, version: install.version });
        continue;
      }
      const secrets: Record<string, string> = {};
      let readable = true;
      for (const [name, encrypted] of Object.entries(install.secretsEnc)) {
        try {
          secrets[name] = this.ctx.secrets.decrypt(encrypted, { aad: secretAad.install(itemId, name), allowUnbound: true });
        } catch {
          // Most likely BOTYARD_SECRET_KEY changed since the secret was saved.
          this.ctx.log("marketplace", "an install secret could not be decrypted; skipping the MCP server until it is saved again", { itemId, secret: name });
          readable = false;
        }
      }
      if (readable) {
        const secretValues = Object.values(secrets).filter(Boolean);
        const server: InstalledMcpServer = {
          itemId,
          name: snapshot.name,
          spec: expandSpec(snapshot.mcp, secrets),
        };
        if (secretValues.length > 0) {
          // Non-enumerable so accidental JSON.stringify or object spread never serializes raw secret values.
          Object.defineProperty(server, "secretValues", { value: secretValues, enumerable: false });
        }
        mcpServers.push({
          server: deepFreeze(server),
          item: snapshot,
          installedBy: install.installedBy,
          hostRun: snapshot.mcp.transport === "stdio" && snapshot.mcp.runsOn === "host",
          credentialed: Object.keys(install.secretsEnc).length > 0,
        });
      }
    }
    return { skills, mcpServers };
  }
}

function contentKey(type: string, itemId: string, id: string): string {
  return `${type}:${itemId}@${id}`;
}
