/**
 * Who sees a conversation's live events, checked for many viewers at once: the conversation is read
 * once per process and cache period, not once per viewer, and the answer stays the chat module's.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Conversation, keys, type DocumentStore, type Viewer, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import type { AppContext } from "../../context.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { conversationReader } from "../chat/access.ts";
import { GONE_SK, conversationVisibleTo, type Participants } from "../chat/store.ts";
import settings, { eventFilter } from "./index.ts";

const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
});

const viewer = (userId: string, role: Viewer["role"] = "member"): Viewer => ({ userId, role, name: userId, email: `${userId}@example.test`, via: "session" });

/** A test app whose conversation access is wired as the chat module wires it. */
async function fixture(now?: () => number) {
  const app = await createTestApp({ modules: [settings], ...(now ? { now } : {}) });
  apps.push(app);
  const { ctx } = app;
  ctx.services.conversationAccess = {
    visibleTo: (who, id) => conversationVisibleTo(ctx, who, id),
    readerFor: (id) => conversationReader(ctx, id),
  };
  const put = (id: string, extra: Partial<Conversation>) =>
    ctx.docs.put(keys.workspace, keys.conversation(id), Conversation.parse({ id, kind: "direct", title: id, botIds: ["bot_x"], createdAt: 1, updatedAt: 1, ...extra }));
  return { ctx, put };
}

/** Counts reads of conversation records. */
function countReads(docs: DocumentStore) {
  const get = docs.get.bind(docs);
  const counter = { reads: 0 };
  vi.spyOn(docs, "get").mockImplementation((pk, sk) => {
    if (pk === keys.workspace && sk.startsWith("conv#")) counter.reads++;
    return get(pk, sk);
  });
  return counter;
}

describe("conversation event visibility", () => {
  it("reads a private conversation once for fifty viewers, and again after a change of members or the cache period", async () => {
    let now = 1_000_000;
    const { ctx, put } = await fixture(() => now);
    await put("conv_1", { kind: "group", ownerId: "u0", memberIds: ["u1", "u2"] });
    const counter = countReads(ctx.docs);
    const filters = Array.from({ length: 50 }, (_, i) => eventFilter(ctx, viewer(`u${i}`, i === 49 ? "admin" : "member")));
    const message: WorkspaceEvent = { type: "message.created", conversationId: "conv_1", messageId: "m1" };
    const all = () => Promise.all(filters.map((allowed) => allowed(message)));
    expect(await all()).toEqual(Array.from({ length: 50 }, (_, i) => i < 3));
    expect(counter.reads).toBe(1);

    // A stored message announces itself without forgetting who may read.
    ctx.events.publish({ type: "conversation.changed", conversationId: "conv_1", messageOnly: true });
    await all();
    expect(counter.reads).toBe(1);

    await put("conv_1", { kind: "group", ownerId: "u0", memberIds: ["u1", "u2", "u3"] });
    ctx.events.publish({ type: "conversation.changed", conversationId: "conv_1" });
    expect((await all()).filter(Boolean)).toHaveLength(4);
    expect(counter.reads).toBe(2);

    now += 4_999;
    await all();
    expect(counter.reads).toBe(2);
    now += 1;
    await all();
    expect(counter.reads).toBe(3);
  });

  it("shares one read between approval updates and other events about the same conversation", async () => {
    const { ctx, put } = await fixture();
    await put("conv_1", { kind: "group", ownerId: "alice", memberIds: ["bob"] });
    const counter = countReads(ctx.docs);
    const approval: WorkspaceEvent = { type: "approval.changed", conversationId: "conv_1", userIds: ["alice", "bob", "carol"], pending: true };
    expect(await Promise.all(["alice", "bob", "carol"].map((id) => eventFilter(ctx, viewer(id))(approval)))).toEqual([true, true, false]);
    // Not named on the approval: no answer needed, and none read.
    expect(await eventFilter(ctx, viewer("dave"))(approval)).toBe(false);
    expect(await eventFilter(ctx, viewer("bob"))({ type: "bot.working", conversationId: "conv_1", botId: "bot_x", active: true })).toBe(true);
    expect(counter.reads).toBe(1);
  });

  it("without the chat module, reads the record once for every viewer and checks participation", async () => {
    const { ctx, put } = await fixture();
    delete ctx.services.conversationAccess;
    await put("conv_1", { kind: "group", ownerId: "alice", memberIds: ["bob"] });
    const counter = countReads(ctx.docs);
    const event: WorkspaceEvent = { type: "message.updated", conversationId: "conv_1", messageId: "m1" };
    expect(await Promise.all(["alice", "bob", "carol", "dave"].map((id) => eventFilter(ctx, viewer(id))(event)))).toEqual([true, true, false, false]);
    expect(await eventFilter(ctx, viewer("gone"))({ type: "message.updated", conversationId: "conv_missing", messageId: "m1" })).toBe(false);
    expect(counter.reads).toBe(2);
  });

  it("drops the event and reads again next time when a read fails", async () => {
    const { ctx, put } = await fixture();
    await put("conv_1", { ownerId: "alice" });
    vi.spyOn(ctx.docs, "get").mockRejectedValueOnce(new Error("throttled"));
    const allowed = eventFilter(ctx, viewer("alice"));
    const event: WorkspaceEvent = { type: "message.created", conversationId: "conv_1", messageId: "m1" };
    expect(await allowed(event)).toBe(false);
    expect(await allowed(event)).toBe(true);
  });
});

