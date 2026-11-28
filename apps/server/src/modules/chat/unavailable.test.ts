import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, newId, type Message, type Viewer } from "@botyard/core";
import { getMessage, putMessage, UNAVAILABLE_PART } from "./store.ts";
import { startHarness, T0, type Harness } from "./test-helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

const TOTAL = 1001;
/** Oldest-first position of the oversized answer: on the second page of 100, newest first. */
const BROKEN_AT = TOTAL - 150;

type Stored = Message & { partsObject?: string };

async function setup() {
  h = await startHarness();
  const alice = await h.addUser("alice");
  const atlas = await h.addBot("Atlas");
  const id: string = (await h.call("POST", "conversations", { kind: "direct", botIds: [atlas.id] }, 201, alice)).id;
  const pk = keys.messages(id);
  let broken: Message | undefined;
  for (let n = 0; n < TOTAL; n++) {
    const assistant = n % 2 === 1;
    const message: Message = {
      id: newId("msg", T0 + 1000 + n), conversationId: id, role: assistant ? "assistant" : "user",
      author: assistant ? { type: "bot", botId: atlas.id } : { type: "user" },
      ...(assistant ? {} : { userId: "alice" }),
      parts: [{ type: "text", text: `message ${n}` }], meta: {}, createdAt: T0 + 1000 + n,
    };
    if (n === BROKEN_AT) {
      broken = { ...message, role: "assistant", author: { type: "bot", botId: atlas.id }, parts: [{ type: "text", text: "x".repeat(300 * 1024) }] };
      await putMessage(h.ctx, broken, { updated: true });
    } else {
      await h.ctx.docs.put(pk, keys.message(message.id), message);
    }
  }
  const doc = (await h.ctx.docs.get<Stored>(pk, keys.message(broken!.id)))!;
  expect(doc.data.partsObject).toBeTruthy();
  return { id, alice, broken: broken!, pk, partsObject: doc.data.partsObject!, version: doc.version };
}

/** Every page, newest first, as the web client walks them. */
async function walk(id: string, viewer: Viewer) {
  const pages: { items: Message[]; cursor?: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, undefined, 200, viewer);
    pages.push(page);
    cursor = page.cursor;
  } while (cursor);
  return pages;
}

describe("a listed answer whose offloaded content cannot be read", () => {
  it("is shown as unavailable while its page, its cursor and every older page still load", async () => {
    const { id, alice, broken, pk, partsObject, version } = await setup();
    await h!.ctx.objects.delete(partsObject);

    const pages = await walk(id, alice);
    const all = pages.flatMap((page) => page.items);
    expect(all).toHaveLength(TOTAL);
    expect(new Set(all.map((m) => m.id)).size).toBe(TOTAL);
    expect(pages[1]!.cursor).toBeTruthy();
    const shown = all.find((m) => m.id === broken.id)!;
    expect(pages[1]!.items.some((m) => m.id === broken.id)).toBe(true);
    // Only the truthful marker: no stale, empty or invented text in its place.
    expect(shown.parts).toEqual([{ type: UNAVAILABLE_PART, data: { reason: "missing" } }]);
    expect(shown).toMatchObject({ role: "assistant", author: broken.author, createdAt: broken.createdAt });
    expect(JSON.stringify(shown)).not.toContain("partsObject");

    // Reading wrote nothing back: the stored record and its version are as they were.
    const after = (await h!.ctx.docs.get<Stored>(pk, keys.message(broken.id)))!;
    expect(after.version).toBe(version);
    expect(after.data).toMatchObject({ parts: [], partsObject });
    expect(await h!.ctx.objects.get(partsObject)).toBeNull();

    // Paths that feed a model or write the message back still refuse to go on without the content.
    await expect(getMessage(h!.ctx, id, broken.id)).rejects.toThrow("The stored message content is missing.");
  });

  it("marks a read error as a failure that a retry of the same page recovers from", async () => {
    const { id, alice, broken } = await setup();
    const first = await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100`, undefined, 200, alice);
    const cursor = encodeURIComponent(first.cursor);

    const get = h!.ctx.objects.get.bind(h!.ctx.objects);
    const log = vi.spyOn(h!.ctx, "log");
    const spy = vi.spyOn(h!.ctx.objects, "get").mockImplementationOnce(() => Promise.reject(new Error("socket hang up at https://bucket.example/key?X-Amz-Signature=SECRET")));
    const failed = await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100&cursor=${cursor}`, undefined, 200, alice);
    // Logged by ids and reason only, never the store's own error text.
    expect(log).toHaveBeenCalledWith("chat", "stored message content is unavailable", { conversationId: id, messageId: broken.id, reason: "failed" });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/socket|SECRET|bucket/);
    expect(failed.items).toHaveLength(100);
    expect(failed.items.find((m: Message) => m.id === broken.id).parts).toEqual([{ type: UNAVAILABLE_PART, data: { reason: "failed" } }]);
    spy.mockImplementation(get);

    const retried = await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100&cursor=${cursor}`, undefined, 200, alice);
    expect(retried.cursor).toBe(failed.cursor);
    expect(retried.items.map((m: Message) => m.id)).toEqual(failed.items.map((m: Message) => m.id));
    expect(retried.items.find((m: Message) => m.id === broken.id).parts).toEqual(broken.parts);
  });

  it("calls content that no longer parses damaged, and changes nothing about who may read the chat", async () => {
    const { id, alice, broken, partsObject } = await setup();
    await h!.ctx.objects.put(partsObject, Buffer.from("{not json"));
    const all = (await walk(id, alice)).flatMap((page) => page.items);
    expect(all).toHaveLength(TOTAL);
    expect(all.find((m) => m.id === broken.id)!.parts).toEqual([{ type: UNAVAILABLE_PART, data: { reason: "damaged" } }]);
    // A direct chat stays its owner's: an admin still cannot list it, placeholder or not.
    const admin = await h!.addUser("boss", "admin");
    await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100`, undefined, 404, admin);
  });

  it("calls valid JSON that is not a list of typed parts damaged, and keeps part types it does not know", async () => {
    const { id, alice, broken, partsObject } = await setup();
    const first = await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100`, undefined, 200, alice);
    const page = async () => (await h!.call("GET", `conversations/${id}/messages?latest=1&limit=100&cursor=${encodeURIComponent(first.cursor)}`, undefined, 200, alice));
    // alice is a member: her history goes through member redaction, which reads every part's type.
    for (const stored of ["[null]", "[1]", '["text"]', "[[]]", "{}", '{"type":"text"}', "null", '"parts"', '[{"text":"no type"}]', '[{"type":5}]', '[{"type":"text","text":"ok"},null]']) {
      await h!.ctx.objects.put(partsObject, Buffer.from(stored));
      const shown = (await page()).items.find((m: Message) => m.id === broken.id);
      expect(shown.parts, stored).toEqual([{ type: UNAVAILABLE_PART, data: { reason: "damaged" } }]);
    }
    const future = [{ type: "data-from-a-newer-server", data: { anything: 1 } }, { type: "text", text: "still here" }];
    await h!.ctx.objects.put(partsObject, Buffer.from(JSON.stringify(future)));
    expect((await page()).items.find((m: Message) => m.id === broken.id).parts).toEqual(future);
  });
});
