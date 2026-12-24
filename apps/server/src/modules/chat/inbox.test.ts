import { afterEach, expect, it, vi } from "vitest";
import { ConditionFailedError, Conversation, INBOX_WORKSPACE, keys, newId, RUN_CONVERSATION_RETENTION_MS, type InboxEntry, type Message } from "@botyard/core";
import { backfillInbox, retryDeliveries, sweepRuns } from "./maintenance.ts";
import { inboxIdle, workPrefix } from "./inbox.ts";
import { changeConversation, createConversation, getConversation, recordMessage, RETIREMENT, tryLock } from "./store.ts";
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
  await inboxIdle(h.ctx);
  const first = keys.inboxActivity("chat", h.clock.time, id);
  expect(await activityRows("bob")).toEqual([first]);
  expect(await entry("alice", id)).toMatchObject({ unread: 0, activitySk: first });
  h.clock.time++;
  await recordMessage(h.ctx, message(id, "one", "alice"));
  const answer = message(id, "two");
  await recordMessage(h.ctx, answer);
  await recordMessage(h.ctx, answer, { updated: true });
  await inboxIdle(h.ctx);
  expect(await activityRows("bob")).toEqual([keys.inboxActivity("chat", h.clock.time, id)]);
  expect((await entry("alice", id))?.unread).toBe(1);
  expect((await entry("bob", id))?.unread).toBe(2);
  await h.call("POST", `conversations/${id}/read`, undefined, 404, carol);
  await h.call("POST", `conversations/${id}/read`, undefined, 200, bob);
  expect(await entry("bob", id)).toMatchObject({ unread: 0, readAt: h.clock.time });
  expect(h.events.at(-1)).toEqual({ type: "inbox.read", conversationId: id, userId: "bob" });
  await h.call("PATCH", `conversations/${id}`, { memberIds: ["carol"] }, 200, alice);
  await inboxIdle(h.ctx);
  expect(await entry("bob", id)).toBeUndefined();
  expect(await activityRows("bob")).toEqual([]);
  expect(await entry("carol", id)).toMatchObject({ unread: 0 });
  await h.call("DELETE", `conversations/${id}`, undefined, 200, alice);
  await inboxIdle(h.ctx);
  for (const person of ["alice", "carol"]) {
    expect(await activityRows(person)).toEqual([]);
    expect(await entry(person, id)).toBeUndefined();
  }
});

it("repairs a partially delivered message once, then preserves both increments when writers race", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "group", botIds: ["atlas"], ownerId: "a", memberIds: ["b"] });
  await inboxIdle(h.ctx);
  const transact = h.ctx.docs.transact.bind(h.ctx.docs);
  const spy = vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.inbox("b")) throw new Error("Inbox unavailable");
    return transact(pk, ops);
  });
  await recordMessage(h.ctx, message(id, "one"));
  await inboxIdle(h.ctx);
  expect(await h.ctx.docs.get(keys.messages(id), keys.message("one"))).toBeTruthy();
  spy.mockRestore();
  let conflicts = 0;
  let attempts = 0;
  let release!: () => void;
  const bothReady = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.inbox("b")) {
      if (++attempts === 2) release();
      await bothReady;
    }
    try { await transact(pk, ops); }
    catch (error) {
      if (pk.startsWith("inbox#") && error instanceof ConditionFailedError) conflicts++;
      throw error;
    }
  });
  // Separate contexts deliver independently, as two server processes would.
  const other = { ...h.ctx };
  await Promise.all([recordMessage(h.ctx, message(id, "two")), recordMessage(other, message(id, "three"))]);
  await inboxIdle(other);
  await inboxIdle(h.ctx);
  for (const person of ["a", "b"]) {
    expect(await entry(person, id)).toMatchObject({ unread: 3 });
    expect(await activityRows(person)).toHaveLength(1);
  }
  expect(conflicts).toBeGreaterThan(0);
  for (let i = 0; i < 100; i++) await recordMessage(h.ctx, message(id, String(i)));
  await inboxIdle(h.ctx);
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
  await inboxIdle(h.ctx);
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
  await inboxIdle(h.ctx);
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

