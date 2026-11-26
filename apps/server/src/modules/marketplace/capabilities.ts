/**
 * `BotCapabilities.forBot`, called by the chat module on every turn.
 *
 * Results are cached per bot. The cache belongs to one view of the install
 * records; it is dropped when this process changes an install (`invalidate`)
 * and, for changes made by other server processes sharing the store, when a
 * revalidation (at most every `revalidateMs`) finds the records changed. In
 * the steady state only bot-created skill permissions need fresh reads.
 */
import { KEY_PATTERN, keys, type BotCapabilities, type InstalledMcpServer, type InstalledSkill, type MarketplaceItem } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { readSkill, readSnapshot } from "./installed.ts";
import { contentId, effectiveBots, type BotList, type InstallService, type Installs } from "./installs.ts";
import { AuthoredAssignments, isAuthored, readAuthored } from "./authored.ts";
import { expandSpec, parseSkillMarkdown } from "./validate.ts";

type Result = { skills: InstalledSkill[]; mcpServers: InstalledMcpServer[] };

interface View {
  /** Value of `invalidate`'s counter when this view was loaded or last confirmed. */
  generation: number;
  /** Every install key with its document version. */
  records: string;
  checkedAt: number;
  installs: Installs;
  effective: Map<string, BotList>;
  perBot: Map<string, Promise<Result>>;
  content: Map<string, Promise<InstalledSkill | MarketplaceItem | null>>;
}

export class CapabilityCache implements BotCapabilities {
  private readonly ctx: AppContext;
  private readonly installs: InstallService;
  private readonly revalidateMs: number;
  private view: View | null = null;
  private generation = 0;
  private loading: { generation: number; promise: Promise<View> } | null = null;

  constructor(ctx: AppContext, installs: InstallService, revalidateMs: number) {
    this.ctx = ctx;
    this.installs = installs;
    this.revalidateMs = revalidateMs;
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
    const allowed = await Promise.all(candidates.skills.map(skill => {
      const install = view.installs.get(skill.itemId)!.data;
      return !isAuthored(install) || assignments.allows(install, botId);
    }));
    return structuredClone({ skills: candidates.skills.filter((_, i) => allowed[i]), mcpServers: candidates.mcpServers });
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
    const view: View = { generation, records, checkedAt, installs, effective: effectiveBots(installs, bundles), perBot: new Map(), content: new Map() };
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

  private async installedByAdmin(userId: string | undefined): Promise<boolean> {
    if (!userId) return false;
    if (userId === "service") return true;
    if (!KEY_PATTERN.test(keys.user(userId))) return false;
    const user = await this.ctx.docs.get<{ role?: string; disabled?: boolean }>(keys.workspace, keys.user(userId));
    return Boolean(user && user.data.role === "admin" && !user.data.disabled);
  }

  private async compute(view: View, botId: string): Promise<Result> {
    const skills: InstalledSkill[] = [];
    const mcpServers: InstalledMcpServer[] = [];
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
          secrets[name] = this.ctx.secrets.decrypt(encrypted);
        } catch {
          // Most likely BOTYARD_SECRET_KEY changed since the secret was saved.
          this.ctx.log("marketplace", "an install secret could not be decrypted; skipping the MCP server until it is saved again", { itemId, secret: name });
          readable = false;
        }
      }
      // A tool server that runs on the server HOST is only handed to bots when an admin installed it.
      // Installs made before installs had an owner, or by someone who is not (or no longer) an admin, are skipped.
      if (readable && snapshot.mcp.transport === "stdio" && snapshot.mcp.runsOn === "host" && !(await this.installedByAdmin(install.installedBy))) {
        this.ctx.log("marketplace", "a host-run MCP server was not installed by an admin; skipping it until an admin installs it again", { itemId });
        readable = false;
      }
      if (readable) mcpServers.push({ itemId, name: snapshot.name, spec: expandSpec(snapshot.mcp, secrets) });
    }
    return { skills, mcpServers };
  }
}
