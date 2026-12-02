import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { tool, type ToolApprovalStatus, type ToolSet } from "ai";
import { z } from "zod";
import { ConditionFailedError, keys, mayManage, MarketplaceItemType, newId, Routine, WebhookEndpoint, type Bot, type InstallOnBotResult, type MarketplaceItem, type TransactOp, type Viewer, type WorkspaceMarketplace } from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { secretAad } from "../../lib/secret-rotation.ts";
import { queryAll } from "../../lib/http.ts";
import { authoredInstall, authoredPublishOps, readAuthored, type AuthoredInstall } from "../marketplace/authored.ts";
import { authHeaderProblem, customPublishOps, customToolServer, readCustom, type CustomItemRecord } from "../marketplace/custom.ts";
import { parseSkillMarkdown } from "../marketplace/validate.ts";
import { describeCron, nextTime, schedule } from "../routines/cron.ts";
import { ToolError } from "./tools.ts";

const nameField = z.string().trim().min(1).max(80).regex(/^[^\r\n]+$/);
const promptField = z.string().trim().min(1).max(8000);
const MAX_PER_KIND: Record<Kind, number> = { skill: 3, routine: 3, webhook: 3, mcp: 5 };
type Kind = "skill" | "routine" | "webhook" | "mcp";
interface CreationEntry {
  id: string;
  sk: string;
  ownerId: string;
}

const resourceKeys = { skill: keys.install, routine: keys.routine, webhook: keys.hook, mcp: keys.customItem };
const KIND_NAMES: Record<Kind, string> = { skill: "skill", routine: "routine", webhook: "webhook", mcp: "tool server" };

const routineInput = z.object({
  name: nameField, prompt: promptField,
  cron: z.string().trim().max(100).optional(), timezone: z.string().max(80).default("UTC"),
});

function firstRun(cron: string, timezone: string, now: number) {
  if (!/^\d{1,2}(?:\s+\S+){4}$/.test(cron)) throw new HttpError(400, "invalid_cron", "Choose a five-field schedule with one numeric minute so the routine runs at most hourly.");
  return nextTime(schedule(cron, timezone), now);
}

/** The same validated schedule is previewed at request time and evaluated again when approved. */
export function routineApproval(input: unknown, now: number, requireManualApproval: boolean): ToolApprovalStatus {
  const parsed = routineInput.safeParse(input);
  if (!parsed.success) return { type: "denied", reason: "The routine settings are invalid." };
  const { cron, timezone } = parsed.data;
  if (cron === undefined) return requireManualApproval ? "user-approval" : "not-applicable";
  try {
    const at = firstRun(cron, timezone, now);
    const formatted = new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "short", timeZone: timezone }).format(at);
    return { type: "user-approval", reason: `If approved now, the first scheduled run is ${formatted} (${timezone}). The routine will continue on this schedule until paused.` };
  } catch (error) {
    if (error instanceof HttpError) return { type: "denied", reason: error.message };
    throw error;
  }
}

interface ResourceSettings {
  name: string;
  settings: unknown;
}