it("coalesces delivery while messages commit and announces completion after readers are updated", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "group", ownerId: "a", botIds: [], memberIds: ["b", "c"] });
  await inboxIdle(h.ctx);
  h.events.length = 0;
  let unblock!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const transact = h.ctx.docs.transact.bind(h.ctx.docs);
  const query = vi.spyOn(h.ctx.docs, "query");
  vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.inbox("a")) {
      started();
      await blocked;
    }
    await transact(pk, ops);
  });
  try {
    await recordMessage(h.ctx, message(id, "first"));
    await entered;
    await Promise.all(["second", "third"].map(n => recordMessage(h.ctx, message(id, n))));
    expect(query.mock.calls.filter(([, q]) => q?.prefix?.startsWith(workPrefix))).toHaveLength(1);
    expect(h.events.filter(e => e.type === "message.created")).toHaveLength(3);
    expect(h.events.filter(e => e.type === "conversation.changed")).toHaveLength(0);
  } finally { unblock(); }
  await inboxIdle(h.ctx);
  // Messages only: who may read it is as it was, so event filters keep what they know.
  expect(h.events.filter(e => e.type === "conversation.changed")).toEqual([{ type: "conversation.changed", conversationId: id, messageOnly: true }]);
  expect(await entry("a", id)).toMatchObject({ unread: 3 });

  // A change of members is announced without the flag, so every filter checks again.
  h.events.length = 0;
  await changeConversation(h.ctx, id, current => ({ ...current, memberIds: ["b"] }));
  await inboxIdle(h.ctx);
  expect(h.events.filter(e => e.type === "conversation.changed")).toEqual([{ type: "conversation.changed", conversationId: id }]);
});

it("announces completed retry delivery even when the originating request has finished", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
  await inboxIdle(h.ctx);
  const transact = h.ctx.docs.transact.bind(h.ctx.docs);
  const failed = vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.inbox("service")) throw new Error("Unavailable");
    await transact(pk, ops);
  });
  await recordMessage(h.ctx, message(id, "missed"));
  await inboxIdle(h.ctx);
  failed.mockRestore();
  h.events.length = 0;
  await retryDeliveries(h.ctx);
  await retryDeliveries(h.ctx);
  expect(await entry("service", id)).toMatchObject({ unread: 1 });
  expect(h.events).toEqual([{ type: "conversation.changed", conversationId: id, messageOnly: true }]);
});

it("recovers a transcript-only write through a replay or approval edit, independent of message order", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
  await inboxIdle(h.ctx);
  for (const updated of [false, true]) {
    const answer = message(id, "early-" + updated);
    const transact = h.ctx.docs.transact.bind(h.ctx.docs);
    const fault = vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (pk, ops) => {
      if (pk === keys.workspace) throw new Error("Workspace unavailable");
      await transact(pk, ops);
    });
    await expect(recordMessage(h.ctx, answer)).rejects.toThrow("Workspace unavailable");
    fault.mockRestore();
    await recordMessage(h.ctx, message(id, "later-" + updated));
    await Promise.all([recordMessage(h.ctx, answer, { updated }), recordMessage(h.ctx, answer, { updated })]);
  }
  await inboxIdle(h.ctx);
  expect(await entry("service", id)).toMatchObject({ unread: 4 });
});

it("shares migration scans across pages and rechecks membership after another process revokes access", async () => {
  h = await startHarness();
  const bob = await h.addUser("bob");
  const old = await createConversation(h.ctx, { kind: "group", ownerId: "alice", memberIds: ["bob"], botIds: [] });
  const recent = await createConversation(h.ctx, { kind: "group", ownerId: "alice", memberIds: ["bob"], botIds: [] });
  await inboxIdle(h.ctx);
  await h.ctx.docs.delete(keys.workspace, keys.inboxBackfill);
  const query = vi.spyOn(h.ctx.docs, "query");
  const first = await h.call("GET", "conversations?limit=1", undefined, 200, bob);
  expect(first.items[0].id).toBe(recent.id);
  const doc = await h.ctx.docs.get(keys.workspace, keys.conversation(old.id));
  await h.ctx.docs.put(keys.workspace, doc!.sk, { ...old, memberIds: [] }, { condition: { version: doc!.version } });
  const next = await h.call("GET", "conversations?limit=1&cursor=" + first.cursor, undefined, 200, bob);
  expect(next.items).toEqual([]);
  expect(query.mock.calls.filter(([, q]) => q?.prefix === keys.conversation(""))).toHaveLength(1);
});

