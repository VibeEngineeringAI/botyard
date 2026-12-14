/**
 * The steps before a turn's model call run side by side (engine.ts `prefetch`, `beginTurn`). Whatever
 * step fails, the turn fails cleanly: the request answers with an error, the conversation is free for
 * the next message, and every MCP connection the turn opened is closed exactly once.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { keys, MemoryDocumentStore, MemoryObjectStore, ModelPolicy, ModelProfile, type DocumentStore, type ModelRef } from "@botyard/core";
import { catalog } from "../models/catalog.ts";
import { directory } from "../models/directory.ts";
import { routingLog } from "../models/routing-log.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import type { LanguageModelV4 } from "./router.ts";
import { fakeCapabilities, scripted, startHarness, T0, type Harness } from "./test-helpers.ts";
import { turnState } from "./store.ts";

/** Every connection `connectMcp` hands out, and how often each was closed. */
const connections: { closed: number }[] = [];
/** `ignoreAbort`: a connection that completes even though the turn stopped waiting for it. */
const mcpControl = { fail: false, delayMs: 0, ignoreAbort: false };

vi.mock("./tools.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools.ts")>();
  return {
    ...actual,
    connectMcp: async (_ctx: unknown, _servers: unknown, options: { signal?: AbortSignal }) => {
      if (mcpControl.delayMs) await new Promise((resolve) => setTimeout(resolve, mcpControl.delayMs));
      if (mcpControl.fail) throw new Error("The MCP server could not be reached.");
      if (!mcpControl.ignoreAbort) options.signal?.throwIfAborted();
      const connection = { closed: 0 };
      connections.push(connection);
      return { tools: {}, notes: [], bindings: new Map<string, string>(), async close() { connection.closed++; } };
    },
  };
});

type Step = "bots" | "history" | "nextId" | "conversation" | "lock" | "mcp";
const STEPS: Step[] = ["bots", "history", "nextId", "conversation", "lock", "mcp"];

/** Which pre-model store call a request is, by what it reads or writes. */
function stepOf(op: string, pk: string, detail: { sk?: string; prefix?: string; limit?: number; reverse?: boolean }): Step | undefined {
  if (op === "query" && pk === keys.workspace && detail.prefix === keys.bot("")) return "bots";
  if (op === "query" && detail.prefix === "msg#" && detail.limit === 200) return "history";
  if (op === "query" && detail.prefix === "msg#" && detail.limit === 1 && detail.reverse) return "nextId";
  if (op === "get" && pk === keys.workspace && detail.sk?.startsWith("conv#")) return "conversation";
  if (op === "transact" && pk.startsWith("conv#")) return "lock";
  return undefined;
}

/** A store whose pre-model calls can be made to fail once, or to answer late. */
function faulty(inner: DocumentStore) {
  const plan = { fail: undefined as Step | undefined, delays: new Map<Step, number>(), armed: false };
  const hit = async (op: string, pk: string, detail: Parameters<typeof stepOf>[2]) => {
    if (!plan.armed) return;
    const step = stepOf(op, pk, detail);
    if (!step) return;
    const delay = plan.delays.get(step);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (plan.fail === step) {
      plan.fail = undefined;
      throw new Error(`Injected failure in ${step}.`);
    }
  };
  const store: DocumentStore = {
    get: async (pk, sk) => (await hit("get", pk, { sk }), inner.get(pk, sk)),
    put: (pk, sk, data, options) => inner.put(pk, sk, data, options),
    delete: (pk, sk, options) => inner.delete(pk, sk, options),
    query: async (pk, options = {}) => (await hit("query", pk, options), inner.query(pk, options)),
    transact: async (pk, ops) => (await hit("transact", pk, {}), inner.transact(pk, ops)),
    ping: () => inner.ping(),
    close: () => inner.close(),
  } as DocumentStore;
  return { store, plan };
}

let h: Harness | undefined;
afterEach(async () => {
  mcpControl.fail = false;
  mcpControl.delayMs = 0;
  mcpControl.ignoreAbort = false;
  connections.length = 0;
  await h?.close();
  h = undefined;
});

