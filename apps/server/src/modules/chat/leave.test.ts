/**
 * Group chats that would otherwise get stuck (S13): a member leaves, an admin deletes a chat whose
 * owner's account is gone, and everyone who took part hears that a deleted chat is gone.
 */
import { afterEach, describe, expect, it } from "vitest";
import { keys, MAX_CONVERSATION_BOTS } from "@botyard/core";
import { eventFilter } from "../settings/index.ts";
import { startHarness, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function group(harness: Harness) {
  const alice = await harness.addUser("alice");
  const bob = await harness.addUser("bob");
  const carol = await harness.addUser("carol");
  const admin = await harness.addUser("boss", "admin");
  const atlas = await harness.addBot("Atlas");
  const wren = await harness.addBot("Wren");
  const chat = await harness.call("POST", "conversations", { kind: "group", botIds: [atlas.id, wren.id], memberIds: [bob.userId, admin.userId] }, 201, alice);
  return { alice, bob, carol, admin, atlas, chat };
}

describe("leaving a group chat", () => {
  it("removes only the person who leaves", async () => {
    h = await startHarness();
    const { alice, bob, admin, chat } = await group(h);
    expect(await h.call("POST", `conversations/${chat.id}/leave`, undefined, 200, bob)).toEqual({ ok: true });
    expect((await h.call("GET", `conversations/${chat.id}`, undefined, 200, alice)).memberIds).toEqual([admin.userId]);
    await h.call("GET", `conversations/${chat.id}`, undefined, 404, bob);
    // Leaving again: no longer a member.
    await h.call("POST", `conversations/${chat.id}/leave`, undefined, 404, bob);
    expect(h.events).toContainEqual({ type: "conversation.changed", conversationId: chat.id });
  });

  it("tells the owner to delete it instead, and is not found for anyone else", async () => {
    h = await startHarness();
    const { alice, carol, atlas, chat } = await group(h);
    const refused = await h.call("POST", `conversations/${chat.id}/leave`, undefined, 409, alice);
    expect(refused.error.message).toBe("You started this chat, so you can't leave it. Delete it instead.");
    await h.call("POST", `conversations/${chat.id}/leave`, undefined, 404, carol);
    const direct = await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, carol);
    await h.call("POST", `conversations/${direct.id}/leave`, undefined, 409, carol);
  });
});

describe("deleting a chat whose owner's account is gone", () => {
  it("is allowed to an admin, who still cannot read it", async () => {
    h = await startHarness();
    const { alice, bob, chat } = await group(h);
    const outsider = await h.addUser("root", "admin");
    // While the owner exists, an admin who is not in the chat does not find it, and a member may not delete it.
    await h.call("DELETE", `conversations/${chat.id}`, undefined, 404, outsider);
    await h.call("DELETE", `conversations/${chat.id}`, undefined, 403, bob);

    await h.ctx.docs.delete(keys.workspace, keys.user(alice.userId));
    await h.call("GET", `conversations/${chat.id}`, undefined, 404, outsider);
    await h.call("GET", `conversations/${chat.id}/messages`, undefined, 404, outsider);
    await h.call("DELETE", `conversations/${chat.id}`, undefined, 403, bob);
    expect(await h.call("DELETE", `conversations/${chat.id}`, undefined, 200, outsider)).toEqual({ ok: true });
    await h.call("GET", `conversations/${chat.id}`, undefined, 404, bob);
  });
});

describe("deleted chats", () => {
  it("are announced to the people who took part, and to nobody else", async () => {
    h = await startHarness();
    const { alice, bob, carol, chat } = await group(h);
    const event = { type: "conversation.changed", conversationId: chat.id } as const;
    await h.call("DELETE", `conversations/${chat.id}`, undefined, 200, alice);
    expect(await eventFilter(h.ctx, alice)(event)).toBe(true);
    expect(await eventFilter(h.ctx, bob)(event)).toBe(true);
    expect(await eventFilter(h.ctx, carol)(event)).toBe(false);
    // Visible for the event only: nothing can be read.
    await h.call("GET", `conversations/${chat.id}`, undefined, 404, bob);
    // A few minutes later it is forgotten.
    h.clock.time += 10 * 60_000;
    expect(await eventFilter(h.ctx, bob)(event)).toBe(false);
  });
});

describe("bots in a conversation", () => {
  it("names at most a few unknown bots in the error", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const ids = [atlas.id, ...Array.from({ length: MAX_CONVERSATION_BOTS - 1 }, (_, i) => `bot_missing${i}`)];
    const res = await h.call("POST", "conversations", { kind: "group", botIds: ids }, 400);
    expect(res.error.message).toBe(`Unknown bots: bot_missing0, bot_missing1, bot_missing2 and ${MAX_CONVERSATION_BOTS - 4} more.`);
  });

  it("reads no more than the cap for a conversation stored with more", async () => {
    h = await startHarness();
    const atlas = await h.addBot("Atlas");
    const wren = await h.addBot("Wren");
    const { id } = await h.call("POST", "conversations", { kind: "group", botIds: [atlas.id, wren.id] }, 201);
    const doc = (await h.ctx.docs.get<Record<string, unknown>>(keys.workspace, keys.conversation(id)))!;
    // The ids within the cap are bots that exist; those past it are long gone and must not close the group.
    for (let i = 0; i < MAX_CONVERSATION_BOTS - 2; i++) await h.addBot(`Old${i}`);
    const botIds = [atlas.id, wren.id, ...Array.from({ length: 300 }, (_, i) => `bot_old${i}`)];
    await h.ctx.docs.put(keys.workspace, keys.conversation(id), { ...doc.data, botIds });
    const read = new Set<number>();
    const get = h.ctx.docs.get.bind(h.ctx.docs);
    h.ctx.docs.get = ((pk: string, sk: string) => {
      const old = /^bot#bot_old(\d+)$/.exec(sk);
      if (old) read.add(Number(old[1]));
      return get(pk, sk);
    }) as typeof h.ctx.docs.get;
    const res = await h.send(id, "@Atlas hi");
    expect(res.status).toBe(200);
    await res.text();
    await h.idle();
    // Only the first MAX_CONVERSATION_BOTS ids count: two real bots, then old ids 0..17.
    expect(Math.max(...read)).toBe(MAX_CONVERSATION_BOTS - 3);
  });
});
