/**
 * The cheaper hot path: a message save reads its conversation once, an inbox delivery ends without an
 * empty read, the budget is checked once per turn where the message would be taken, the complexity
 * state is stored beside the turn without overwriting a newer one, model profiles are read through a
 * short cache, and each screen frame is encoded once for all its viewers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConditionFailedError,
  keys,
  MemoryDocumentStore,
  MemoryObjectStore,
  ModelPolicy,
  ModelProfile,
  newId,
  type Conversation,
  type DocumentStore,
  type Message,
  type ModelRef,
  type ScreenFrame,
} from "@botyard/core";
import { encodeScreenFrame } from "../coordinator/screen-hub.ts";
import { catalog } from "../models/catalog.ts";
import { directory } from "../models/directory.ts";
import { routingLog } from "../models/routing-log.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { encodedFrame } from "./index.ts";
import { flushInbox, inboxIdle, workPrefix } from "./inbox.ts";
import { resolveModel, type LanguageModelV4 } from "./router.ts";
import { addSpend, changeConversation, createConversation, getConversation, recordMessage } from "./store.ts";
import { readChunks, scripted, startHarness, T0, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

const message = (conversationId: string, text: string, over: Partial<Message> = {}): Message => ({
  id: newId("msg", T0), conversationId, author: { type: "bot", botId: "b" }, role: "assistant", parts: [{ type: "text", text }], meta: {}, createdAt: T0, ...over,
});

describe("saving a message", () => {
  it("reads the conversation once", async () => {
    h = await startHarness();
    const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
    await h.idle();
    const get = vi.spyOn(h.ctx.docs, "get");
    await recordMessage(h.ctx, message(id, "hello"));
    expect(get.mock.calls.filter(([pk, sk]) => pk === keys.workspace && sk === keys.conversation(id))).toHaveLength(1);
  });

  it("applies a change on the stored conversation when the one the caller read is out of date", async () => {
    h = await startHarness();
    const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
    const stale = (await h.ctx.docs.get<Conversation>(keys.workspace, keys.conversation(id)))!;
    await changeConversation(h.ctx, id, (c) => ({ ...c, maxBotTurns: c.maxBotTurns + 1 }));
    const result = await changeConversation(h.ctx, id, (c) => ({ ...c, maxBotTurns: c.maxBotTurns + 1 }), undefined, stale);
    expect(result.maxBotTurns).toBe(stale.data.maxBotTurns + 2);
    expect((await getConversation(h.ctx, id))!.maxBotTurns).toBe(stale.data.maxBotTurns + 2);
  });

  it("delivers to the inbox without ending on an empty read", async () => {
    h = await startHarness();
    const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
    await h.idle();
    const query = vi.spyOn(h.ctx.docs, "query");
    await recordMessage(h.ctx, message(id, "hello"));
    await inboxIdle(h.ctx);
    const reads = query.mock.calls.filter(([, options]) => options?.prefix?.startsWith(workPrefix));
    expect(reads.map(([, options]) => options?.limit)).toEqual([2]);
    expect((await h.ctx.docs.get<{ unread: number }>(keys.inbox("service"), keys.inboxEntry(id)))?.data.unread).toBe(1);
  });
});

const STORE = "BOTYARD_CHAT_STORE";
const storeParams = simulationParams(STORE, { runs: 10, steps: 24 });

it("inbox counts stay exact when two processes save messages at once and writes fail", async () => {
  await forEachSeed(STORE, storeParams, async (_seed, random) => {
    const inner = new MemoryDocumentStore({ now: () => T0 });
    const fault = { next: undefined as string | undefined, armed: false };
    const docs = {
      get: inner.get.bind(inner), put: inner.put.bind(inner), delete: inner.delete.bind(inner), query: inner.query.bind(inner), ping: inner.ping.bind(inner), close: async () => undefined,
      transact: async (pk: string, ops: Parameters<DocumentStore["transact"]>[1]) => {
        if (fault.next && pk.startsWith(fault.next)) {
          fault.next = undefined;
          throw new Error("Injected write failure.");
        }
        // A writer that loses a race sees the conflict, as on a shared database.
        if (fault.armed && random() < 0.05) throw new ConditionFailedError("Injected conflict.");
        return inner.transact(pk, ops);
      },
    } as DocumentStore;
    const objects = new MemoryObjectStore({ now: () => T0 });
    const a = await startHarness({}, {}, { ctx: { docs, objects }, clock: { time: T0 } } as unknown as Harness);
    const b = await startHarness({}, {}, { ctx: { docs, objects }, clock: { time: T0 + pickInt(random, 50) } } as unknown as Harness);
    try {
      const { id } = await createConversation(a.ctx, { kind: "group", ownerId: "ana", memberIds: ["bo", "cy"], botIds: [] });
      await Promise.all([a.idle(), b.idle()]);
      fault.armed = true;
      const writes: Promise<unknown>[] = [];
      for (let step = 0; step < storeParams.steps; step++) {
        const p = pickOne(random, [a, b]);
        const roll = pickInt(random, 10);
        if (roll < 6) {
          const author = pickOne(random, ["ana", "bo", "cy", "bot"]);
          const msg = author === "bot" ? message(id, `m${step}`, { id: newId("msg", p.clock.time) })
            : message(id, `m${step}`, { id: newId("msg", p.clock.time), role: "user", author: { type: "user" }, userId: author });
          writes.push(recordMessage(p.ctx, msg).catch(() => undefined));
        } else if (roll < 8) {
          writes.push(changeConversation(p.ctx, id, (c) => ({ ...c, title: `t${step}` })).catch(() => undefined));
        } else {
          fault.next = pickOne(random, ["conv#", "inbox#"]);
        }
        if (random() < 0.4) await Promise.allSettled(writes.splice(0));
        p.clock.time++;
      }
      await Promise.allSettled(writes);
      fault.next = undefined;
      fault.armed = false;
      await Promise.all([a.idle(), b.idle()]);
      // What a later change and the retry sweep do: claim what is pending, then deliver.
      // (A marker whose delivery is already under way is left to that delivery, hence the flush in each pass.)
      while ((await inner.query(keys.messages(id), { prefix: keys.inboxPendingPrefix, limit: 1 })).items.length) {
        await changeConversation(a.ctx, id, () => null);
        await flushInbox(a.ctx, id);
      }
      await flushInbox(a.ctx, id);
      const messages = (await inner.query<Message>(keys.messages(id), { prefix: "msg#", limit: 1000 })).items.map((d) => d.data);
      for (const person of ["ana", "bo", "cy"]) {
        const counted = messages.filter((m) => !(m.role === "user" && m.userId === person)).length;
        const entry = await inner.get<{ unread: number }>(keys.inbox(person), keys.inboxEntry(id));
        expect(entry?.data.unread ?? 0, person).toBe(Math.min(99, counted));
      }
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe("the daily budget", () => {
  it("is checked once for a message, before the message is stored", async () => {
    h = await startHarness();
    const bot = await h.addBot("Atlas", { routing: { primary: { provider: "prv_demo", model: "demo" }, fallbacks: [], maxDailyUsd: 1 } });
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id], title: "Chat" }, 201);
    const check = vi.spyOn(h.chat.engine!, "checkBudget");
    await readChunks(await h.send(id, "hello"));
    await h.idle();
    expect(check).toHaveBeenCalledTimes(1);

    await addSpend(h.ctx, bot.id, 2);
    const refused = await h.send(id, "again");
    expect(refused.status).toBe(429);
    await h.idle();
    expect((await h.messages(id)).map((m) => m.parts.find((p) => p.type === "text")?.text)).not.toContain("again");
  });

  it("refuses a bot a group follow-up once it has spent its budget", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const juno = await h.addBot("Juno", { routing: { primary: { provider: "prv_demo", model: "demo" }, fallbacks: [], maxDailyUsd: 1 } });
    await addSpend(h.ctx, juno.id, 2);
    const { id } = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, juno.id], title: "Group" }, 201);
    await readChunks(await h.send(id, "@Atlas and @Juno, hello"));
    await h.idle();
    const authors = (await h.messages(id)).map((m) => (m.author.type === "bot" ? m.author.botId : m.role));
    expect(authors).toContain(atlas.id);
    expect(authors).not.toContain(juno.id);
  });
});

describe("the complexity state", () => {
  it("is stored beside the turn and never replaces a state stored after it was worked out", async () => {
    const clock = { time: T0 };
    const inner = new MemoryDocumentStore({ now: () => clock.time });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const docs = {
      get: inner.get.bind(inner), put: inner.put.bind(inner), delete: inner.delete.bind(inner), query: inner.query.bind(inner), ping: inner.ping.bind(inner), close: async () => undefined,
      transact: async (pk: string, ops: Parameters<DocumentStore["transact"]>[1]) => {
        const writesState = ops.some((op) => op.type === "put" && op.sk.startsWith("conv#") && (op.data as Conversation).complexity);
        if (pk === keys.workspace && writesState && !held) {
          held = true;
          reached();
          await gate;
        }
        return inner.transact(pk, ops);
      },
    } as DocumentStore;
    const model = scripted([{ text: "done" }]);
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "m" ? model : undefined) as LanguageModelV4 | undefined }, {}, {
      ctx: { docs, objects: new MemoryObjectStore({ now: () => clock.time }) }, clock,
    } as unknown as Harness);
    await h.addProvider({ id: "prv_demo", kind: "mock", name: "Demo" });
    await h.addProvider({ id: "self", kind: "openai-compatible" });
    const profile = ModelProfile.parse({ id: "p", label: "Local", provider: "self", model: "m", tier: "medium", createdAt: 1, updatedAt: 1 });
    await h.ctx.docs.put(keys.workspace, keys.modelProfile("p"), profile);
    await h.ctx.docs.put(keys.workspace, keys.modelPolicy("pol"), ModelPolicy.parse({
      id: "pol", name: "P", complexity: { judge: "off" }, compaction: { enabled: false }, tasks: { chat: { standard: ["p"] } }, createdAt: 1, updatedAt: 1,
    }));
    h.ctx.services.models = directory(h.ctx, catalog(h.ctx), routingLog(h.ctx).record);
    const bot = await h.addBot("Echo", { routing: { primary: profile, fallbacks: [] }, modelPolicyId: "pol" });
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id], title: "Chat" }, 201);
    // The answer arrives while the state write waits.
    const answered = readChunks(await h.send(id, "hi"));
    await arrived;
    await answered;
    // Meanwhile someone else stored a state (an admin's pin, a later turn on another process).
    const newer = { tier: "complex" as const, lowerStreak: 2 };
    await changeConversation(h.ctx, id, (c) => ({ ...c, complexity: newer }));
    release();
    await h.idle();
    expect((await getConversation(h.ctx, id))!.complexity).toEqual(newer);
  });
});

describe("model profiles", () => {
  it("are read once for a burst of calls and again after the catalog changes", async () => {
    h = await startHarness();
    await h.addProvider({ id: "self", kind: "openai-compatible" });
    const profile = ModelProfile.parse({ id: "p", label: "Local", provider: "self", model: "m", tier: "medium", maxOutputTokens: 77, createdAt: 1, updatedAt: 1 });
    await h.ctx.docs.put(keys.workspace, keys.modelProfile("p"), profile);
    const get = vi.spyOn(h.ctx.docs, "get");
    const fake = scripted([{ text: "x" }]) as unknown as LanguageModelV4;
    const options = { demoDelayMs: 0, firstChunkTimeoutMs: 1_000, resolveModel: () => fake };
    const extra = { bot: await h.addBot("Atlas"), demo: { botName: "Atlas", role: "", bots: [], skills: [] } };
    const candidate = { profileId: "p", provider: "self", model: "m" };
    const [first] = await Promise.all([resolveModel(h.ctx, candidate, options, extra), resolveModel(h.ctx, candidate, options, extra)]);
    await resolveModel(h.ctx, candidate, options, extra);
    expect(first.ref.maxOutputTokens).toBe(77);
    const reads = () => get.mock.calls.filter(([, sk]) => sk === keys.modelProfile("p")).length;
    expect(reads()).toBe(1);
    // Disabled: the change is announced, and the next call sees it.
    await h.ctx.docs.put(keys.workspace, keys.modelProfile("p"), { ...profile, enabled: false });
    h.ctx.events.publish({ type: "models.changed" });
    await expect(resolveModel(h.ctx, candidate, options, extra)).rejects.toThrow("no longer available");
    expect(reads()).toBe(2);
    // And after its time is up even without an event.
    await h.ctx.docs.put(keys.workspace, keys.modelProfile("p"), profile);
    h.clock.time += 2_001;
    await resolveModel(h.ctx, candidate, options, extra);
    expect(reads()).toBe(3);
  });
});

describe("screen frames", () => {
  it("are encoded once and the same bytes go to every viewer", () => {
    const frame: ScreenFrame = { seq: 1, w: 2, h: 2, ts: T0, mode: "bot-active", jpeg: new Uint8Array([1, 2, 3]) } as ScreenFrame;
    const one = encodedFrame(frame);
    expect(encodedFrame(frame)).toBe(one);
    expect(one).toEqual(encodeScreenFrame(frame));
    expect(encodedFrame({ ...frame, seq: 2 })).not.toBe(one);
  });
});
