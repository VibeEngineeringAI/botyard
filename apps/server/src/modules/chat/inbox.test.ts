import { afterEach, expect, it, vi } from "vitest";
import { ConditionFailedError, Conversation, INBOX_WORKSPACE, keys, RUN_CONVERSATION_RETENTION_MS, type InboxEntry, type Message } from "@botyard/core";
import { backfillInbox, sweepRuns } from "./maintenance.ts";
import { createConversation, getConversation, recordMessage, tryLock } from "./store.ts";
import { startHarness, type Harness } from "./test-helpers.ts";

let h: Harness;
afterEach(async () => { vi.restoreAllMocks(); await h?.close(); });

const entry = async (person: string, id: string) => (await h.ctx.docs.get<InboxEntry>(keys.inbox(person), keys.inboxEntry(id)))?.data;
const activityRows = async (person: string) => (await h.ctx.docs.query(keys.inbox(person), { prefix: "act#" })).items.map(row => row.sk);
function message(conversationId: string, id: string, authorId?: string): Message {
  return { conversationId, id, author: authorId ? { type: "user" } : { type: "bot", botId: "atlas" },
    userId: authorId, role: authorId ? "user" : "assistant", parts: [{ type: "text", text: id }], meta: {}, createdAt: h.clock.time };
}

it("moves activity, counts only new messages by others, resets on read, and removes departed readers", async () => {
  h = await startHarness();
  const alice = await h.addUser("alice");
  const bob = await h.addUser("bob");
  const carol = await h.addUser("carol");
  const { id } = await createConversation(h.ctx, { kind: "group", botIds: ["atlas"], ownerId: "alice", memberIds: ["bob"] });
  const first = keys.inboxActivity("chat", h.clock.time, id);
  expect(await activityRows("bob")).toEqual([first]);
  expect(await entry("alice", id)).toMatchObject({ unread: 0, activitySk: first });
  h.clock.time++;
  await recordMessage(h.ctx, message(id, "one", "alice"));
  const answer = message(id, "two");
  await recordMessage(h.ctx, answer);
  await recordMessage(h.ctx, answer, { updated: true });
  expect(await activityRows("bob")).toEqual([keys.inboxActivity("chat", h.clock.time, id)]);
  expect((await entry("alice", id))?.unread).toBe(1);
  expect((await entry("bob", id))?.unread).toBe(2);
  await h.call("POST", `conversations/${id}/read`, undefined, 404, carol);
  await h.call("POST", `conversations/${id}/read`, undefined, 200, bob);
  expect(await entry("bob", id)).toMatchObject({ unread: 0, readAt: h.clock.time });
  expect(h.events.at(-1)).toEqual({ type: "conversation.changed", conversationId: id });
  await h.call("PATCH", `conversations/${id}`, { memberIds: ["carol"] }, 200, alice);
  expect(await entry("bob", id)).toBeUndefined();
  expect(await activityRows("bob")).toEqual([]);
  expect(await entry("carol", id)).toMatchObject({ unread: 0 });
  await h.call("DELETE", `conversations/${id}`, undefined, 200, alice);
  for (const person of ["alice", "carol"]) {
    expect(await activityRows(person)).toEqual([]);
    expect(await entry(person, id)).toBeUndefined();
  }
});

it("repairs a partially delivered message once, then preserves both increments when writers race", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "group", botIds: ["atlas"], ownerId: "a", memberIds: ["b"] });
  const transact = h.ctx.docs.transact.bind(h.ctx.docs);
  const spy = vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.inbox("b")) throw new Error("Inbox unavailable");
    return transact(pk, ops);
  });
  await recordMessage(h.ctx, message(id, "one"));
  expect(await h.ctx.docs.get(keys.messages(id), keys.message("one"))).toBeTruthy();
  spy.mockRestore();
  let conflicts = 0;
  vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    try { await transact(pk, ops); }
    catch (error) {
      if (pk.startsWith("inbox#") && error instanceof ConditionFailedError) conflicts++;
      throw error;
    }
  });
  await Promise.all(["two", "three"].map(id2 => recordMessage(h.ctx, message(id, id2))));
  for (const person of ["a", "b"]) {
    expect(await entry(person, id)).toMatchObject({ unread: 3 });
    expect(await activityRows(person)).toHaveLength(1);
  }
  expect(conflicts).toBeGreaterThan(0);
  for (let i = 0; i < 100; i++) await recordMessage(h.ctx, message(id, String(i)));
  expect((await entry("a", id))?.unread).toBe(99);
});

