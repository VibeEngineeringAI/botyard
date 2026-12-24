/**
 * Usage counts wait a short window and are written together (`usageFlushMs`). A shutdown writes what
 * waits; a crash loses nothing, because the call's decision was stored first and the periodic check
 * counts what the totals miss.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { idTimePart, keys, MemoryDocumentStore, type DocumentStore, type RoutingDecision } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { usageFlushMs, usageStore } from "./usage.ts";

const DAY = 86_400_000;
const START = Date.UTC(2026, 10, 25, 13, 30);
const MONTH = "2026-11";
const apps: BotyardApp[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
});

async function app(docs: DocumentStore, env: Record<string, string> = {}) {
  const created = await createTestApp({ modules: [], now: () => START, docs: docs as MemoryDocumentStore, config: { env } });
  apps.push(created);
  return created;
}

let serial = 0;
function decision(over: Partial<RoutingDecision> = {}): RoutingDecision {
  const chosen = { provider: "prv_x", model: "m" };
  return {
    id: `dec_${idTimePart(START)}${String(++serial).padStart(16, "0")}`,
    at: START,
    task: "chat",
    botId: "b_atlas",
    conversationId: "conv_1",
    userId: "usr_ana",
    chosen,
    attempts: [{ ...chosen, ok: true }],
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.001,
    costEstimated: false,
    ...over,
  };
}

/** Stores a decision where the periodic check looks for it, as the routing log does before counting. */
async function store(docs: DocumentStore, d: RoutingDecision) {
  await docs.put(keys.routingDay(new Date(START).toISOString().slice(0, 10)), keys.routingDecision(d.id), d, { expiresAt: START + 30 * DAY });
}

function counting(inner: DocumentStore) {
  const transacts: string[] = [];
  const docs = { ...inner, get: inner.get.bind(inner), put: inner.put.bind(inner), delete: inner.delete.bind(inner), query: inner.query.bind(inner), ping: inner.ping.bind(inner), close: async () => undefined,
    transact: (pk: string, ops: Parameters<DocumentStore["transact"]>[1]) => (transacts.push(pk), inner.transact(pk, ops)) } as DocumentStore;
  return { docs, transacts };
}

const requestsOf = async (docs: DocumentStore, botId = "b_atlas") =>
  (await docs.get<{ total: { requests?: number; costNano?: number } }>(keys.usageMonth(MONTH), keys.usageBot(botId)))?.data.total ?? {};

describe("the usage flush window", () => {
  it("defaults to writing at once on the in-memory store and to a short window elsewhere", () => {
    expect(usageFlushMs({ config: { env: {}, documents: "memory" } } as never)).toBe(0);
    expect(usageFlushMs({ config: { env: {}, documents: "dynamodb" } } as never)).toBe(500);
    expect(usageFlushMs({ config: { env: { BOTYARD_USAGE_FLUSH_MS: "800" }, documents: "memory" } } as never)).toBe(800);
    expect(usageFlushMs({ config: { env: { BOTYARD_USAGE_FLUSH_MS: "-1" }, documents: "local" } } as never)).toBe(500);
  });

  it("writes the calls of one window in one transaction", async () => {
    const { docs, transacts } = counting(new MemoryDocumentStore({ now: () => START }));
    const created = await app(docs);
    const usage = usageStore(created.ctx, 30, { flushMs: 40 });
    const counted = Promise.all([decision(), decision(), decision()].map((d) => usage.count(d)));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const late = usage.count(decision());
    expect(transacts).toEqual([]);
    expect(await counted).toEqual([true, true, true]);
    expect(await late).toBe(true);
    expect(transacts.filter((pk) => pk === keys.usageMonth(MONTH))).toHaveLength(1);
    expect(await requestsOf(docs)).toMatchObject({ requests: 4, costNano: 4_000_000 });
  });

  it("writes what waits when the server shuts down", async () => {
    const inner = new MemoryDocumentStore({ now: () => START });
    const created = await app(counting(inner).docs);
    const usage = usageStore(created.ctx, 30, { flushMs: 60_000 });
    const counted = usage.count(decision());
    await created.close();
    expect(await counted).toBe(true);
    expect(await requestsOf(inner)).toMatchObject({ requests: 1 });
  });

  it("loses nothing when the process dies with counts waiting: the check counts the stored calls", async () => {
    const inner = new MemoryDocumentStore({ now: () => START });
    const dying = await app(inner);
    const lost = usageStore(dying.ctx, 30, { flushMs: 60_000 });
    const calls = [decision(), decision()];
    for (const d of calls) await store(inner, d);
    void calls.map((d) => lost.count(d).catch(() => undefined));
    // The process is gone: nothing it queued is written. Another process's check finds the calls.
    const other = usageStore((await app(inner)).ctx, 30, { flushMs: 0 });
    expect(await other.check(Math.floor(START / DAY), Math.floor(START / DAY))).toBe(2);
    expect(await requestsOf(inner)).toMatchObject({ requests: 2 });
  });
});

