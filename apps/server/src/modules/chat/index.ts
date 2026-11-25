/**
 * The chat runtime: conversations, the streaming chat endpoint, tool approvals,
 * group-chat follow-ups and the BotRunner service. Wire contract: PROTOCOL.md.
 */
import type { Context } from "hono";
import { z } from "zod";
import { createUIMessageStreamResponse } from "ai";
import {
  ApprovalInput,
  ChatRequest,
  ConversationInput,
  ConversationPatch,
  keys,
  newId,
  type Bot,
  type Conversation,
  type Message,
  type Viewer,
} from "@botyard/core";
import { HttpError, notFound, type AppContext, type ServerModule } from "../../context.ts";
import { conversationFor, isParticipant, viewerOf } from "../../lib/auth.ts";
import { readJson } from "../../lib/http.ts";
import { adminRoutes } from "./admin.ts";
import { ChatEngine, EXPIRED_DENIAL, type ChatOptions, type TurnOutcome } from "./engine.ts";
import { chooseResponders, mentionedBots } from "./group.ts";
import { isMemberViewer, memberConversation, memberMessage } from "./member.ts";
import {
  changeConversation,
  createConversation,
  deleteConversation,
  findOrCreateDirect,
  getBot,
  getMessage,
  listConversations,
  messageText,
  pageMessages,
  putMessage,
  recentMessages,
  recordMessage,
  requireConversation,
  TurnInProgressError,
  type TurnLock,
} from "./store.ts";

export type { ChatOptions } from "./engine.ts";

const MAX_USER_MESSAGE_CHARS = 200_000;
const MAX_MEMBERS = 50;

/**
 * Other people in a group chat. Not in `ConversationInput`/`ConversationPatch`
 * yet (contract request), so it is read here as an optional extra field.
 */
const MemberIds = z.object({ memberIds: z.array(z.string().min(1)).max(MAX_MEMBERS).optional() });
const CreateInput = ConversationInput.and(MemberIds);
const PatchInput = ConversationPatch.and(MemberIds);

/** Validates people for a group chat: each must exist; the owner is a participant anyway and is left out. */
async function checkMembers(ctx: AppContext, ids: string[], ownerId: string): Promise<string[]> {
  const unique = [...new Set(ids)].filter((id) => id !== ownerId);
  const found = await Promise.all(unique.map((id) => ctx.docs.get(keys.workspace, keys.user(id))));
  const missing = unique.filter((_, i) => !found[i]);
  if (missing.length) throw new HttpError(400, "invalid_request", `Unknown person: ${missing.join(", ")}`);
  return unique;
}

/** A conversation as this viewer may see it (members get no routing state). */
const shapeConversation = (viewer: Viewer, conversation: Conversation) => (isMemberViewer(viewer) ? memberConversation(conversation) : conversation);
export const WAITING_NOTICE = "The bots are waiting for you before they continue.";

async function membersOf(ctx: AppContext, conversation: Conversation): Promise<Bot[]> {
  const bots = await Promise.all(conversation.botIds.map((id) => getBot(ctx, id)));
  return bots.filter((bot): bot is Bot => Boolean(bot));
}

async function requireBots(ctx: AppContext, ids: string[]): Promise<Bot[]> {
  const bots = await Promise.all(ids.map((id) => getBot(ctx, id)));
  const missing = ids.filter((_, i) => !bots[i]);
  if (missing.length) throw new HttpError(400, "invalid_request", `Unknown bot: ${missing.join(", ")}`);
  return bots as Bot[];
}

/** Pending approvals the user walked past are denied so the history stays consistent. */
async function expirePendingApprovals(ctx: AppContext, conversationId: string, lock: TurnLock): Promise<void> {
  for (const message of await recentMessages(ctx, conversationId, 5)) {
    if (!message.parts.some((part) => part.state === "approval-requested")) continue;
    const parts = message.parts.map((part) =>
      part.state === "approval-requested"
        ? { ...part, state: "output-denied", approval: { ...(part.approval as object), approved: false, reason: EXPIRED_DENIAL } }
        : part,
    );
    await recordMessage(ctx, { ...message, parts }, { touch: false, lock, updated: true });
  }
}

