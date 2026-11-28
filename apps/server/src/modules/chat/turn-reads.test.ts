/**
 * Store requests for one turn (P10): the conversation's messages are read for the model once,
 * and the turn's own writes do not make it read them, or its stop request, again.
 */
import { afterEach, describe, expect, it } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, ModelPolicy, ModelProfile, type DocumentStore, type ModelRef, type QueryOptions } from "@botyard/core";
import { catalog } from "../models/catalog.ts";
import { directory } from "../models/directory.ts";
import { routingLog } from "../models/routing-log.ts";
import type { LanguageModelV4 } from "./router.ts";
import { readChunks, scripted, startHarness, streamedText, T0, type Harness } from "./test-helpers.ts";

type Call = { op: string; pk: string; sk?: string; prefix?: string; limit?: number };

function counting(inner: DocumentStore) {
  const calls: Call[] = [];
  const store: DocumentStore = {
    get: (pk, sk) => (calls.push({ op: "get", pk, sk }), inner.get(pk, sk)),
    put: (pk, sk, data, options) => (calls.push({ op: "put", pk, sk }), inner.put(pk, sk, data, options)),
    delete: (pk, sk, options) => (calls.push({ op: "delete", pk, sk }), inner.delete(pk, sk, options)),
    query: (pk, options: QueryOptions = {}) => (calls.push({ op: "query", pk, ...(options.prefix ? { prefix: options.prefix } : {}), limit: options.limit ?? 100 }), inner.query(pk, options)),
    transact: (pk, ops) => (calls.push({ op: "transact", pk }), inner.transact(pk, ops)),
    ping: () => inner.ping(),
    close: () => inner.close(),
  } as DocumentStore;
  return { store, calls };
}

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("one turn's store requests", () => {
  it.each([
    ["direct, complexity on", true],
    ["direct, no policy", false],
  ])("%s: messages are read once for the model", async (_name, withPolicy) => {
    const clock = { time: T0 };
    const { store, calls } = counting(new MemoryDocumentStore({ now: () => clock.time }));
    const model = scripted([{ text: "done" }]);
    h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "m" ? model : undefined) as LanguageModelV4 | undefined }, {}, {
      ctx: { docs: store, objects: new MemoryObjectStore({ now: () => clock.time }) },
      clock,
    } as unknown as Harness);
    await h.addProvider({ id: "self", kind: "openai-compatible" });
    const profile = ModelProfile.parse({ id: "p", label: "Local", provider: "self", model: "m", tier: "medium", createdAt: 1, updatedAt: 1 });
    if (withPolicy) {
      // Complexity is assessed from the newest messages, and compaction is off: the plain newest-200 history.
      await h.ctx.docs.put(keys.workspace, keys.modelProfile("p"), profile);
      await h.ctx.docs.put(keys.workspace, keys.modelPolicy("pol"), ModelPolicy.parse({
        id: "pol", name: "P", complexity: { judge: "off" }, compaction: { enabled: false }, tasks: { chat: { standard: ["p"] } }, createdAt: 1, updatedAt: 1,
      }));
      h.ctx.services.models = directory(h.ctx, catalog(h.ctx), routingLog(h.ctx).record);
    }
    const bot = await h.addBot("Echo", { routing: { primary: profile, fallbacks: [] }, ...(withPolicy ? { modelPolicyId: "pol" } : {}) });
    const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id] }, 201);
    await readChunks(await h.send(id, "warm up"));
    await h.idle();

    const from = calls.length;
    const chunks = await readChunks(await h.send(id, "hi"));
    expect(streamedText(chunks), JSON.stringify(chunks)).toBe("done");
    await h.idle();
    const turn = calls.slice(from).filter((c) => c.pk === keys.messages(id));
    const reads = (prefix: string) => turn.filter((c) => c.op === "query" && c.prefix === prefix);
    // Pending approvals (the newest 5) and the model's history; ids are ordered with limit-1 queries.
    expect(reads("msg#").filter((c) => c.limit !== 1).map((c) => c.limit)).toEqual([5, 200]);
    // Before the message, at a step's end, when the turn ends, and after the lock is released.
    expect(reads("waiting#")).toHaveLength(4);
    // The turn's own messages are new: written without reading them first, and storing one is not a stop request.
    // The one read left per message is the inbox's pending marker: another process may already have delivered
    // the message, and the marker is in another partition than the receipt, so no transaction can replace it.
    const gets = turn.filter((c) => c.op === "get");
    expect(gets.map((c) => c.sk!.replace(/msg_\w+$/, "<id>")), JSON.stringify(turn, null, 1)).toEqual(["inbox-pending#<id>", "inbox-pending#<id>"]);
  });
});