const USAGE = "BOTYARD_CHAT_USAGE";
const usageParams = simulationParams(USAGE, { runs: 8, steps: 30 });

it("totals equal the stored calls exactly, whatever the window, failures and crashes", async () => {
  await forEachSeed(USAGE, usageParams, async (_seed, random) => {
    const inner = new MemoryDocumentStore({ now: () => START });
    const failing = { next: false };
    const docs = {
      get: inner.get.bind(inner), put: inner.put.bind(inner), delete: inner.delete.bind(inner), query: inner.query.bind(inner), ping: inner.ping.bind(inner), close: async () => undefined,
      transact: async (pk: string, ops: Parameters<DocumentStore["transact"]>[1]) => {
        if (failing.next && pk.startsWith("usage#")) {
          failing.next = false;
          throw new Error("Injected usage write failure.");
        }
        return inner.transact(pk, ops);
      },
    } as DocumentStore;
    const processes = await Promise.all([0, 1].map(async () => usageStore((await app(docs)).ctx, 30, { flushMs: pickOne(random, [0, 1, 5, 15]) })));
    const stored: RoutingDecision[] = [];
    const pending: Promise<unknown>[] = [];
    for (let step = 0; step < usageParams.steps; step++) {
      const action = pickInt(random, 10);
      if (action < 6) {
        const d = decision({ botId: pickOne(random, ["b_atlas", "b_juno"]), userId: pickOne(random, ["usr_ana", "usr_bo"]) });
        await store(inner, d);
        stored.push(d);
        const target = processes[pickInt(random, processes.length)]!;
        pending.push(target.count(d).catch(() => undefined));
        // The same call offered again (a retry or the check) is never counted twice.
        if (random() < 0.2) pending.push(processes[pickInt(random, processes.length)]!.count(d).catch(() => undefined));
      } else if (action < 8) {
        failing.next = true;
      } else if (action < 9) {
        // A crash: this process's waiting counts are never written; a new process takes its place.
        processes[pickInt(random, processes.length)] = usageStore((await app(docs)).ctx, 30, { flushMs: pickOne(random, [0, 5]) });
      } else {
        await new Promise((resolve) => setTimeout(resolve, pickInt(random, 8)));
      }
    }
    failing.next = false;
    for (const p of processes) await p.flushAll();
    await Promise.race([Promise.allSettled(pending), new Promise((resolve) => setTimeout(resolve, 100))]);
    await processes[0]!.check(Math.floor(START / DAY), Math.floor(START / DAY));
    const [atlas, juno] = await Promise.all([requestsOf(inner, "b_atlas"), requestsOf(inner, "b_juno")]);
    expect((atlas.requests ?? 0) + (juno.requests ?? 0)).toBe(stored.length);
    expect((atlas.costNano ?? 0) + (juno.costNano ?? 0)).toBe(stored.length * 1_000_000);
    const markers = await inner.query(keys.usageMonth(MONTH), { prefix: keys.usageCounted("25", ""), limit: 1000 });
    expect(markers.items).toHaveLength(stored.length);
  });
});
