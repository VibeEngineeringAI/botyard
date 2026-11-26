import { createHash, randomBytes } from "node:crypto";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { ConditionFailedError, keys, mayManage, newId, Routine, WebhookEndpoint, type Bot, type Viewer } from "@botyard/core";
import type { AppContext } from "../../context.ts";
import { authoredInstall } from "../marketplace/authored.ts";
import { nextTime, schedule } from "../routines/cron.ts";

const nameField = z.string().trim().min(1).max(80).regex(/^[^\r\n]+$/);
const promptField = z.string().trim().min(1).max(8000);
const MAX_PER_KIND = 3;
type Kind = "skill" | "routine" | "webhook";
interface CreationEntry {
  id: string;
  sk: string;
  ownerId: string;
  name: string;
  fingerprint: string;
}

const resourceKeys = { skill: keys.install, routine: keys.routine, webhook: keys.hook };

/** The bounded list and the resource commit together. Deletions through the ordinary UI free a slot. */
async function createResource(
  ctx: AppContext, bot: Bot, viewer: Viewer, kind: Kind,
  input: { name: string }, build: (id: string, now: number) => object,
) {
  const quotaKey = `bot-creations#${bot.id}#${kind}`;
  const name = input.name.toLowerCase();
  const normalized = JSON.stringify({ ...input, name }, Object.keys(input).sort());
  const fingerprint = createHash("sha256").update(normalized).digest("hex");
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await ctx.docs.get<Bot>(keys.workspace, keys.bot(bot.id));
    if (!current || !mayManage(viewer, current.data.createdBy)) throw new Error("Only a bot manager can create items for this bot.");
    const quota = await ctx.docs.get<{ entries: CreationEntry[] }>(keys.workspace, quotaKey);
    const entries = quota?.data.entries ?? [];
    const documents = await Promise.all(entries.map(entry => ctx.docs.get(keys.workspace, entry.sk)));
    const live = entries.filter((_, index) => documents[index] !== null);
    const same = live.find(entry => entry.name === name && entry.ownerId === viewer.userId);
    if (same) {
      if (same.fingerprint !== fingerprint) throw new Error(`You already have a bot-created ${kind} with that name. Review it before creating another.`);
      return { id: same.id, created: false, name: input.name };
    }
    if (live.length >= MAX_PER_KIND) throw new Error(`This bot already has ${MAX_PER_KIND} bot-created ${kind}s. Remove one before creating another.`);
    const now = ctx.now();
    const prefix = { skill: "bot-skill", routine: "rtn_bot", webhook: "hook_bot" }[kind];
    const rawId = newId(prefix, now);
    const id = kind === "skill" ? rawId.replace("_", "-") : rawId;
    const sk = resourceKeys[kind](id);
    const data = build(id, now);
    const entry = { id, sk, ownerId: viewer.userId, name, fingerprint };
    try {
      await ctx.docs.transact(keys.workspace, [
        { type: "check", sk: current.sk, condition: { version: current.version } },
        { type: "put", sk: quotaKey, data: { entries: [...live, entry] }, condition: quota ? { version: quota.version } : "absent" },
        { type: "put", sk, data, condition: "absent" },
      ]);
    } catch (error) {
      if (error instanceof ConditionFailedError) continue;
      throw error;
    }
    if (kind === "routine") ctx.events.publish({ type: "routine.changed", routineId: id });
    if (kind === "skill") ctx.events.publish({ type: "install.changed", itemId: id });
    return { id, name: input.name, created: true };
  }
  throw new Error("Another creation is in progress. Try again.");
}

export function creationTools(ctx: AppContext, bot: Bot, viewer: Viewer): ToolSet {
  const tools: ToolSet = {};
  if (ctx.modules.includes("marketplace")) {
    tools.create_skill = tool({
      description: "Publish reusable instructions in the workspace Marketplace and install them on yourself. Everyone in the workspace can read them. Exclude private chat details and secrets.",
      inputSchema: z.object({ name: nameField, description: z.string().trim().min(1).max(300).regex(/^[^\r\n]+$/), instructions: promptField }),
      execute: input => createResource(ctx, bot, viewer, "skill", input, (id, now) =>
        authoredInstall(bot, viewer.userId, now, id, input.name, input.description, input.instructions)),
    });
  }
  if (ctx.modules.includes("routines")) {
    tools.create_routine = tool({
      description: "Create a routine for yourself when the user wants a repeatable task. Omit cron for manual runs. Scheduled routines start enabled. Use five cron fields with a single numeric minute (at most hourly).",
      inputSchema: z.object({ name: nameField, prompt: promptField, cron: z.string().trim().max(100).optional(), timezone: z.string().max(80).default("UTC") }),
      execute: input => createResource(ctx, bot, viewer, "routine", input, (id, now) => {
        let trigger: Routine["trigger"] = { type: "manual" };
        let nextRunAt: number | undefined;
        if (input.cron !== undefined) {
          if (!/^\d{1,2}(?:\s+\S+){4}$/.test(input.cron)) throw new Error("Choose a five-field schedule with one numeric minute so the routine runs at most hourly.");
          nextRunAt = nextTime(schedule(input.cron, input.timezone), now);
          trigger = { type: "schedule", cron: input.cron, timezone: input.timezone };
        }
        return Routine.parse({
          id, name: input.name, botId: bot.id, prompt: input.prompt, trigger,
          ...(nextRunAt !== undefined ? { nextRunAt } : {}),
          createdBy: viewer.userId, createdAt: now, updatedAt: now,
        });
      }),
    });
  }
  if (ctx.modules.includes("webhooks")) {
    tools.create_webhook = tool({
      description: "Create an HMAC-SHA256 signed webhook that sends a prompt to you. The user can obtain a signing secret with Rotate secret on the endpoint page. Use {{payload}} for the incoming body.",
      inputSchema: z.object({ name: nameField, prompt: promptField }),
      execute: input => createResource(ctx, bot, viewer, "webhook", input, (id, now) => {
        const endpoint = WebhookEndpoint.parse({
          id, name: input.name, createdBy: viewer.userId, createdAt: now, updatedAt: now,
          signature: { scheme: "hmac-sha256" }, secretEnc: ctx.secrets.encrypt(randomBytes(32).toString("hex")),
          idempotency: {}, target: { type: "bot", botId: bot.id, promptTemplate: input.prompt },
        });
        return { ...endpoint, defaultKeySource: true };
      }),
    });
  }
  return tools;
}
