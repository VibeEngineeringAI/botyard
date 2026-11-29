/**
 * Marketplace: a catalog of skills, MCP servers and bundles, the install
 * records that attach them to bots, and the `capabilities` service the chat
 * module asks for each bot's installed skills and MCP servers.
 *
 * Routes: see `[marketplace]` in packages/core/src/api.ts, plus
 *   POST /api/marketplace/refresh -> { registries: RegistryReport[] }   (re-fetches BOTYARD_REGISTRIES)
 *   GET  /api/installs/:itemId/grants -> InstallGrants   (what puts an installed item on bots, and what uninstalling it would do)
 */
import { MarketplaceItemType, keys, mayManage, type Bot, type Install, type CustomItemDetail, type InstallOnBotResult, type MarketplaceItem, type MarketplaceItemDetail, type MarketplaceItemSummary, type PublicInstall, type SecretSpec, type Viewer, type WorkspaceMarketplace } from "@botyard/core";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { CapabilityCache } from "./capabilities.ts";
import { Catalog, DEFAULT_CATALOG_DIR, loadBuiltinCatalog } from "./catalog.ts";
import { AuthoredAssignments, isAuthored, readAuthored, type AuthoredInstall } from "./authored.ts";
import { CUSTOM_SOURCE, removeCustom, type CustomItemRecord } from "./custom.ts";
import { contentId, effectiveBots, grantsOf, InstallRequest, InstallService, toPublic, unionBots, type BotList, type Grant, type RemovalPreview } from "./installs.ts";
import { readSnapshot } from "./installed.ts";
import { parseRegistryList, refreshRegistries, type RegistryReport } from "./registries.ts";
import { ToolServerGuard, type Resolve } from "./toolservers.ts";
import { isBotMcpId } from "./validate.ts";

export interface MarketplaceOptions {
  /** Folder of built-in items. Default: `./catalog` next to this file. */
  catalogDir?: string;
  /** Throw on an invalid built-in item instead of logging and skipping it. Default: on when NODE_ENV is "test" or BOTYARD_STRICT_CATALOG=1. */
  strictCatalog?: boolean;
  /** Used for remote registries. Default: the global fetch, looked up at call time. */
  fetch?: typeof fetch;
  /** Default 10000. */
  registryTimeoutMs?: number;
  /** Largest registry response. Default 5 MiB. */
  registryMaxBytes?: number;
  /** Default 1000. */
  registryMaxItems?: number;
  /** Fetch registries during setup: in the background (default), awaited (tests), or not at all. */
  refreshOnStartup?: "background" | "await" | false;
  /** How stale `forBot` may be with respect to installs changed by other server processes. Default 2000. */
  revalidateMs?: number;
  /** Resolves a registry tool server's host name. Default: the system resolver. */
  resolve?: Resolve;
}

/** The parts of an installed snapshot the install form needs. */
export type InstalledManifest = Pick<MarketplaceItem, "version" | "secrets" | "bundle" | "mcp">;

/**
 * `GET /api/installs/:itemId/grants`. Not in the core API contract yet: the web
 * client needs it to say truthfully what an install reaches and what an
 * uninstall leaves behind (bundle membership is the installed snapshot's).
 */
export interface InstallGrants {
  install: PublicInstall;
  /** For a skill or MCP server: every record putting it on bots. Empty for a bundle. */
  grants: Grant[];
  /** The bots it is on through all its grants (a bundle: its own list). */
  reach: BotList;
  uninstall: RemovalPreview;
  /** Display names of every item id mentioned above. */
  names: Record<string, string>;
  /** Those of them no longer in the catalog: they can be uninstalled but not changed. */
  delisted: string[];
}

function summarize(item: MarketplaceItem, installedOn: MarketplaceItemSummary["installedOn"]): MarketplaceItemSummary {
  const { id, type, name, publisher, description, version, categories, icon, source } = item;
  return { id, type, name, publisher, description, version, categories, icon, source, installedOn };
}

function matches(item: MarketplaceItem, query: string): boolean {
  const needle = query.toLowerCase();
  return [item.name, item.description, item.publisher, ...item.categories].some((field) => field.toLowerCase().includes(needle));
}