/** The quota stores references. Names and settings always come from the current resources, including for old quota records. */
async function createResource<T extends object>(
  ctx: AppContext, bot: Bot, viewer: Viewer, kind: Kind,
  build: (id: string, now: number) => T,
  describe: (record: T) => ResourceSettings,
  publish?: (record: T) => Promise<TransactOp[]>,
) {
  const quotaKey = `bot-creations#${bot.id}#${kind}`;
  const prefix = { skill: "bot-skill", routine: "rtn_bot", webhook: "hook_bot", mcp: "bot-mcp" }[kind];
  const rawId = newId(prefix, ctx.now());
  // Marketplace item ids are lowercase slugs: no underscore.
  const id = kind === "skill" || kind === "mcp" ? rawId.replace("_", "-") : rawId;
  const sk = resourceKeys[kind](id);
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await ctx.docs.get<Bot>(keys.workspace, keys.bot(bot.id));
    if (!current || !mayManage(viewer, current.data.createdBy)) throw new Error("Only a bot manager can create items for this bot.");
    if (current.data.archived) throw new Error(`${current.data.name} is archived, so nothing can be created for it.`);
    const quota = await ctx.docs.get<{ entries: CreationEntry[] }>(keys.workspace, quotaKey);
    const entries = quota?.data.entries ?? [];
    const documents = await Promise.all(entries.map(entry => ctx.docs.get<T>(keys.workspace, entry.sk)));
    const data = build(id, ctx.now());
    const wanted = describe(data);
    const live: CreationEntry[] = [];
    const checks: TransactOp[] = [];
    let nameTaken = false;
    for (const [index, entry] of entries.entries()) {
      const doc = documents[index];
      checks.push({ type: "check", sk: entry.sk, condition: doc ? { version: doc.version } : "absent" });
      if (!doc) continue;
      live.push({ id: entry.id, sk: entry.sk, ownerId: entry.ownerId });
      if (entry.ownerId !== viewer.userId) continue;
      const saved = describe(doc.data);
      if (saved.name.trim().toLowerCase() !== wanted.name.toLowerCase()) continue;
      if (isDeepStrictEqual(saved.settings, wanted.settings)) return { id: entry.id, created: false, name: saved.name };
      nameTaken = true;
    }
    if (nameTaken) throw new Error(`A bot-created ${KIND_NAMES[kind]} already uses that name with different settings. Review it or choose another name.`);
    if (live.length >= MAX_PER_KIND[kind]) throw new Error(`This bot already has ${MAX_PER_KIND[kind]} bot-created ${KIND_NAMES[kind]}s. Remove one before creating another.`);
    const writes: TransactOp[] = publish ? await publish(data) : [{ type: "put", sk, data, condition: "absent" }];
    try {
      await ctx.docs.transact(keys.workspace, [
        ...checks,
        { type: "check", sk: current.sk, condition: { version: current.version } },
        { type: "put", sk: quotaKey, data: { entries: [...live, { id, sk, ownerId: viewer.userId }] }, condition: quota ? { version: quota.version } : "absent" },
        ...writes,
      ]);
    } catch (error) {
      if (error instanceof ConditionFailedError) continue;
      throw error;
    }
    if (kind === "webhook") ctx.events.publish({ type: "webhook.changed", endpointId: id });
    if (kind === "routine") ctx.events.publish({ type: "routine.changed", routineId: id });
    if (kind === "skill" || kind === "mcp") ctx.events.publish({ type: "install.changed", itemId: id });
    return { id, name: wanted.name, created: true };
  }
  throw new Error("Another creation is in progress. Try again.");
}

export function creationTools(ctx: AppContext, bot: Bot, viewer: Viewer): ToolSet {
  const tools: ToolSet = {};
  if (ctx.modules.includes("marketplace")) {
    tools.create_skill = tool({
      description: "Publish reusable instructions in the workspace Marketplace and install them on yourself. Everyone in the workspace can read them. Exclude private chat details and secrets.",
      inputSchema: z.object({ name: nameField, description: z.string().trim().min(1).max(300).regex(/^[^\r\n]+$/), instructions: promptField }),
      execute: input => createResource<AuthoredInstall>(ctx, bot, viewer, "skill",
        (id, now) => authoredInstall(bot, viewer.userId, now, id, input.name, input.description, input.instructions),
        install => {
          const item = readAuthored(install);
          const main = item?.skill?.files.find(file => file.path === "SKILL.md");
          const instructions = main && parseSkillMarkdown(main.content)?.body;
          const assigned = install.botIds === "all" || install.botIds.includes(bot.id);
          return { name: item?.name ?? install.id, settings: [assigned, item?.description, instructions] };
        },
        install => authoredPublishOps(ctx.docs, install)),
    });
  }
  if (ctx.modules.includes("routines")) {
    tools.create_routine = tool({
      description: "Create a routine for yourself when the user wants a repeatable task. Omit cron for manual runs. Scheduled routines require approval before they start. Use five cron fields with a single numeric minute (at most hourly).",
      inputSchema: routineInput,
      execute: input => createResource(ctx, bot, viewer, "routine", (id, now) => {
        let trigger: Routine["trigger"] = { type: "manual" };
        let nextRunAt: number | undefined;
        if (input.cron !== undefined) {
          nextRunAt = firstRun(input.cron, input.timezone, now);
          trigger = { type: "schedule", cron: input.cron, timezone: input.timezone };
        }
        return Routine.parse({
          id, name: input.name, botId: bot.id, prompt: input.prompt, trigger,
          ...(nextRunAt !== undefined ? { nextRunAt } : {}),
          createdBy: viewer.userId, createdAt: now, updatedAt: now,
        });
      }, r => ({ name: r.name, settings: [r.botId, r.prompt, r.trigger, r.enabled] })),
    });
  }
  if (ctx.modules.includes("webhooks")) {
    tools.create_webhook = tool({
      description: "Create an HMAC-SHA256 signed webhook that sends a prompt to you. The user can obtain a signing secret with Rotate secret on the endpoint page. Use {{payload}} for the incoming body. Results are posted to this chat by default. Set postToChat to false when the user asks to opt out.",
      inputSchema: z.object({ name: nameField, prompt: promptField, postToChat: z.boolean().optional() }),
      execute: input => createResource<WebhookEndpoint>(ctx, bot, viewer, "webhook", (id, now) => {
        const endpoint = WebhookEndpoint.parse({
          id, name: input.name, createdBy: viewer.userId, createdAt: now, updatedAt: now,
          postToChat: input.postToChat, signature: { scheme: "hmac-sha256" }, secretEnc: ctx.secrets.encrypt(randomBytes(32).toString("hex"), { aad: secretAad.webhook(id) }),
          idempotency: {}, target: { type: "bot", botId: bot.id, promptTemplate: input.prompt },
        });
        return { ...endpoint, defaultKeySource: true };
      }, e => ({
        name: e.name, settings: [e.target, e.enabled, e.signature, e.idempotency, e.maxAttempts, e.postToChat ?? true, Boolean(e.secretEnc)],
      })).then(created => ({ ...created, url: webhookUrl(ctx, created.id), page: `/webhooks/${created.id}` })),
    });
  }
  const marketplace = ctx.services.marketplace;
  if (ctx.modules.includes("marketplace") && marketplace) Object.assign(tools, integrationTools(ctx, bot, viewer, marketplace));
  if (ctx.modules.includes("routines") || ctx.modules.includes("webhooks") || marketplace) {
    tools.list_integrations = tool({
      description: "List what is set up for you: your skills, connected tool servers (MCP), and the routines and webhooks this user can see. Use it before adding something, to check it is not there already.",
      inputSchema: z.object({}),
      execute: () => listIntegrations(ctx, bot, viewer),
    });
  }
  return tools;
}

