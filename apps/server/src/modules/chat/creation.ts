import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { tool, type ToolApprovalStatus, type ToolSet } from "ai";
import { z } from "zod";
import { ConditionFailedError, keys, mayManage, newId, Routine, WebhookEndpoint, type Bot, type TransactOp, type Viewer } from "@botyard/core";
import { HttpError, type AppContext } from "../../context.ts";
import { authoredInstall, authoredPublishOps, readAuthored, type AuthoredInstall } from "../marketplace/authored.ts";
import { parseSkillMarkdown } from "../marketplace/validate.ts";
import { nextTime, schedule } from "../routines/cron.ts";

const nameField = z.string().trim().min(1).max(80).regex(/^[^\r\n]+$/);
const promptField = z.string().trim().min(1).max(8000);
const MAX_PER_KIND = 3;
type Kind = "skill" | "routine" | "webhook";
interface CreationEntry {
  id: string;
  sk: string;
  ownerId: string;
}

const resourceKeys = { skill: keys.install, routine: keys.routine, webhook: keys.hook };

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
  const prefix = { skill: "bot-skill", routine: "rtn_bot", webhook: "hook_bot" }[kind];
  const rawId = newId(prefix, ctx.now());
  const id = kind === "skill" ? rawId.replace("_", "-") : rawId;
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
    if (nameTaken) throw new Error(`A bot-created ${kind} already uses that name with different settings. Review it or choose another name.`);
    if (live.length >= MAX_PER_KIND) throw new Error(`This bot already has ${MAX_PER_KIND} bot-created ${kind}s. Remove one before creating another.`);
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
    if (kind === "routine") ctx.events.publish({ type: "routine.changed", routineId: id });
    if (kind === "skill") ctx.events.publish({ type: "install.changed", itemId: id });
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
      description: "Create an HMAC-SHA256 signed webhook that sends a prompt to you. The user can obtain a signing secret with Rotate secret on the endpoint page. Use {{payload}} for the incoming body.",
      inputSchema: z.object({ name: nameField, prompt: promptField }),
      execute: input => createResource<WebhookEndpoint>(ctx, bot, viewer, "webhook", (id, now) => {
        const endpoint = WebhookEndpoint.parse({
          id, name: input.name, createdBy: viewer.userId, createdAt: now, updatedAt: now,
          signature: { scheme: "hmac-sha256" }, secretEnc: ctx.secrets.encrypt(randomBytes(32).toString("hex")),
          idempotency: {}, target: { type: "bot", botId: bot.id, promptTemplate: input.prompt },
        });
        return { ...endpoint, defaultKeySource: true };
      }, e => ({
        name: e.name, settings: [e.target, e.enabled, e.signature, e.idempotency, e.maxAttempts, Boolean(e.secretEnc)],
      })),
    });
  }
  return tools;
}