async function setup(inner: DocumentStore) {
  const clock = { time: T0 };
  const model = scripted([{ text: "done" }]);
  h = await startHarness({ resolveModel: (_p: unknown, ref: ModelRef) => (ref.model === "m" ? model : undefined) as LanguageModelV4 | undefined }, {}, {
    ctx: { docs: inner, objects: new MemoryObjectStore({ now: () => clock.time }) },
    clock,
  } as unknown as Harness);
  await h.addProvider({ id: "prv_demo", kind: "mock", name: "Demo" });
  await h.addProvider({ id: "self", kind: "openai-compatible" });
  const profile = ModelProfile.parse({ id: "p", label: "Local", provider: "self", model: "m", tier: "medium", createdAt: 1, updatedAt: 1 });
  await h.ctx.docs.put(keys.workspace, keys.modelProfile("p"), profile);
  await h.ctx.docs.put(keys.workspace, keys.modelPolicy("pol"), ModelPolicy.parse({
    id: "pol", name: "P", complexity: { judge: "off" }, compaction: { enabled: false }, tasks: { chat: { standard: ["p"] } }, createdAt: 1, updatedAt: 1,
  }));
  h.ctx.services.models = directory(h.ctx, catalog(h.ctx), routingLog(h.ctx).record);
  h.ctx.services.capabilities = fakeCapabilities([], [{ itemId: "docs-mcp", name: "Docs", spec: { transport: "http", url: "https://mcp.example.test/mcp", headers: {} } } as never]);
  const bot = await h.addBot("Echo", { routing: { primary: profile, fallbacks: [] }, modelPolicyId: "pol" });
  const { id } = await h.call("POST", "conversations", { kind: "direct", botIds: [bot.id], title: "Chat" }, 201);
  return { harness: h, id };
}

describe("a turn's setup", () => {
  it("fails cleanly and closes its MCP connection when connecting is the step that fails", async () => {
    const { store } = faulty(new MemoryDocumentStore({ now: () => T0 }));
    const { harness, id } = await setup(store);
    mcpControl.fail = true;
    const failed = await harness.send(id, "hello");
    expect(failed.status).toBe(500);
    await harness.idle();
    expect(await turnState(harness.ctx, id)).toEqual({ active: false });
    mcpControl.fail = false;
    const ok = await harness.send(id, "again");
    expect(ok.status).toBe(200);
    await ok.text();
    await harness.idle();
    expect(connections.map((c) => c.closed)).toEqual([1]);
  });

  it("closes a connection that finished opening after another step already failed", async () => {
    const { store, plan } = faulty(new MemoryDocumentStore({ now: () => T0 }));
    const { harness, id } = await setup(store);
    mcpControl.delayMs = 30;
    mcpControl.ignoreAbort = true;
    plan.armed = true;
    plan.fail = "history";
    const failed = await harness.send(id, "hello");
    expect(failed.status).toBe(500);
    await harness.idle();
    // The connection was being made when the history read failed: the turn waited for it and closed it.
    expect(connections.map((c) => c.closed)).toEqual([1]);
    expect(await turnState(harness.ctx, id)).toEqual({ active: false });
  });
});

const SETUP = "BOTYARD_CHAT_TURN_SETUP";
const setupParams = simulationParams(SETUP, { runs: 6, steps: 6 });

it("whatever pre-model step fails or answers late, the turn fails cleanly and every MCP connection closes once", async () => {
  await forEachSeed(SETUP, setupParams, async (_seed, random) => {
    const { store, plan } = faulty(new MemoryDocumentStore({ now: () => T0 }));
    const { harness, id } = await setup(store);
    try {
      for (let step = 0; step < setupParams.steps; step++) {
        plan.delays = new Map(STEPS.filter(() => random() < 0.3).map((s) => [s, 1 + pickInt(random, 15)]));
        const failing = random() < 0.7 ? pickOne(random, STEPS) : undefined;
        plan.fail = failing === "mcp" ? undefined : failing;
        mcpControl.fail = failing === "mcp";
        mcpControl.delayMs = plan.delays.get("mcp") ?? 0;
        mcpControl.ignoreAbort = random() < 0.5;
        plan.armed = true;
        const response = await harness.send(id, `message ${step}`);
        const body = await response.text();
        plan.armed = false;
        mcpControl.fail = false;
        await harness.idle();
        // A failed step fails the request, or costs only what it was for (the complexity read: the assessment).
        if (failing) expect([200, 500], body).toContain(response.status);
        else expect(response.status, body).toBe(200);
        expect(await turnState(harness.ctx, id)).toEqual({ active: false });
        expect(connections.every((c) => c.closed === 1), JSON.stringify(connections)).toBe(true);
      }
      // The conversation still answers.
      const last = await harness.send(id, "still there?");
      expect(last.status).toBe(200);
      await last.text();
      await harness.idle();
      expect(connections.every((c) => c.closed === 1)).toBe(true);
    } finally {
      await harness.close();
      h = undefined;
      connections.length = 0;
    }
  });
});