// --- Marketplace: tool servers and installs ----------------------------------

const toolServerInput = z.object({
  name: nameField,
  description: z.string().trim().min(1).max(300).regex(/^[^\r\n]+$/).describe("What the server is for, in one line."),
  url: z.string().trim().url().max(2000).describe("The server's MCP endpoint (Streamable HTTP), with no key, token or query in it."),
  auth: z.object({
    header: z.string().trim().min(1).max(64).optional().describe('Header that carries the key. Default "Authorization".'),
    scheme: z.enum(["bearer", "plain"]).describe('"bearer" sends "Bearer <key>"; "plain" sends the key as it is.'),
    label: z.string().trim().min(1).max(80).regex(/^[^\r\n]+$/).describe('What the key is, for the form the user fills in, e.g. "Ferrofin API key".'),
  }).optional().describe("Only when the server needs a key. Never put the key itself anywhere: the user enters it on the Marketplace page."),
});
type ToolServerRequest = z.infer<typeof toolServerInput>;

/** Tools that always wait for the person's approval, whatever the bot's settings say. */
export const ALWAYS_APPROVED = ["create_skill", "register_mcp_server", "install_marketplace_item"];

const itemPage = (id: string) => `/marketplace/${id}`;
const webhookUrl = (ctx: AppContext, id: string) => `${ctx.config.publicUrl}/hooks/${id}`;

/** Why a tool server cannot be added as asked, judged without network; null when it may be. */
function toolServerRequestProblem(input: ToolServerRequest): string | null {
  const url = URL.parse(input.url);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return "A tool server's address must be an https URL.";
  // The address is shown to everyone in the workspace, so it must not carry a key: keys go in `auth` and are stored encrypted.
  const keyHint = "Its address is shown to everyone in the workspace, so a key must not be part of it: describe the key in auth instead and the user enters it on the item's page.";
  if (url.username || url.password) return `The address contains a user name or password. ${keyHint}`;
  if (url.search || url.hash) return `The address has a query or fragment, which often carries a key. ${keyHint}`;
  // A heuristic: a named key, or a long run mixing letters and digits, the way generated keys look.
  const looksLikeKey = (segment: string) =>
    /(^|[^a-z])(api[-_]?key|key|token|secret|password)([^a-z]|$)/i.test(segment) || (segment.length >= 16 && /[a-z]/i.test(segment) && /\d/.test(segment));
  if (url.pathname.split("/").some(looksLikeKey)) {
    return `Part of the address looks like a key. ${keyHint} If it really is part of the server's fixed address, ask an admin to add it to a registry.`;
  }
  if (input.auth?.header) return authHeaderProblem(input.auth.header);
  return null;
}