it("retries a conflicting run deletion and continues the sweep", async () => {
  h = await startHarness();
  const make = () => createConversation(h.ctx, { kind: "run", ownerId: "service", botIds: [] });
  const conflicted = await make();
  const last = await make();
  await inboxIdle(h.ctx);
  h.clock.time += RUN_CONVERSATION_RETENTION_MS;
  const transact = h.ctx.docs.transact.bind(h.ctx.docs);
  let conflicts = 0;
  vi.spyOn(h.ctx.docs, "transact").mockImplementation(async (part, ops) => {
    if (part === keys.workspace && conflicts < 2 && ops.some(op => op.type === "delete" && op.sk === keys.conversation(conflicted.id))) {
      conflicts++;
      throw new ConditionFailedError();
    }
    await transact(part, ops);
  });
  await sweepRuns(h.ctx);
  expect(conflicts).toBe(2);
  expect(await getConversation(h.ctx, conflicted.id)).toBeTruthy();
  expect(await getConversation(h.ctx, last.id)).toBeNull();
  await sweepRuns(h.ctx);
  expect(await getConversation(h.ctx, conflicted.id)).toBeNull();
});

it("keeps a clock-adjusted message's stored ID on retry and leaves a read message read", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
  const earlyId = newId("msg", h.clock.time);
  const ahead = newId("msg", h.clock.time + 3_000);
  await recordMessage(h.ctx, message(id, ahead));
  await inboxIdle(h.ctx);
  const lock = (await tryLock(h.ctx, id, 60_000, "writer"))!;
  try {
    const note = message(id, earlyId, "someone");
    const saved = await recordMessage(h.ctx, note, { lock });
    expect(saved.id > ahead).toBe(true);
    await h.call("POST", `conversations/${id}/read`);
    expect((await recordMessage(h.ctx, note, { lock })).id).toBe(saved.id);
    await recordMessage(h.ctx, saved, { lock });
    await inboxIdle(h.ctx);
    expect(await entry("service", id)).toMatchObject({ unread: 0 });
    expect(await h.messages(id)).toHaveLength(2);
  } finally { await lock.release(); }
  await h.call("DELETE", `conversations/${id}`);
  expect((await h.ctx.docs.query(keys.messages(id), { prefix: "ordered-message#" })).items).toEqual([]);
});

it("keeps a removed entry absent when a worker resumes after another worker finished delivery", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "group", ownerId: "alice", memberIds: ["bob"], botIds: [] });
  await inboxIdle(h.ctx);
  const pk = keys.inbox("bob");
  let resume!: () => void;
  let reached!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const paused = new Promise<void>(resolve => { reached = resolve; });
  const get = h.ctx.docs.get.bind(h.ctx.docs);
  let first = true;
  vi.spyOn(h.ctx.docs, "get").mockImplementation(async (partition, sk) => {
    if (first && partition === pk && sk === "membership") {
      first = false;
      reached();
      await blocked;
    }
    return get(partition, sk);
  });
  try {
    await recordMessage(h.ctx, message(id, "delayed"));
    await paused;
    const other = { ...h.ctx };
    await changeConversation(other, id, c => ({ ...c, memberIds: [] }));
    await inboxIdle(other);
    expect(await entry("bob", id)).toBeUndefined();
  } finally { resume(); }
  await inboxIdle(h.ctx);
  expect(await entry("bob", id)).toBeUndefined();
  expect(await activityRows("bob")).toEqual([]);
});

it("delivers a group message without reading its outbox record once per established reader", async () => {
  h = await startHarness();
  const members = Array.from({ length: 50 }, (_, i) => "member-" + i);
  const { id } = await createConversation(h.ctx, { kind: "group", botIds: [], ownerId: "owner", memberIds: members });
  await inboxIdle(h.ctx);
  const get = vi.spyOn(h.ctx.docs, "get");
  await recordMessage(h.ctx, message(id, "hello"));
  await inboxIdle(h.ctx);
  expect(get.mock.calls.filter(([, sk]) => sk.startsWith(workPrefix))).toHaveLength(0);
  expect(await entry(members[49]!, id)).toMatchObject({ unread: 1 });
});

it("rechecks an expired scan result before acting on a recovered retirement claim", async () => {
  h = await startHarness();
  const run = await createConversation(h.ctx, { kind: "run", botIds: [], ownerId: "service" });
  await inboxIdle(h.ctx);
  h.clock.time += RUN_CONVERSATION_RETENTION_MS;
  const { docs } = h.ctx;
  const pk = keys.messages(run.id);
  await docs.put(pk, RETIREMENT, {}, { condition: "absent" });
  await docs.put(pk, keys.turnLock, { owner: "retention" }, { condition: "absent" });
  const get = docs.get.bind(docs);
  vi.spyOn(docs, "get").mockImplementation(async (partition, sk) => {
    if (partition === pk && sk === RETIREMENT) {
      const doc = await get<Conversation>(keys.workspace, keys.conversation(run.id));
      await docs.put(keys.workspace, doc!.sk, { ...run, lastMessageAt: h.clock.time }, { condition: { version: doc!.version } });
    }
    return get(partition, sk);
  });
  await sweepRuns(h.ctx);
  expect(await getConversation(h.ctx, run.id)).toMatchObject({ lastMessageAt: h.clock.time });
  expect(await get(pk, RETIREMENT)).toBeNull();
  expect(await get(pk, keys.turnLock)).toBeNull();
});