it("pages the requested inbox newest first, including shared chats separately, and skips stale rows", async () => {
  h = await startHarness();
  const make = (kind: Conversation["kind"], ownerId?: string) => createConversation(h.ctx, { kind, ownerId, botIds: ["atlas"] });
  const old = await make("direct", "service");
  const group = await make("group", "service");
  const shared = await make("group");
  await recordMessage(h.ctx, message(shared.id, "hello"));
  await make("run", "service");
  const stale = await make("direct", "service");
  await h.ctx.docs.put(keys.workspace, keys.conversation(stale.id), { ...stale, ownerId: "someone" });
  const first = await h.call("GET", "conversations?limit=1");
  expect(first.items).toEqual([]);
  const second = await h.call("GET", "conversations?limit=1&cursor=" + first.cursor);
  expect(second.items.map((c: Conversation) => c.id)).toEqual([group.id]);
  const third = await h.call("GET", "conversations?limit=1&cursor=" + second.cursor);
  expect(third.items.map((c: Conversation) => c.id)).toEqual([old.id]);
  expect(third.cursor).toBeUndefined();
  expect((await h.call("GET", "conversations?kind=direct")).items.map((c: Conversation) => c.id)).toEqual([old.id]);
  expect((await h.call("GET", "conversations?kind=group")).items.map((c: Conversation) => c.id)).toEqual([group.id]);
  expect((await h.call("GET", "conversations?shared=1")).items).toMatchObject([{ id: shared.id, unread: 0 }]);
  expect(await entry(INBOX_WORKSPACE, shared.id)).toMatchObject({ unread: 0 });
  await h.call("GET", "conversations?limit=201", undefined, 400);
});

it("lists legacy conversations while backfilling and resumes at the saved page after lease expiry", async () => {
  h = await startHarness();
  const { docs } = h.ctx;
  await docs.delete(keys.workspace, keys.inboxBackfill);
  for (let i = 0; i < 103; i++) {
    const c = Conversation.parse({ id: "legacy" + String(i).padStart(3, "0"), kind: "group", botIds: ["atlas"], title: "", ownerId: "service", createdAt: 1, updatedAt: 1 });
    await docs.put(keys.workspace, keys.conversation(c.id), c);
  }
  const waiting = message("legacy102", "pending");
  waiting.parts = [{ type: "dynamic-tool", state: "approval-requested" }];
  await docs.put(keys.messages(waiting.conversationId), keys.message(waiting.id), waiting);
  let visited = 0;
  await backfillInbox(h.ctx, () => ++visited > 101);
  const progress = await docs.get<{ cursor: string }>(keys.workspace, keys.inboxBackfill);
  expect(progress?.data.cursor).toBeTruthy();
  expect(await entry("service", "legacy102")).toBeUndefined();
  const first = await h.call("GET", "conversations?limit=2");
  expect(first.items.map((c: Conversation) => c.id)).toEqual(["legacy102", "legacy101"]);
  // A live message on the partially processed page must survive its replay.
  await recordMessage(h.ctx, message("legacy100", "new"));
  await backfillInbox(h.ctx);
  expect(await entry("service", "legacy102")).toBeUndefined();
  h.clock.time += 60_001;
  const query = vi.spyOn(docs, "query");
  await backfillInbox(h.ctx);
  expect(query.mock.calls.filter(([pk, opt]) => pk === keys.workspace && opt?.prefix === keys.conversation(""))).toEqual([
    [keys.workspace, { prefix: keys.conversation(""), cursor: progress!.data.cursor, limit: 100 }],
  ]);
  expect(await entry("service", "legacy102")).toMatchObject({ unread: 0 });
  expect(await entry("service", "legacy100")).toMatchObject({ unread: 1 });
  expect((await getConversation(h.ctx, "legacy102"))?.awaitingApproval).toEqual({ since: waiting.createdAt, botId: "atlas" });
  expect((await docs.get(keys.workspace, keys.inboxBackfill))?.data).toMatchObject({ done: true });
  expect((await h.call("GET", "conversations?limit=1&cursor=" + first.cursor)).items[0].id).toBe("legacy099");
  query.mockClear();
  await backfillInbox(h.ctx);
  expect(query).not.toHaveBeenCalled();
});