/** Refuses a request the server would refuse anyway before the user is asked to approve it, and says where it will connect. */
export async function toolServerApproval(input: unknown, marketplace: WorkspaceMarketplace) {
  const parsed = toolServerInput.safeParse(input);
  if (!parsed.success) return { type: "denied" as const, reason: "The tool server settings are invalid." };
  const problem = toolServerRequestProblem(parsed.data) ?? (await marketplace.toolServerProblem(parsed.data.url));
  if (problem) return { type: "denied" as const, reason: `The tool server cannot be added. ${problem}` };
  const host = new URL(parsed.data.url).host;
  return {
    type: "user-approval" as const,
    // The approval card says where the key goes; the reason only names where requests will go.
    reason: `If approved, this bot sends requests to ${host} whenever it uses the server's tools, including what those tools ask for from this chat.`,
  };
}

/** Why an installed tool server's tools will not reach the bot on this server, or null. Kept in step with `connectMcp`. */
function unusableHere(ctx: AppContext, bot: Bot, item: MarketplaceItem): string | null {
  const spec = item.mcp;
  if (spec?.transport !== "stdio") return null;
  if (spec.runsOn === "computer") {
    if (!ctx.services.coordinator) return "This server has bot computers turned off, so its tools will not appear.";
    if (!bot.computer.enabled) return "The bot's computer is turned off, so its tools will not appear until its computer is enabled.";
    return null;
  }
  if (ctx.config.env.BOTYARD_ALLOW_HOST_MCP !== "1") return "Running MCP servers on the server host is turned off (BOTYARD_ALLOW_HOST_MCP), so its tools will not appear.";
  return null;
}

function outcomeMessage(ctx: AppContext, bot: Bot, name: string, result: InstallOnBotResult): string {
  switch (result.outcome) {
    case "installed": {
      if (result.item.type !== "mcp") return `${name} is installed on ${bot.name}.`;
      const problem = unusableHere(ctx, bot, result.item);
      return problem ? `${name} is installed on ${bot.name}, but ${problem.charAt(0).toLowerCase()}${problem.slice(1)}` : `${name} is installed on ${bot.name}. Its tools are available from the next message.`;
    }
    case "already_installed":
      return `${name} is already installed on ${bot.name}.`;
    case "needs_secrets":
      return `${name} is not installed yet: it needs ${result.missingSecrets.map((secret) => secret.label).join(", ")}. ` +
        "Open its Marketplace page to enter that and install it there. Never paste keys or passwords into the chat.";
  }
}

function outcomeOf(ctx: AppContext, bot: Bot, name: string, result: InstallOnBotResult) {
  return {
    outcome: result.outcome,
    page: itemPage(result.item.id),
    message: outcomeMessage(ctx, bot, name, result),
    ...(result.missingSecrets.length ? { secrets: result.missingSecrets.map(({ name, label }) => ({ name, label })) } : {}),
  };
}

/** An item by id, or by its name when exactly one item has it. */
async function findItem(marketplace: WorkspaceMarketplace, ref: string): Promise<MarketplaceItem> {
  const wanted = ref.trim();
  const byId = /^[a-z0-9][a-z0-9-]{1,62}$/.test(wanted) ? await marketplace.get(wanted) : null;
  if (byId) return byId;
  const named = (await marketplace.search({})).filter((item) => item.name.toLowerCase() === wanted.toLowerCase());
  if (named.length > 1) throw new ToolError(`Several Marketplace items are called "${ref}". Choose one by its ID: ${named.map((item) => item.id).join(", ")}.`);
  if (!named[0]) throw new ToolError(`There is no Marketplace item "${ref}". Use find_marketplace_items to look for it.`);
  return named[0];
}

