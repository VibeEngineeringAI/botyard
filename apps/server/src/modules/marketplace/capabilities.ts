/**
 * `BotCapabilities.forBot`, called by the chat module on every turn.
 *
 * Results are cached per bot. The cache belongs to one view of the install
 * records; it is dropped when this process changes an install (`invalidate`)
 * and, for changes made by other server processes sharing the store, when a
 * revalidation (at most every `revalidateMs`) finds the records changed. In
 * the steady state only bot-created skill permissions, and who stands behind
 * tool servers (read at most every `revalidateMs`), need fresh reads.
 */
import { KEY_PATTERN, keys, mayManage, type Bot, type BotCapabilities, type InstalledMcpServer, type InstalledSkill, type MarketplaceItem } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { readSkill, readSnapshot } from "./installed.ts";
import { contentId, effectiveBots, type BotList, type BundleIndex, type InstallService, type Installs } from "./installs.ts";
import { AuthoredAssignments, isAuthored, readAuthored } from "./authored.ts";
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
  /** Every install key with its document version. */
  records: string;
  checkedAt: number;
  installs: Installs;
  effective: Map<string, BotList>;
  grants: Map<string, Grant[]>;
  perBot: Map<string, Promise<Computed>>;
  content: Map<string, Promise<InstalledSkill | MarketplaceItem | null>>;
  /** Reasons already logged, so a skipped server is reported once per view rather than every turn. */
  logged: Set<string>;
}

export class CapabilityCache implements BotCapabilities {
  private readonly ctx: AppContext;
  private readonly installs: InstallService;
  private readonly revalidateMs: number;
  private readonly guard: ToolServerGuard;
  private readonly installers = new Map<string, { at: number; value: Promise<Installer> }>();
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
    const assignments = new AuthoredAssignments(this.ctx.docs);
    let creator: Promise<string | undefined> | undefined;
    const createdBy = () => creator ??= (async () => KEY_PATTERN.test(keys.bot(botId))
      ? (await this.ctx.docs.get<Bot>(keys.workspace, keys.bot(botId)))?.data.createdBy : undefined)();
    const allowed = await Promise.all(candidates.skills.map(skill => {
      const install = view.installs.get(skill.itemId)!.data;
      return isAuthored(install) ? assignments.allows(install, botId) : this.reaches(view, skill.itemId, botId, createdBy);
    }));
    const usable = await Promise.all(candidates.mcpServers.map(async candidate =>
      await this.reaches(view, candidate.server.itemId, botId, createdBy) && await this.usable(view, candidate)));
    return structuredClone({
      skills: candidates.skills.filter((_, i) => allowed[i]),
      mcpServers: candidates.mcpServers.filter((_, i) => usable[i]).map(candidate => candidate.server),
    });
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
    const problem = await this.guard.problem(candidate.item);
    if (problem) return skip(`a registry MCP server's address was refused: ${problem}`);
    return true;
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
      const promise = this.reload(generation).finally(() => {
        if (this.loading?.promise === promise) this.loading = null;
      });
      this.loading = { generation, promise };
    }
    return this.loading!.promise;
  }

  private async reload(generation: number): Promise<View> {
    const installs = await this.installs.load();
    const records = [...installs.values()].map((doc) => `${doc.sk}:${contentId(doc.data)}:${doc.version}`).sort().join("|");
    const checkedAt = this.ctx.now();
    const previous = this.view;
    if (previous && previous.records === records) {
      // Nothing changed: keep the cached results.
      previous.generation = Math.max(previous.generation, generation);
      previous.checkedAt = checkedAt;
      return previous;
    }
    const bundles = await this.installs.bundleIndex(installs);
    const view: View = { generation, records, checkedAt, installs, effective: effectiveBots(installs, bundles), grants: grantsOf(installs, bundles), perBot: new Map(), content: new Map(), logged: new Set() };
    if (generation === this.generation) this.view = view;
    return view;
  }

  private cached<T extends InstalledSkill | MarketplaceItem>(view: View, key: string, load: () => Promise<T | null>): Promise<T | null> {
    let entry = view.content.get(key) as Promise<T | null> | undefined;
    if (!entry) {
      entry = load();
      view.content.set(key, entry);
      entry.catch(() => view.content.delete(key));
    }
    return entry;
  }

  private async compute(view: View, botId: string): Promise<Computed> {
    const skills: InstalledSkill[] = [];
    const mcpServers: Candidate[] = [];
    for (const [itemId, doc] of [...view.installs].sort(([a], [b]) => a.localeCompare(b))) {
      const install = doc.data;
      if (install.type === "bundle") continue;
      const bots = view.effective.get(itemId) ?? [];
      if (bots !== "all" && !bots.includes(botId)) continue;
      const contentKey = `${install.type}:${itemId}@${install.version}`;

      if (install.type === "skill") {
        if (install.authoredItem !== undefined) {
          const item = readAuthored(install);
          const main = item?.skill?.files.find((file) => file.path === "SKILL.md");
          const parsed = main && parseSkillMarkdown(main.content);
          if (!item || !parsed) {
            this.ctx.log("marketplace", "a bot-created skill record is malformed; skipping it", { itemId });
            continue;
          }
          skills.push({ itemId, name: item.name, description: item.description, instructions: parsed.body, files: {} });
          continue;
        }
        const skill = await this.cached(view, contentKey, () => readSkill(this.ctx.objects, itemId, contentId(install)));
        if (skill) skills.push(skill);
        else this.ctx.log("marketplace", "installed skill has no readable SKILL.md in the object store; skipping it", { itemId, version: install.version });
        continue;
      }

      const snapshot = await this.cached(view, contentKey, () => readSnapshot(this.ctx.objects, itemId, contentId(install)));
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
          server,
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
