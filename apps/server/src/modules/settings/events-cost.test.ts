/**
 * What open event streams cost per stored message (P9): a stored message announces
 * `conversation.changed` with `messageOnly`, and five open tabs must not each read the
 * conversation for it, in the process that stored it or in another one. Who may see a
 * conversation is cached per process, so the five tabs share one check.
 */
import { afterEach, describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, newId, type DocumentStore, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createChatModule } from "../chat/index.ts";
import { inboxIdle } from "../chat/inbox.ts";
import { createConversation, recordMessage } from "../chat/store.ts";
import { createSettingsModule } from "./index.ts";

const apps: BotyardApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0).reverse()) await app.close();
});

const alice: Viewer = { userId: "alice", role: "member", name: "alice", email: "alice@example.test", via: "session" };

/** The same store, counting this process's reads of conversation records. */
function counted(inner: DocumentStore, own: boolean) {
  const counter = { reads: 0 };
  const store: DocumentStore = {
    get: (pk, sk) => {
      if (pk === keys.workspace && sk.startsWith("conv#")) counter.reads++;
      return inner.get(pk, sk);
    },
    put: (pk, sk, data, options) => inner.put(pk, sk, data, options),
    delete: (pk, sk, options) => inner.delete(pk, sk, options),
    query: (pk, options) => inner.query(pk, options),
    transact: (pk, ops) => inner.transact(pk, ops),
    ping: () => inner.ping(),
    // Only the process that made the store closes it.
    close: () => (own ? inner.close() : Promise.resolve()),
  } as DocumentStore;
  return { store, counter };
}

async function openStreams(app: BotyardApp, count: number) {
  return Promise.all(Array.from({ length: count }, async () => {
    const res = await app.app.request("/api/events", { headers: { [TEST_VIEWER_HEADER]: JSON.stringify(alice) } });
    const reader = res.body!.getReader();
    await reader.read(); // ready
    const data: unknown[] = [];
    void (async () => {
      for (;;) {
        const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }));
        if (chunk.done) return;
        for (const block of new TextDecoder().decode(chunk.value).split("\n\n")) if (block.startsWith("data: ")) data.push(JSON.parse(block.slice(6)));
      }
    })();
    return { reader, data };
  }));
}

async function until(test: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("event stream cost", () => {
  it("reads the conversation once per stream, not once per stored message, here and in another process", async () => {
    const inner = new MemoryDocumentStore();
    const here = counted(inner, true);
    const there = counted(inner, false);
    const modules = () => [createSettingsModule({ sessionCheckMs: 60_000, pingMs: 60_000 }), createChatModule()];
    // Memory stores use the in-process bus unless told otherwise; these two processes share events through the store.
    const env = { BOTYARD_SHARED_EVENTS: "1" };
    const a = await createTestApp({ docs: here.store, modules: modules(), config: { hostId: "process-a", env } });
    apps.push(a);
    const b = await createTestApp({ docs: there.store, modules: modules(), config: { hostId: "process-b", env } });
    apps.push(b);
    // Each check of who may see a conversation event reads its record at least once.
    const checks = new Map<BotyardApp, number>([[a, 0], [b, 0]]);
    for (const app of [a, b]) {
      const access = app.ctx.services.conversationAccess!;
      app.ctx.services.conversationAccess = { visibleTo: (viewer, id) => (checks.set(app, checks.get(app)! + 1), access.visibleTo(viewer, id)) };
    }
    const conversation = await createConversation(a.ctx, { kind: "direct", botIds: ["bot_x"], ownerId: alice.userId });

    await inboxIdle(a.ctx);
    const local = await openStreams(a, 5);
    const remote = await openStreams(b, 5);
    // Both processes have caught up once every stream has this; what came before is not counted.
    a.ctx.events.publish({ type: "bot.changed", botId: "bot_sync" });
    const synced = (stream: { data: unknown[] }) => stream.data.some((e) => (e as { botId?: string }).botId === "bot_sync");
    await until(() => [...local, ...remote].every(synced));
    const base = new Map<{ data: unknown[] }, number>([...local, ...remote].map((stream) => [stream, stream.data.length]));
    const arrived = (stream: { data: unknown[] }) => stream.data.length - base.get(stream)!;
    // What process A publishes about the conversation; every stream, here and there, should get all of it.
    let published = 0;
    a.ctx.events.subscribe((event) => {
      if ("conversationId" in event && event.conversationId === conversation.id) published++;
    });
    const messages = 20;
    const before = { here: checks.get(a)!, there: checks.get(b)!, store: here.counter.reads, remoteStore: there.counter.reads };
    for (let i = 0; i < messages; i++) {
      await recordMessage(a.ctx, {
        id: newId("msg", a.ctx.now()), conversationId: conversation.id, author: { type: "user" }, role: "user", userId: alice.userId,
        parts: [{ type: "text", text: `hello ${i}` }], meta: {}, createdAt: a.ctx.now(),
      });
    }
    await inboxIdle(a.ctx);
    await until(() => [...local, ...remote].every((stream) => arrived(stream) === published));
    console.log(`events per stream: ${published} for ${messages} messages`);
    expect(remote[0]!.data).toContainEqual({ type: "conversation.changed", conversationId: conversation.id, messageOnly: true });
    const localChecks = checks.get(a)! - before.here;
    const remoteChecks = checks.get(b)! - before.there;
    console.log(`visibility checks per stored message with 5 open streams: here ${localChecks / messages}, in another process ${remoteChecks / messages};`
      + ` conversation reads per message by the store itself ${(here.counter.reads - before.store) / messages}`);
    // At most one check per process, shared by its five streams (the cache may already be warm); nothing per message.
    expect(localChecks).toBeLessThanOrEqual(1);
    expect(remoteChecks).toBeLessThanOrEqual(1);
    // The other process reads nothing for the messages but those checks.
    expect(there.counter.reads - before.remoteStore).toBe(remoteChecks);

    // A change of members, from either process, is still checked at once: one fresh check per process, shared by its streams.
    const changed = { here: checks.get(a)!, there: checks.get(b)! };
    a.ctx.events.publish({ type: "conversation.changed", conversationId: conversation.id });
    await until(() => [...local, ...remote].every((stream) => arrived(stream) === published));
    expect(checks.get(a)! - changed.here).toBe(1);
    expect(checks.get(b)! - changed.there).toBe(1);
    for (const stream of [...local, ...remote]) await stream.reader.cancel();
  });
});
