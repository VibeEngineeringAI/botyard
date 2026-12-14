/** What reading a turn's context costs: few, large pages, and the checkpoint and pin index side by side. */
import { afterEach, expect, it, vi } from "vitest";
import { idTimePart, keys, type Checkpoint, type Conversation, type Message } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { context } from "./store.ts";

const T0 = 1_760_000_000_000;
let app: BotyardApp | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
});

const msgId = (n: number) => `msg_${idTimePart(T0 + n)}${String(n).padStart(16, "0")}`;
const conversation = (over: Partial<Conversation> = {}): Conversation =>
  ({ id: "conv_1", kind: "direct", botIds: [], memberIds: [], title: "", maxBotTurns: 3, createdAt: T0, updatedAt: T0, ...over }) as Conversation;

async function seed(count: number) {
  app = await createTestApp({ modules: [], now: () => T0 });
  for (let n = 0; n < count; n++) {
    const message: Message = { id: msgId(n), conversationId: "conv_1", author: { type: "user" }, role: "user", parts: [{ type: "text", text: `m${n}` }], meta: {}, createdAt: T0 + n, ...(n === 3 ? { pinned: true } : {}) };
    await app.ctx.docs.put(keys.messages("conv_1"), keys.message(message.id), message);
  }
  return app;
}

it("reads 300 messages in one page", async () => {
  const created = await seed(300);
  const query = vi.spyOn(created.ctx.docs, "query");
  const result = await context(created.ctx, conversation());
  expect(result.messages).toHaveLength(300);
  expect(query.mock.calls.filter(([, options]) => options?.prefix === "msg#")).toHaveLength(1);
});

it("reads the checkpoint and the pin index at the same time", async () => {
  const created = await seed(12);
  const checkpoint: Checkpoint = {
    id: "ckpt_1", conversationId: "conv_1", coversThrough: msgId(9), messagesCovered: 10, summary: "earlier", tokensBefore: 1, tokensAfter: 1,
    model: { provider: "p", model: "m" }, reason: "threshold", createdAt: T0,
  };
  await created.ctx.docs.put(keys.messages("conv_1"), keys.checkpoint("ckpt_1"), checkpoint);
  await created.ctx.docs.put(keys.messages("conv_1"), "compaction#pins", { ids: [msgId(3)] });
  const get = created.ctx.docs.get.bind(created.ctx.docs);
  const started: string[] = [];
  let open = 0;
  let overlapped = false;
  vi.spyOn(created.ctx.docs, "get").mockImplementation(async (pk, sk) => {
    if (sk === keys.checkpoint("ckpt_1") || sk === "compaction#pins") {
      started.push(sk);
      open++;
      if (open > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      open--;
    }
    return get(pk, sk);
  });
  const result = await context(created.ctx, conversation({ latestCheckpointId: "ckpt_1" }));
  expect(started.sort()).toEqual([keys.checkpoint("ckpt_1"), "compaction#pins"].sort());
  expect(overlapped).toBe(true);
  expect(result.checkpoint?.id).toBe("ckpt_1");
  expect(result.messages.map((m) => m.id)).toEqual([msgId(10), msgId(11)]);
  expect(result.pinned.map((m) => m.id)).toEqual([msgId(3)]);
});