it("recovers every pending bot answer on an unrelated change and counts only its original readers", async () => {
  h = await startHarness();
  const { docs } = h.ctx;
  const { id } = await createConversation(h.ctx, { kind: "group", ownerId: "alice", botIds: [] });
  await h.idle();
  const transact = docs.transact.bind(docs);
  const offline = vi.spyOn(docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.workspace) throw new Error("Workspace offline");
    await transact(pk, ops);
  });
  const answers = ["z-first", "a-second"].map(name => {
    h.clock.time++;
    return message(id, name);
  });
  for (const answer of answers) await expect(recordMessage(h.ctx, answer)).rejects.toThrow("Workspace offline");
  offline.mockRestore();
  // A different server adds Carol before it knows about the transcript writes.
  const sk = keys.conversation(id);
  const doc = (await docs.get<Conversation>(keys.workspace, sk))!;
  await docs.put(keys.workspace, sk, { ...doc.data, memberIds: ["carol"] }, { condition: { version: doc.version } });
  const other = { ...h.ctx };
  await changeConversation(other, id, c => ({ ...c, title: "renamed" }));
  await inboxIdle(other);
  expect(await getConversation(h.ctx, id)).toMatchObject({
    lastMessageAt: answers[1]!.createdAt, lastMessagePreview: "a-second", title: "renamed",
  });
  expect(await entry("alice", id)).toMatchObject({ unread: 2 });
  expect(await entry("carol", id)).toMatchObject({ unread: 0 });
  expect((await docs.query(keys.messages(id), { prefix: "inbox-pending#" })).items).toEqual([]);
  await recordMessage(h.ctx, answers[0]!, { updated: true });
  await h.idle();
  expect((await getConversation(h.ctx, id))?.lastMessagePreview).toBe("a-second");
  expect(await entry("alice", id)).toMatchObject({ unread: 2 });
  expect(await entry("carol", id)).toMatchObject({ unread: 0 });
});

it("restores a lost approval request as awaiting approval", async () => {
  h = await startHarness();
  const { docs } = h.ctx;
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "alice", botIds: ["atlas"] });
  await h.idle();
  const transact = docs.transact.bind(docs);
  const offline = vi.spyOn(docs, "transact").mockImplementation(async (pk, ops) => {
    if (pk === keys.workspace) throw new Error("Workspace offline");
    await transact(pk, ops);
  });
  h.clock.time++;
  const asking: Message = { ...message(id, "asks"), parts: [{ type: "tool-run", state: "approval-requested" }] };
  await expect(recordMessage(h.ctx, asking)).rejects.toThrow("Workspace offline");
  offline.mockRestore();
  await changeConversation(h.ctx, id, c => ({ ...c, title: "renamed" }));
  await h.idle();
  expect((await getConversation(h.ctx, id))?.awaitingApproval).toEqual({ since: asking.createdAt, botId: "atlas" });
});

it("bounds the pending-marker scan per change while a delivery keeps failing", async () => {
  h = await startHarness();
  const { docs } = h.ctx;
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "alice", botIds: ["atlas"] });
  await h.idle();
  const pk = keys.messages(id);
  // Markers for transcript writes whose delivery never ran.
  for (let i = 0; i < 40; i++) await docs.put(pk, "inbox-pending#m" + String(i).padStart(2, "0"), {});
  const query = vi.spyOn(docs, "query");
  await changeConversation(h.ctx, id, c => ({ ...c, title: "renamed" }));
  const scans = query.mock.calls.filter(([partition, options]) => partition === pk && options?.prefix === "inbox-pending#");
  expect(scans).toHaveLength(1);
  expect(scans[0]![1]).toMatchObject({ limit: 25 });
});

it("reuses a slow migration scan and reorders the list on another server's delivery event", async () => {
  h = await startHarness();
  const make = () => createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
  const first = await make();
  h.clock.time++;
  const second = await make();
  await h.idle();
  await h.ctx.docs.delete(keys.workspace, keys.inboxBackfill);
  const query = h.ctx.docs.query.bind(h.ctx.docs);
  let scans = 0;
  vi.spyOn(h.ctx.docs, "query").mockImplementation(async (pk, opt) => {
    const page = await query(pk, opt);
    if (pk === keys.workspace && opt?.prefix === keys.conversation("")) {
      scans++;
      h.clock.time += 6_000;
    }
    return page;
  });
  const top = async () => (await h.call("GET", "conversations?limit=1")).items[0]?.id;
  expect(await top()).toBe(second.id);
  expect(await top()).toBe(second.id);
  expect(scans).toBe(1);
  const other = { ...h.ctx };
  await recordMessage(other, message(first.id, "fresh"));
  await inboxIdle(other);
  expect(await top()).toBe(first.id);
});