export function createMarketplaceModule(options: MarketplaceOptions = {}): ServerModule {
  return {
    name: "marketplace",
    async setup(app, ctx) {
      const env = ctx.config.env;
      const strict = options.strictCatalog ?? (env.NODE_ENV === "test" || env.BOTYARD_STRICT_CATALOG === "1");
      const builtin = loadBuiltinCatalog(options.catalogDir ?? DEFAULT_CATALOG_DIR, {
        strict,
        onInvalid: (id, reason) => ctx.log("marketplace", `skipping invalid built-in item ${id}: ${reason}`),
      });
      const configured = parseRegistryList(env.BOTYARD_REGISTRIES);
      const hosts = new Set(configured.registries.map((registry) => registry.host));
      const catalog = new Catalog(ctx, builtin, () => hosts);

      const revalidateMs = options.revalidateMs ?? 2000;
      const guard = new ToolServerGuard({
        allow: env.BOTYARD_MCP_ALLOW, now: ctx.now, cacheMs: revalidateMs, ...(options.resolve ? { resolve: options.resolve } : {}),
      });
      const installs = new InstallService(ctx, catalog, guard, (itemIds) => {
        for (const itemId of itemIds) ctx.events.publish({ type: "install.changed", itemId });
      });
      const capabilities = new CapabilityCache(ctx, installs, revalidateMs, guard);
      ctx.services.capabilities = capabilities;
      ctx.services.marketplace = workspaceMarketplace(ctx, catalog, installs, guard, capabilities);
      ctx.onShutdown(ctx.events.subscribe(event => {
        if (event.type === "install.changed") capabilities.invalidate();
      }));

      const shutdown = new AbortController();
      ctx.onShutdown(() => shutdown.abort());
      let refreshing: Promise<RegistryReport[]> | null = null;
      const refresh = () => {
        refreshing ??= refreshRegistries(
          ctx,
          new Set(builtin.keys()),
          configured,
          {
            fetch: () => options.fetch ?? globalThis.fetch,
            timeoutMs: options.registryTimeoutMs ?? 10_000,
            maxBytes: options.registryMaxBytes ?? 5 * 1024 * 1024,
            maxItems: options.registryMaxItems ?? 1000,
            itemProblem: (item) => guard.urlProblem(item),
          },
          shutdown.signal,
        ).finally(() => {
          refreshing = null;
        });
        return refreshing;
      };
      const logReports = (reports: RegistryReport[]) => {
        for (const report of reports) {
          if (!report.ok) ctx.log("marketplace", `registry ${report.url} was not refreshed: ${report.error}`);
          else if (report.invalid) ctx.log("marketplace", `registry ${report.url}: skipped ${report.invalid} invalid items`, { problems: report.problems });
        }
      };

      const startup = options.refreshOnStartup ?? "background";
      if (startup !== false && (configured.registries.length || configured.rejected.length)) {
        if (startup === "await") logReports(await refresh());
        else
          refresh().then(logReports, (error: unknown) =>
            ctx.log("marketplace", "refreshing registries failed", { error: error instanceof Error ? error.message : String(error) }),
          );
      }

      async function publicInstall(record: AuthoredInstall, assignments = new AuthoredAssignments(ctx.docs)) {
        const install = toPublic(record);
        if (isAuthored(record)) install.botIds = await assignments.targets(record);
        return install;
      }

      app.get("/api/marketplace/items", async (c) => {
        const type = c.req.query("type");
        if (type !== undefined && !MarketplaceItemType.safeParse(type).success) {
          throw new HttpError(400, "invalid_request", `type must be one of ${MarketplaceItemType.options.join(", ")}.`);
        }
        const category = c.req.query("category")?.toLowerCase();
        const q = c.req.query("q")?.trim();
        const current = await installs.load();
        const effective = effectiveBots(current, await installs.bundleIndex(current));
        const authored = [...current.values()].flatMap((doc) => readAuthored(doc.data) ?? []);
        const assignments = new AuthoredAssignments(ctx.docs);
        const items = (await catalog.all(authored))
          .filter((item) => !type || item.type === type)
          .filter((item) => !category || item.categories.some((entry) => entry.toLowerCase() === category))
          .filter((item) => !q || matches(item, q))
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
          .map(async (item) => {
            const record = current.get(item.id)?.data;
            if (record && isAuthored(record)) return summarize(item, await assignments.targets(record));
            return summarize(item, record ? (item.type === "bundle" ? record.botIds : (effective.get(item.id) ?? record.botIds)) : null);
          });
        return c.json({ items: await Promise.all(items) });
      });

      app.get("/api/marketplace/items/:id", async (c) => {
        const item = await catalog.get(c.req.param("id"));
        if (!item) throw notFound("Marketplace item");
        const install = (await ctx.docs.get<AuthoredInstall>(keys.workspace, keys.install(item.id)))?.data;
        if (!install) return c.json({ ...item, ...(await customDetail(item, viewerOf(c), false)) } satisfies MarketplaceItemDetail);
        // What the install was made from: saving keeps it until the person asks for the catalog's version.
        // Not in the core MarketplaceItemDetail yet (contract request). Omitted when the snapshot cannot be read.
        const manifest = isAuthored(install) ? null : await installs.installedManifest(install);
        const installed = manifest && {
          version: manifest.version,
          secrets: manifest.secrets,
          ...(manifest.bundle ? { bundle: manifest.bundle } : {}),
          ...(manifest.mcp ? { mcp: manifest.mcp } : {}),
        };
        const detail: MarketplaceItemDetail & { installed?: InstalledManifest } = {
          ...item, install: await publicInstall(install), ...(installed ? { installed } : {}), ...(await customDetail(item, viewerOf(c), true)),
        };
        return c.json(detail);
      });

      async function customDetail(item: MarketplaceItem, viewer: Viewer, installed: boolean): Promise<{ custom?: CustomItemDetail }> {
        if (item.source !== CUSTOM_SOURCE) return {};
        const doc = await ctx.docs.get<CustomItemRecord>(keys.workspace, keys.customItem(item.id));
        if (!doc) return {};
        const { createdBy, botId, createdAt } = doc.data;
        return { custom: { ...(createdBy ? { createdBy } : {}), botId, createdAt, removable: !installed && mayManage(viewer, createdBy) } };
      }

      app.delete("/api/marketplace/items/:id", async (c) => {
        const id = c.req.param("id");
        await removeCustom(ctx.docs, id, viewerOf(c));
        ctx.events.publish({ type: "install.changed", itemId: id });
        return c.json({ ok: true });
      });

      app.post("/api/marketplace/refresh", async (c) => {
        const registries = await refresh();
        logReports(registries);
        return c.json({ registries });
      });

      app.get("/api/installs", async (c) => {
        const assignments = new AuthoredAssignments(ctx.docs);
        const items = await Promise.all([...(await installs.load()).values()].map(doc => publicInstall(doc.data, assignments)));
        items.sort((a, b) => a.itemId.localeCompare(b.itemId));
        return c.json({ items });
      });

      app.get("/api/installs/:itemId/grants", async (c) => {
        const itemId = c.req.param("itemId");
        const current = await installs.load();
        const doc = current.get(itemId);
        if (!doc) throw notFound("Install");
        const bundles = await installs.bundleIndex(current);
        const grants = isAuthored(doc.data) ? [] : grantsOf(current, bundles, itemId);
        // One read of the records serves the grants and the preview, so they describe the same moment.
        const uninstall = isAuthored(doc.data)
          ? ({ allowed: false, code: "authored", message: "" } as const)
          : await installs.previewRemoval(itemId, viewerOf(c), { installs: current, bundles });
        const ids = new Set([itemId, ...grants.flatMap((g) => g.bundleId ?? [])]);
        if (uninstall.allowed) for (const effect of uninstall.effects) for (const id of [effect.itemId, ...effect.grantsAfter.flatMap((g) => g.bundleId ?? [])]) ids.add(id);
        const names: Record<string, string> = {};
        const delisted: string[] = [];
        for (const id of ids) {
          const record = current.get(id)?.data;
          const listed = await catalog.get(id);
          if (!listed) delisted.push(id);
          // A delisted item keeps the name it was installed under.
          names[id] = listed?.name ?? (record ? (await readSnapshot(ctx.objects, id, contentId(record)))?.name : undefined) ?? id;
        }
        const install = await publicInstall(doc.data);
        const body: InstallGrants = {
          install,
          grants,
          // A bot-created skill reaches only the bots its assigners still manage, which the stored list does not say.
          reach: grants.length ? unionBots(grants.map((g) => g.botIds)) : install.botIds,
          uninstall,
          names,
          delisted: delisted.sort(),
        };
        return c.json(body);
      });

      app.put("/api/installs/:itemId", async (c) => {
        const input = await readJson(c, InstallRequest);
        const install = await installs.put(c.req.param("itemId"), input, viewerOf(c));
        return c.json(await publicInstall(install));
      });

      app.delete("/api/installs/:itemId", async (c) => {
        await installs.remove(c.req.param("itemId"), viewerOf(c));
        return c.json({ ok: true });
      });

      app.get("/api/bots/:id/capabilities", async (c) => {
        const id = c.req.param("id");
        const bot = /^[A-Za-z0-9_-]{1,100}$/.test(id) ? await ctx.docs.get<Bot>(keys.workspace, keys.bot(id)) : null;
        if (!bot) throw notFound("Bot");
        const { skills, mcpServers } = await capabilities.forBot(id);
        return c.json({
          skills: skills.map(({ itemId, name, description }) => ({ itemId, name, description })),
          mcpServers: mcpServers.map(({ itemId, name, spec }) => ({ itemId, name, transport: spec.transport })),
        });
      });
    },
  };
}