// Random conversations of every kind (direct, group, run, bot-to-bot chains, deleted ones) whose
// owners and members change, announced or not, checked for random viewers while the clock moves.
// Every answer must be what conversationVisibleTo gives on the stored records as they were at some
// moment the cache may still reflect: since the conversation's last announced change, and less than
// the cache period ago. Sources of a bot-to-bot chat are not announced through the chat itself, so
// each may be as of any such moment. BOTYARD_EVENTS_VISIBILITY_SEED / _RUNS / _STEPS replay or widen it.
const VISIBILITY = "BOTYARD_EVENTS_VISIBILITY";
const visibility = simulationParams(VISIBILITY, { runs: 10, steps: 80 });
const CACHE_MS = 5_000;

type Snapshot = { at: number; conversations: Map<string, Conversation>; gone: Map<string, Participants> };

it("answers as conversationVisibleTo does, within the cache's rules, under random changes", async () => {
  await forEachSeed(VISIBILITY, visibility, async (seed, random) => {
    let clock = 1_800_000_000_000;
    const { ctx } = await fixture(() => clock);
    const ids = ["conv_0", "conv_1", "conv_2", "conv_3", "conv_4"];
    const users = ["alice", "bob", "carol", "dave"];
    const viewers = [viewer("alice"), viewer("bob"), viewer("carol"), viewer("dave", "admin"), viewer("root", "admin")];
    const filters = new Map(viewers.map((who) => [who, eventFilter(ctx, who)]));
    const snapshots: Snapshot[] = [{ at: clock, conversations: new Map(), gone: new Map() }];
    const announced = new Map<string, number>();
    const log: string[] = [];
    const record = (change: (snapshot: Snapshot) => void) => {
      const last = snapshots.at(-1)!;
      const next: Snapshot = { at: clock, conversations: new Map(last.conversations), gone: new Map(last.gone) };
      change(next);
      snapshots.push(next);
    };
    const announce = (id: string) => {
      const pick = random();
      if (pick < 0.7) {
        ctx.events.publish({ type: "conversation.changed", conversationId: id });
        announced.set(id, snapshots.length - 1);
        log.push("announced");
      } else if (pick < 0.85) {
        ctx.events.publish({ type: "conversation.changed", conversationId: id, messageOnly: true });
        log.push("message-only");
      } else log.push("silent");
    };

    /** Whether `actual` is what conversationVisibleTo answers for some mix of snapshots the cache may reflect. */
    const acceptable = async (who: Viewer, id: string, actual: boolean): Promise<boolean> => {
      const window: number[] = [];
      for (let k = announced.get(id) ?? 0; k < snapshots.length; k++) {
        if (k === snapshots.length - 1 || snapshots[k + 1]!.at > clock - CACHE_MS) window.push(k);
      }
      for (const root of window) {
        const later = window.filter((k) => k >= root);
        const pending: number[][] = [[]];
        while (pending.length) {
          const choices = pending.pop()!;
          const used: number[] = [];
          let rootRead = false;
          const docs = {
            get: async (pk: string, sk: string) => {
              if (pk === keys.messages(id) && sk === GONE_SK) {
                const data = snapshots[root]!.gone.get(id);
                return data ? { pk, sk, data, version: 1 } : null;
              }
              let snapshot: Snapshot;
              if (!rootRead && sk === keys.conversation(id)) {
                rootRead = true;
                snapshot = snapshots[root]!;
              } else {
                const position = used.length;
                const choice = position < choices.length ? choices[position]! : 0;
                if (position >= choices.length) for (let c = 1; c < later.length; c++) pending.push([...used, c]);
                used.push(choice);
                snapshot = snapshots[later[choice]!]!;
              }
              const data = snapshot.conversations.get(sk.slice("conv#".length));
              return data ? { pk, sk, data, version: 1 } : null;
            },
          };
          if ((await conversationVisibleTo({ docs } as unknown as AppContext, who, id)) === actual) return true;
        }
      }
      return false;
    };

    for (let step = 0; step < visibility.steps; step++) {
      const pick = random();
      if (pick < 0.3) {
        const index = pickInt(random, ids.length);
        const id = ids[index]!;
        const kind = pickOne(random, ["direct", "group", "run", "bot-dm", "bot-dm"] as const);
        const ownerId = random() < 0.2 ? undefined : pickOne(random, users);
        const memberIds = users.filter(() => random() < 0.3);
        // Sources point only at earlier ids, so chains end; sometimes at one that never existed.
        const source = kind === "bot-dm" && random() < 0.85 ? (index && random() < 0.85 ? ids[pickInt(random, index)] : "conv_never") : undefined;
        const conversation = Conversation.parse({
          id, kind, title: id, botIds: ["bot_x"], memberIds, createdAt: 1, updatedAt: clock,
          ...(ownerId ? { ownerId } : {}), ...(source ? { sourceConversationId: source } : {}),
        });
        await ctx.docs.put(keys.workspace, keys.conversation(id), conversation);
        record((snapshot) => snapshot.conversations.set(id, conversation));
        log.push(`put ${id} ${kind} owner=${ownerId ?? "-"} members=${memberIds.join("+")} source=${source ?? "-"}`);
        announce(id);
      } else if (pick < 0.4) {
        const id = pickOne(random, ids);
        const existing = snapshots.at(-1)!.conversations.get(id);
        if (!existing) continue;
        // As deleteConversation does: who took part is kept, then the conversation goes.
        const { kind, ownerId, memberIds, sourceConversationId } = existing;
        const gone: Participants = { kind, memberIds, ...(ownerId ? { ownerId } : {}), ...(sourceConversationId ? { sourceConversationId } : {}) };
        await ctx.docs.put(keys.messages(id), GONE_SK, gone);
        await ctx.docs.delete(keys.workspace, keys.conversation(id));
        record((snapshot) => {
          snapshot.gone.set(id, gone);
          snapshot.conversations.delete(id);
        });
        log.push(`delete ${id}`);
        announce(id);
      } else if (pick < 0.55) {
        const ms = pickInt(random, 3_000);
        clock += ms;
        log.push(`+${ms}ms`);
      } else {
        // Several viewers check one event at once, as open streams do.
        const id = pickOne(random, ids);
        const group = viewers.filter(() => random() < 0.6);
        const approval = random() < 0.3;
        const event: WorkspaceEvent = approval
          ? { type: "approval.changed", conversationId: id, userIds: group.map((who) => who.userId), pending: true }
          : pickOne(random, [
            { type: "message.created", conversationId: id, messageId: "m" },
            { type: "bot.working", conversationId: id, botId: "bot_x", active: true },
            { type: "conversation.changed", conversationId: id, messageOnly: true },
          ] satisfies WorkspaceEvent[]);
        const answers = await Promise.all(group.map((who) => filters.get(who)!(event)));
        for (const [i, who] of group.entries()) {
          const where = `seed ${seed}, step ${step}, ${who.userId} (${who.role}) on ${id}: ${log.slice(-12).join("; ")}`;
          expect(await acceptable(who, id, answers[i]!), where).toBe(true);
        }
        log.push(`check ${id}`);
      }
    }
  });
});