it("deletes a transcript even when a pin lands after the page was read", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "group", ownerId: "service", botIds: [] });
  const note = message(id, "pinned");
  await recordMessage(h.ctx, note);
  await h.idle();
  const { docs } = h.ctx;
  const transact = docs.transact.bind(docs);
  const pk = keys.messages(id);
  const sk = keys.message(note.id);
  let pinned = false;
  vi.spyOn(docs, "transact").mockImplementation(async (part, ops) => {
    if (!pinned && part === pk && ops.some(op => op.type === "delete" && op.sk === sk)) {
      const doc = (await docs.get<Message>(pk, sk))!;
      await docs.put(pk, sk, { ...doc.data, pinned: true }, { condition: { version: doc.version } });
      pinned = true;
    }
    await transact(part, ops);
  });
  await h.call("DELETE", `conversations/${id}`);
  expect(pinned).toBe(true);
  expect(await docs.get(pk, sk)).toBeNull();
});

it("drains new work scheduled after the last query and keeps chat idle waiting", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
  await h.idle();
  let reached!: () => void;
  let release!: () => void;
  const empty = new Promise<void>(resolve => { reached = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const query = h.ctx.docs.query.bind(h.ctx.docs);
  vi.spyOn(h.ctx.docs, "query").mockImplementation(async (pk, opt) => {
    const page = await query(pk, opt);
    // The last page: fewer than the two items a drain asks for, so it will not query again by itself.
    if (opt?.prefix === workPrefix + id + "#" && page.items.length < 2) {
      reached();
      await resume;
    }
    return page;
  });
  await recordMessage(h.ctx, message(id, "first"));
  await empty;
  let idle = false;
  const wait = h.chat.idle().then(() => { idle = true; });
  try {
    await recordMessage(h.ctx, message(id, "second"));
    expect(idle).toBe(false);
  } finally { release(); }
  await wait;
  expect(await entry("service", id)).toMatchObject({ unread: 2 });
});

it("a source group member reading a bot DM leaves the owner's inbox alone", async () => {
  h = await startHarness();
  const bob = await h.addUser("bob");
  const source = await createConversation(h.ctx, { kind: "group", ownerId: "alice", memberIds: ["bob"], botIds: [] });
  const dm = await createConversation(h.ctx, { kind: "bot-dm", ownerId: "alice", sourceConversationId: source.id, botIds: [] });
  await h.idle();
  h.events.length = 0;
  await h.call("POST", `conversations/${dm.id}/read`, undefined, 200, bob);
  expect(h.events).toEqual([{ type: "inbox.read", conversationId: dm.id, userId: "bob" }]);
});

it("announces run creation once when the run never reaches the prompt write", async () => {
  h = await startHarness();
  const bot = await h.addBot("Atlas");
  vi.spyOn(h.chat.engine!, "lockWhenFree").mockResolvedValue(null);
  await expect(h.ctx.services.runner!.run({ botId: bot.id, prompt: "hello", trigger: { type: "manual" } })).rejects.toThrow();
  await h.idle();
  expect(h.events.filter(e => e.type === "conversation.changed")).toHaveLength(1);
});

it("recovers legacy empty markers and respects the original touch option for new markers", async () => {
  h = await startHarness();
  const { id } = await createConversation(h.ctx, { kind: "direct", ownerId: "service", botIds: [] });
  await h.idle();
  const legacy = message(id, "legacy");
  const pk = keys.messages(id);
  await h.ctx.docs.transact(pk, [
    { type: "put", sk: keys.message(legacy.id), data: legacy, condition: "absent" },
    { type: "put", sk: "inbox-pending#" + legacy.id, data: {}, condition: "absent" },
  ]);
  h.clock.time++;
  await recordMessage(h.ctx, message(id, "silent"), { touch: false });
  await h.idle();
  expect(await entry("service", id)).toMatchObject({ unread: 2 });
  expect(await getConversation(h.ctx, id)).toMatchObject({ lastMessageAt: legacy.createdAt, lastMessagePreview: "legacy" });
  expect((await h.ctx.docs.query(pk, { prefix: "inbox-pending#" })).items).toEqual([]);
});