export interface ChatModule extends ServerModule {
  /** The engine of the last `setup` (tests use it to wait for background turns). */
  engine?: ChatEngine;
  /** Resolves when no background turn is running. */
  idle(): Promise<void>;
}

export function createChatModule(options: ChatOptions = {}): ChatModule {
  const chat: ChatModule = {
    name: "chat",
    async idle() {
      await chat.engine?.idle();
    },
    setup(app, ctx) {
      const engine = new ChatEngine(ctx, options);
      chat.engine = engine;
      ctx.services.runner = engine.runner();
      ctx.services.text = engine.text;
      ctx.onShutdown(async () => {
        engine.shutdown.abort(new DOMException("The server is shutting down.", "AbortError"));
        await engine.idle();
      });

      /** Runs bot turns after the streamed one in a group chat, while the caller still holds the lock. */
      async function followUps(conversationId: string, queue: string[], used: number, useComputer: boolean, lock: TurnLock, first: { bot: Bot; outcome: TurnOutcome }, viewer: Viewer | undefined): Promise<void> {
        const enqueueMentions = (author: Bot, outcome: TurnOutcome, members: Bot[]) => {
          for (const bot of mentionedBots(outcome.text, members)) {
            if (bot.id !== author.id && !queue.includes(bot.id)) queue.push(bot.id);
          }
        };
        if (first.outcome.incomplete || first.outcome.pendingApproval) return;
        enqueueMentions(first.bot, first.outcome, await membersOf(ctx, await requireConversation(ctx, conversationId)));
        while (queue.length) {
          const conversation = await requireConversation(ctx, conversationId);
          const id = queue.shift()!;
          const bot = conversation.botIds.includes(id) ? await getBot(ctx, id) : null;
          if (!bot) continue;
          if (used >= conversation.maxBotTurns) {
            await recordMessage(ctx, {
              id: newId("msg", ctx.now()), conversationId, author: { type: "system" }, role: "system",
              parts: [{ type: "text", text: WAITING_NOTICE }], meta: {}, createdAt: ctx.now(),
            }, { lock });
            return;
          }
          used++;
          ctx.events.publish({ type: "bot.working", conversationId, botId: bot.id, active: true });
          let outcome: TurnOutcome;
          try {
            const turn = await engine.startTurn({ conversation, bot, mode: "interactive", attached: false, useComputer, lock, group: { queue, used }, chain: [bot.id], ...(viewer ? { viewer } : {}) });
            outcome = await turn.done;
          } finally {
            ctx.events.publish({ type: "bot.working", conversationId, botId: bot.id, active: false });
          }
          if (outcome.incomplete || outcome.pendingApproval) return;
          enqueueMentions(bot, outcome, await membersOf(ctx, conversation));
        }
      }

      // --- Conversations ------------------------------------------------------------

      // Admin routes first: PUT .../:id/tier must not be taken for a participant route.
      adminRoutes(app, ctx, engine);

      app.get("/api/conversations", async (c) => {
        const viewer = viewerOf(c);
        const kind = c.req.query("kind");
        const items = (await listConversations(ctx))
          .filter((conversation) => isParticipant(conversation, viewer))
          .filter((conversation) => (kind ? conversation.kind === kind : conversation.kind === "direct" || conversation.kind === "group"))
          .sort((a, b) => (b.lastMessageAt ?? b.createdAt) - (a.lastMessageAt ?? a.createdAt) || (b.id < a.id ? -1 : 1))
          .map((conversation) => shapeConversation(viewer, conversation));
        return c.json({ items });
      });

      app.post("/api/conversations", async (c) => {
        const viewer = viewerOf(c);
        const input = await readJson(c, CreateInput);
        const botIds = [...new Set(input.botIds)];
        await requireBots(ctx, botIds);
        if (input.kind === "direct") {
          if (botIds.length !== 1) throw new HttpError(400, "invalid_request", "A direct conversation has exactly one bot.");
          if (input.memberIds?.length) throw new HttpError(400, "invalid_request", "Only a group chat can include other people.");
          const { conversation, created } = await findOrCreateDirect(ctx, viewer, botIds[0]!, input.title);
          if (created) ctx.events.publish({ type: "conversation.changed", conversationId: conversation.id });
          return c.json(shapeConversation(viewer, conversation), created ? 201 : 200);
        }
        if (botIds.length < 2) throw new HttpError(400, "invalid_request", "A group conversation needs at least two different bots.");
        const memberIds = await checkMembers(ctx, input.memberIds ?? [], viewer.userId);
        const conversation = await createConversation(ctx, {
          kind: "group",
          botIds,
          ownerId: viewer.userId,
          memberIds,
          ...(input.title ? { title: input.title } : {}),
          ...(input.maxBotTurns ? { maxBotTurns: input.maxBotTurns } : {}),
        });
        ctx.events.publish({ type: "conversation.changed", conversationId: conversation.id });
        return c.json(shapeConversation(viewer, conversation), 201);
      });

      app.get("/api/conversations/:id", async (c) => c.json(shapeConversation(viewerOf(c), await conversationFor(ctx, c, c.req.param("id")))));

      app.patch("/api/conversations/:id", async (c) => {
        const viewer = viewerOf(c);
        const patch = await readJson(c, PatchInput);
        const id = c.req.param("id");
        const existing = await conversationFor(ctx, c, id);
        let memberIds: string[] | undefined;
        if (patch.memberIds) {
          if (existing.kind !== "group" || !existing.ownerId) throw new HttpError(400, "invalid_request", "Only a group chat someone started can include other people.");
          if (existing.ownerId !== viewer.userId) throw new HttpError(403, "forbidden", "Only the person who started this group chat can change who is in it.");
          memberIds = await checkMembers(ctx, patch.memberIds, existing.ownerId);
        }
        let botIds: string[] | undefined;
        if (patch.botIds) {
          botIds = [...new Set(patch.botIds)];
          if (existing.kind !== "group") throw new HttpError(400, "invalid_request", "Only a group conversation's bots can be changed.");
          if (botIds.length < 2) throw new HttpError(400, "invalid_request", "A group conversation needs at least two different bots.");
          await requireBots(ctx, botIds);
        }
        const conversation = await changeConversation(ctx, id, (current) => ({
          ...current,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(botIds ? { botIds } : {}),
          ...(patch.maxBotTurns !== undefined ? { maxBotTurns: patch.maxBotTurns } : {}),
          ...(memberIds ? { memberIds } : {}),
          updatedAt: ctx.now(),
        }));
        ctx.events.publish({ type: "conversation.changed", conversationId: id });
        return c.json(shapeConversation(viewer, conversation));
      });

      app.delete("/api/conversations/:id", async (c) => {
        const id = c.req.param("id");
        const conversation = await conversationFor(ctx, c, id);
        if (conversation.ownerId && conversation.ownerId !== viewerOf(c).userId) {
          throw new HttpError(403, "forbidden", "Only the person who started this conversation can delete it.");
        }
        const lock = await engine.lock(id, "delete");
        if (!lock) throw new TurnInProgressError();
        try {
          await deleteConversation(ctx, conversation);
        } finally {
          await lock.release();
        }
        ctx.events.publish({ type: "conversation.changed", conversationId: id });
        return c.json({ ok: true });
      });

      app.get("/api/conversations/:id/messages", async (c) => {
        const id = c.req.param("id");
        await conversationFor(ctx, c, id);
        const member = isMemberViewer(viewerOf(c));
        const rawLimit = c.req.query("limit");
        const limit = rawLimit === undefined ? 100 : Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, "invalid_request", "limit must be a whole number from 1 to 200.");
        const cursor = c.req.query("cursor");
        const latest = c.req.query("latest") === "1" || c.req.query("latest") === "true";
        const page = await pageMessages(ctx, id, { limit, latest, ...(cursor ? { cursor } : {}) });
        return c.json(member ? { ...page, items: page.items.map(memberMessage) } : page);
      });

      // --- Chat -----------------------------------------------------------------------

      app.post("/api/chat", async (c) => {
        const viewer = viewerOf(c);
        const body = await readJson(c, ChatRequest);
        const conversation = await conversationFor(ctx, c, body.id);
        if (conversation.kind !== "direct" && conversation.kind !== "group") {
          throw new HttpError(400, "read_only", "This conversation is between bots or from a run; it cannot be replied to.");
        }
        const parts = body.message.parts.filter((part) => part.type === "text" || part.type === "file");
        const text = messageText({ parts });
        if (!text) throw new HttpError(400, "invalid_request", "The message has no text.");
        if (Buffer.byteLength(JSON.stringify(parts)) + Buffer.byteLength(JSON.stringify(body.message.id)) > MAX_USER_MESSAGE_CHARS) throw new HttpError(413, "too_large", "The message is too large. Attachments over about 150 KB are not supported yet.");
        const members = await membersOf(ctx, conversation);
        if (members.length === 0) throw notFound("Bot");

        const lock = await engine.lock(conversation.id, "chat");
        if (!lock) throw new TurnInProgressError();
        let handedOff = false;
        try {
          const responders = conversation.kind === "group" ? await chooseResponders(engine, members, text, body.mentions, { conversationId: conversation.id, userId: viewer.userId }) : [members[0]!];
          const first = responders[0]!;
          await engine.checkBudget(first);
          await expirePendingApprovals(ctx, conversation.id, lock);
          const queue = responders.slice(1).map(bot => bot.id);
          const useComputer = body.useComputer ?? true;
          const userMessage: Message = {
            id: newId("msg", ctx.now()),
            conversationId: conversation.id,
            author: { type: "user" },
            role: "user",
            userId: viewer.userId,
            parts: [...parts, { type: "data-botyard-client-id", data: body.message.id }],
            meta: {},
            createdAt: ctx.now(),
          };
          await recordMessage(ctx, userMessage, { lock });
          const turn = await engine.startTurn({
            conversation,
            bot: first,
            mode: "interactive",
            attached: true,
            useComputer,
            lock,
            ...(conversation.kind === "group" ? { group: { queue, used: 1 } } : {}),
            chain: [first.id],
            signal: c.req.raw.signal,
            viewer,
          });
          handedOff = true;
          engine.track(async () => {
            try {
              const outcome = await turn.done;
              if (conversation.kind === "group" && !outcome.aborted) await followUps(conversation.id, queue, 1, useComputer, lock, { bot: first, outcome }, viewer);
            } finally {
              await lock.release();
            }
            // Titling is a model call and needs no lock; holding it here would refuse the user's next message.
            await engine.titleIfNeeded(conversation.id, first, text, viewer.userId);
          });
          return createUIMessageStreamResponse({ stream: turn.stream });
        } finally {
          if (!handedOff) await lock.release();
        }
      });

      app.post("/api/conversations/:id/approvals", async (c) => {
        const viewer = viewerOf(c);
        const input = await readJson(c, ApprovalInput);
        const conversation = await conversationFor(ctx, c, c.req.param("id"));
        const lock = await engine.lock(conversation.id, "approval");
        if (!lock) throw new TurnInProgressError();
        let handedOff = false;
        try {
          const recent = await recentMessages(ctx, conversation.id, 20);
          const index = recent.findLastIndex((message) => message.parts.some((part) => part.toolCallId === input.toolCallId));
          if (index === -1) throw new HttpError(404, "not_found", "There is no tool call with that id in this conversation.");
          const found = await getMessage(ctx, conversation.id, recent[index]!.id);
          if (!found) throw new HttpError(404, "not_found", "There is no tool call with that id in this conversation.");
          const { message, version } = found;
          const approvalOf = (p: Message["parts"][number]) => (p.approval as { id?: string } | undefined)?.id;
          // With an approval id the decision is bound to that exact request, even if the provider reused the call id.
          const part = input.approvalId !== undefined
            ? message.parts.find((p) => p.toolCallId === input.toolCallId && approvalOf(p) === input.approvalId)
            : message.parts.find((p) => p.toolCallId === input.toolCallId);
          if (!part) throw new HttpError(409, "already_answered", "This approval belongs to a different tool call.");
          if (part.state !== "approval-requested") throw new HttpError(409, "already_answered", "This tool call is not waiting for approval.");
          if (message.author.type !== "bot") throw new HttpError(409, "already_answered", "This tool call is not waiting for approval.");
          if (input.approvalId === undefined) {
            // Older clients send only the provider's call id. Refuse an ambiguous decision.
            let cursor: string | undefined;
            do {
              const page = await pageMessages(ctx, conversation.id, { latest: true, limit: 100, ...(cursor ? { cursor } : {}) });
              if (page.items.some(m => m.id !== message.id && m.author.type === "bot" && m.parts.some(p => p.toolCallId === input.toolCallId))) {
                throw new HttpError(409, "ambiguous_approval", "The provider reused this tool call id. Reload with an updated client to answer.");
              }
              cursor = page.cursor;
            } while (cursor);
          }
          const candidates = message.parts.filter(p => p.toolCallId === input.toolCallId && (input.approvalId === undefined || approvalOf(p) === input.approvalId));
          if (candidates.length !== 1 || index !== recent.length - 1) {
            throw new HttpError(409, "ambiguous_approval", "This decision cannot be matched to a unique current tool call.");
          }
          const answered = {
            ...part,
            state: "approval-responded",
            approval: { ...(part.approval as object), approved: input.approved, ...(input.reason ? { reason: input.reason } : {}) },
          };
          const updated: Message = { ...message, parts: message.parts.map((p) => (p === part ? answered : p)) };
          await putMessage(ctx, updated, { lock, version });
          ctx.events.publish({ type: "message.updated", conversationId: conversation.id, messageId: message.id });
          if (updated.parts.some((p) => p.state === "approval-requested")) return c.json({ ok: true });

          const bot = await getBot(ctx, message.author.botId);
          if (!bot) throw notFound("Bot");
          const continuation = message.parts.find(p => p.type === "data-botyard-continuation")?.data as
            { useComputer: boolean; group?: { queue: string[]; used: number } | null } | undefined;
          const useComputer = continuation?.useComputer ?? message.parts.some(p => typeof p.type === "string" && p.type.startsWith("tool-computer_"));
          let group = continuation?.group;
          if (!group && conversation.kind === "group") {
            // Older messages lack the explicit responder queue. New mentions can
            // still be followed within the budget of the original user message.
            const lastUser = recent.findLastIndex(m => m.author.type === "user");
            const used = lastUser < 0 ? conversation.maxBotTurns : recent.slice(lastUser + 1).filter(m => m.role === "assistant").length;
            group = { queue: [], used };
          }
          handedOff = true;
          engine.track(async () => {
            ctx.events.publish({ type: "bot.working", conversationId: conversation.id, botId: bot.id, active: true });
            let continued = false;
            try {
              const turn = await engine.startTurn({
                conversation,
                bot,
                mode: "interactive",
                attached: false,
                useComputer,
                lock,
                ...(group ? { group } : {}),
                chain: [bot.id],
                continueMessageId: message.id,
                viewer,
              });
              const outcome = await turn.done;
              continued = true;
              if (group) await followUps(conversation.id, group.queue, group.used, useComputer, lock, { bot, outcome }, viewer);
            } catch (error) {
              if (continued) throw error;
              // Leave the decision recorded but say the continuation failed, so the user is not left waiting.
              const status = { type: "data-botyard-status", data: { incomplete: true, reason: "error", error: error instanceof Error ? error.message : String(error), category: "error" } };
              await putMessage(ctx, { ...updated, parts: [...updated.parts, status], meta: { ...updated.meta, incomplete: true } }, { lock });
              ctx.events.publish({ type: "message.updated", conversationId: conversation.id, messageId: message.id });
              throw error;
            } finally {
              ctx.events.publish({ type: "bot.working", conversationId: conversation.id, botId: bot.id, active: false });
              await lock.release();
            }
          });
          return c.json({ ok: true });
        } finally {
          if (!handedOff) await lock.release();
        }
      });
    },
  };
  return chat;
}

export default createChatModule();