it("retains active and recently used runs and purges expired transcripts, parts and inboxes across pages", async () => {
  h = await startHarness();
  const make = (kind: Conversation["kind"]) => createConversation(h.ctx, { kind, botIds: ["atlas"], ownerId: "service" });
  const [old, active, recent, direct] = await Promise.all([make("run"), make("run"), make("run"), make("direct")]);
  const pk = keys.messages(old.id);
  for (let i = 0; i < 31; i++) await h.ctx.docs.put(pk, keys.message(String(i)), message(old.id, String(i)));
  for (let i = 0; i < 101; i++) await h.ctx.objects.put(keys.messageParts(old.id, String(i)), Buffer.from("parts"));
  h.clock.time += RUN_CONVERSATION_RETENTION_MS - 1;
  await sweepRuns(h.ctx);
  expect(await getConversation(h.ctx, old.id)).toBeTruthy();
  await recordMessage(h.ctx, message(recent.id, "active"));
  h.clock.time += 3_600_000;
  const lock = await tryLock(h.ctx, active.id, 60_000, "running");
  try {
    await sweepRuns(h.ctx);
    expect(await getConversation(h.ctx, old.id)).toBeNull();
    expect(await entry("service", old.id)).toBeUndefined();
    expect((await activityRows("service")).some(sk => sk.endsWith(old.id))).toBe(false);
    expect((await h.ctx.docs.query(pk)).items).toEqual([]);
    expect((await h.ctx.objects.list(keys.messagePartsPrefix(old.id))).items).toEqual([]);
    for (const c of [active, recent, direct]) expect(await getConversation(h.ctx, c.id)).toBeTruthy();
  } finally { await lock?.release(); }
  h.clock.time += 3_600_000;
  await sweepRuns(h.ctx);
  expect(await getConversation(h.ctx, active.id)).toBeNull();
});

it("resumes run cleanup on restart after the conversation has already disappeared", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "run", ownerId: "service", botIds: ["atlas"] });
  const key = keys.messageParts(id, "large");
  await h.ctx.objects.put(key, Buffer.from("parts"));
  h.clock.time += RUN_CONVERSATION_RETENTION_MS;
  vi.spyOn(h.ctx.objects, "delete").mockRejectedValueOnce(new Error("Object store unavailable"));
  await expect(sweepRuns(h.ctx)).rejects.toThrow("Object store unavailable");
  expect(await getConversation(h.ctx, id)).toBeNull();
  expect(await h.ctx.objects.head(key)).toBeTruthy();
  const other = await startHarness({}, {}, h);
  try {
    await vi.waitFor(async () => {
      expect(await h.ctx.objects.head(key)).toBeNull();
      expect(await entry("service", id)).toBeUndefined();
      expect((await h.ctx.docs.query(keys.messages(id))).items).toEqual([]);
    });
  } finally { await other.close(); }
});

it("keeps the older bot's approval open when a newer request is resolved", async () => {
  h = await startHarness();
  const c = await createConversation(h.ctx, { kind: "direct", botIds: ["atlas"], ownerId: "service" });
  const pending = message(c.id, "one");
  pending.parts = [{ type: "tool-run", state: "approval-requested" }];
  await recordMessage(h.ctx, pending);
  h.clock.time++;
  const newer: Message = { ...pending, id: "two", createdAt: h.clock.time, author: { type: "bot", botId: "juno" } };
  await recordMessage(h.ctx, newer);
  expect((await getConversation(h.ctx, c.id))?.awaitingApproval?.botId).toBe("juno");
  await recordMessage(h.ctx, { ...newer, parts: [] }, { updated: true, touch: false });
  expect((await getConversation(h.ctx, c.id))?.awaitingApproval).toEqual({ since: pending.createdAt, botId: "atlas" });
  await recordMessage(h.ctx, { ...pending, parts: [] }, { updated: true });
  expect((await getConversation(h.ctx, c.id))?.awaitingApproval).toBeUndefined();
});