function integrationTools(ctx: AppContext, bot: Bot, viewer: Viewer, marketplace: WorkspaceMarketplace): ToolSet {
  return {
    find_marketplace_items: tool({
      description: "Search the workspace Marketplace for skills, MCP tool servers and bundles that can be installed on you.",
      inputSchema: z.object({
        query: z.string().trim().max(100).optional().describe("Words in the name, description, publisher or category. Omit to list everything."),
        type: MarketplaceItemType.optional(),
      }),
      execute: async ({ query, type }) => {
        const found = await marketplace.search({ ...(query ? { q: query } : {}), ...(type ? { type } : {}) });
        const shown = found.slice(0, 20);
        const capabilities = await ctx.services.capabilities?.forBot(bot.id);
        const onBot = new Set([...(capabilities?.skills ?? []), ...(capabilities?.mcpServers ?? [])].map((entry) => entry.itemId));
        const items = await Promise.all(shown.map(async (item) => ({
          id: item.id, name: item.name, type: item.type, publisher: item.publisher, description: item.description,
          onThisBot: onBot.has(item.id),
          needsSecrets: item.secrets.length || item.bundle ? (await marketplace.missingSecrets(item.id)).map((secret) => secret.label) : [],
        })));
        return { items, more: found.length > shown.length };
      },
    }),
    install_marketplace_item: tool({
      description: "Install a Marketplace item (skill, MCP tool server or bundle) on yourself when the user asks for it. If it needs a key, it is not installed; tell the user to enter the key on the item's page.",
      inputSchema: z.object({ item: z.string().trim().min(1).max(100).describe("The item's ID, or its exact name.") }),
      execute: async ({ item: ref }) => {
        const item = await findItem(marketplace, ref);
        const result = await marketplace.installOnBot(item.id, bot.id, viewer);
        return { id: item.id, name: item.name, type: item.type, ...outcomeOf(ctx, bot, item.name, result) };
      },
    }),
    register_mcp_server: tool({
      description: "Add an MCP tool server (Streamable HTTP) that is not in the Marketplace when the user asks you to connect one, and install it on yourself. " +
        "Check list_integrations and find_marketplace_items first. If it needs a key, describe it in auth: the user enters the key on the item's Marketplace page afterwards. Never ask for the key in chat.",
      inputSchema: toolServerInput,
      execute: async (input) => {
        const problem = toolServerRequestProblem(input) ?? (await marketplace.toolServerProblem(input.url));
        if (problem) throw new ToolError(`The tool server cannot be added. ${problem}`);
        const created = await createResource<CustomItemRecord>(ctx, bot, viewer, "mcp",
          (id, now) => customToolServer(bot, viewer.userId, now, id, input),
          (record) => {
            const item = readCustom(record, record.item.id);
            return { name: item?.name ?? record.item.id, settings: [item?.description, item?.mcp, item?.secrets] };
          },
          (record) => customPublishOps(ctx.docs, record));
        const result = await marketplace.installOnBot(created.id, bot.id, viewer);
        return { id: created.id, name: created.name, created: created.created, ...outcomeOf(ctx, bot, created.name, result) };
      },
    }),
  };
}

/** What is set up for the bot, as far as this person may see it. */
async function listIntegrations(ctx: AppContext, bot: Bot, viewer: Viewer) {
  const [capabilities, routines, hooks] = await Promise.all([
    ctx.services.capabilities?.forBot(bot.id),
    ctx.modules.includes("routines") ? queryAll<Routine>(ctx.docs, keys.workspace, { prefix: keys.routine("") }) : [],
    ctx.modules.includes("webhooks") ? queryAll<WebhookEndpoint>(ctx.docs, keys.workspace, { prefix: keys.hook("") }) : [],
  ]);
  const mine = routines.map((doc) => doc.data).filter((routine) => routine.botId === bot.id && mayManage(viewer, routine.createdBy));
  const routineBots = new Map(routines.map((doc) => [doc.data.id, doc.data.botId]));
  const now = ctx.now();
  return {
    skills: (capabilities?.skills ?? []).map(({ itemId, name, description }) => ({ itemId, name, description })),
    // The address only: a URL can carry a key in its path or query.
    mcpServers: (capabilities?.mcpServers ?? []).map(({ itemId, name, spec }) => ({
      itemId, name, ...(spec.transport === "http" ? { address: URL.parse(spec.url)?.host ?? "" } : {}),
    })),
    routines: mine.map((routine) => ({
      id: routine.id, name: routine.name, enabled: routine.enabled,
      ...(routine.trigger.type === "schedule" ? { schedule: describeCron(routine.trigger.cron, routine.trigger.timezone, now).description } : {}),
      page: `/routines/${routine.id}`,
    })),
    webhooks: hooks.map((doc) => doc.data)
      .filter((hook) => mayManage(viewer, hook.createdBy))
      .filter((hook) => (hook.target.type === "bot" ? hook.target.botId : routineBots.get(hook.target.routineId)) === bot.id)
      .map((hook) => ({ id: hook.id, name: hook.name, enabled: hook.enabled, url: webhookUrl(ctx, hook.id), page: `/webhooks/${hook.id}` })),
  };
}