/** The chat tools' way into the catalog and installs (see `WorkspaceMarketplace`). */
function workspaceMarketplace(ctx: AppContext, catalog: Catalog, installs: InstallService, guard: ToolServerGuard, capabilities: CapabilityCache): WorkspaceMarketplace {
  async function missingSecrets(item: MarketplaceItem, current: Map<string, { data: AuthoredInstall }>): Promise<SecretSpec[]> {
    const members = await Promise.all((item.bundle?.items ?? []).map((id) => catalog.get(id)));
    const missing: SecretSpec[] = [];
    for (const listed of [item, ...members]) {
      if (!listed) continue;
      const record = current.get(listed.id)?.data;
      // An existing install keeps the manifest it was made from, so its secrets are what count.
      const entry = (record && !isAuthored(record) && (await installs.installedManifest(record))) || listed;
      const stored = record?.secretsEnc ?? {};
      for (const secret of entry.secrets) if (secret.required && !stored[secret.name] && !missing.some((m) => m.name === secret.name)) missing.push(secret);
    }
    return missing;
  }

  return {
    async search({ q, type }) {
      const current = await installs.load();
      const authored = [...current.values()].flatMap((doc) => readAuthored(doc.data) ?? []);
      const needle = q?.trim();
      return (await catalog.all(authored))
        .filter((item) => !type || item.type === type)
        .filter((item) => !needle || matches(item, needle))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },

    get: (itemId) => catalog.get(itemId),

    async missingSecrets(itemId) {
      const item = await catalog.get(itemId);
      if (!item) throw notFound("Marketplace item");
      return missingSecrets(item, await installs.load());
    },

    async installOnBot(itemId, botId, viewer): Promise<InstallOnBotResult> {
      const item = await catalog.get(itemId);
      if (!item) throw new HttpError(404, "not_found", `There is no Marketplace item "${itemId}".`);
      // What the bot is actually given, by the capability cache's own rules (grants, installers, address checks).
      if (item.type !== "bundle") {
        const given = await capabilities.forBot(botId);
        if ([...given.skills, ...given.mcpServers].some((entry) => entry.itemId === itemId)) return { item, outcome: "already_installed", missingSecrets: [] };
      }
      const current = await installs.load();
      const missing = await missingSecrets(item, current);
      if (missing.length) return { item, outcome: "needs_secrets", missingSecrets: missing };
      const outcome = await installs.addBot(itemId, botId, viewer);
      if (outcome === "added") return { item, outcome: "installed", missingSecrets: [] };
      if (item.type === "bundle") return { item, outcome: "already_installed", missingSecrets: [] };
      throw new HttpError(409, "not_reaching", `${item.name} is already listed for this bot but does not reach it: whoever installed it may no longer be able to give it to this bot, or its server's address is refused. Check its Marketplace page.`);
    },

    toolServerProblem: (url) => guard.problem({ source: CUSTOM_SOURCE, mcp: { transport: "http", url, headers: {} } }),
  };
}

export default createMarketplaceModule();
