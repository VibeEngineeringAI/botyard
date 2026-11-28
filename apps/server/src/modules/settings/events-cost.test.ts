/**
 * What open event streams cost per stored message (P9): a stored message announces
 * `conversation.changed` with `messageOnly`, and five open tabs must not each read the
 * conversation for it, in the process that stored it or in another one.
 */
import { afterEach, describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, newId, type DocumentStore, type Viewer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import { createChatModule } from "../chat/index.ts";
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
    const a = await createTestApp({ docs: here.store, modules: modules(), config: { hostId: "process-a" } });
    apps.push(a);
    const b = await createTestApp({ docs: there.store, modules: modules(), config: { hostId: "process-b" } });
    apps.push(b);
    const conversation = await createConversation(a.ctx, { kind: "direct", botIds: ["bot_x"], ownerId: alice.userId });

    const local = await openStreams(a, 5);
    const remote = await openStreams(b, 5);
    const messages = 20;
    const before = { here: here.counter.reads, there: there.counter.reads };
    for (let i = 0; i < messages; i++) {
      await recordMessage(a.ctx, {
        id: newId("msg", a.ctx.now()), conversationId: conversation.id, author: { type: "user" }, role: "user", userId: alice.userId,
        parts: [{ type: "text", text: `hello ${i}` }], meta: {}, createdAt: a.ctx.now(),
      });
    }
    await until(() => [...local, ...remote].every((stream) => stream.data.length === messages * 2));
    expect(remote[0]!.data).toContainEqual({ type: "conversation.changed", conversationId: conversation.id, messageOnly: true });
    // recordMessage itself reads the conversation once per message (to move its activity marker).
    const localReads = here.counter.reads - before.here - messages;
    const remoteReads = there.counter.reads - before.there;
    console.log(`conversation reads per stored message with 5 open streams: here ${localReads / messages}, in another process ${remoteReads / messages}`);
    // Each stream checks once (its first event); nothing more per message.
    expect(localReads).toBe(5);
    expect(remoteReads).toBe(5);

    // A change of members, from either process, is still checked at once by every stream.
    const changed = { here: here.counter.reads, there: there.counter.reads };
    a.ctx.events.publish({ type: "conversation.changed", conversationId: conversation.id });
    await until(() => [...local, ...remote].every((stream) => stream.data.length === messages * 2 + 1));
    expect(here.counter.reads - changed.here).toBe(5);
    expect(there.counter.reads - changed.there).toBe(5);
    for (const stream of [...local, ...remote]) await stream.reader.cancel();
  });
});
