// McpClientCache: sliding expiry, failure backoff, invalidation (install events and the marketplace revision),
// cached stdio tool lists, and a seeded simulation of all of it with concurrent turns.
import { expect, it } from "vitest";
import type { ToolSet } from "ai";
import { createEventBus } from "../../app.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { McpClientCache, McpServerBackingOff, type CachedMcpClient, type CachedToolList } from "./toolservers.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function fakeClient(label: string) {
  const state = { closed: false };
  const client: CachedMcpClient & { state: typeof state } = {
    state,
    async tools(): Promise<ToolSet> {
      return { [label]: { description: label } as unknown as ToolSet[string] };
    },
    async close() {
      state.closed = true;
    },
  };
  return client;
}

const target = (itemId: string, scope = "bot_a") => ({ itemId, url: `https://${itemId}.example.test/mcp`, headers: { authorization: "Bearer t" }, scope });

it("keeps a client while it is used, and closes it only after it sat idle for the TTL", async () => {
  let clock = 0;
  const cache = new McpClientCache({ now: () => clock, ttlMs: 600_000, pruneIntervalMs: 0 });
  let connects = 0;
  const connect = async () => fakeClient(`c${++connects}`);
  const first = await cache.acquire(target("weather"), connect);
  await first.release();
  // Every use within the TTL slides it on: 50 minutes of a chat every 9 minutes reuse one client.
  for (let minute = 9; minute <= 54; minute += 9) {
    clock = minute * 60_000;
    const lease = await cache.acquire(target("weather"), connect);
    expect(lease.client).toBe(first.client);
    await lease.release();
  }
  expect(connects).toBe(1);
  clock += 600_000;
  await cache.prune();
  expect((first.client as ReturnType<typeof fakeClient>).state.closed).toBe(true);
  expect(cache.size).toBe(0);
  await cache.close();
});

it("replaces a busy client once it reaches its maximum age, closing the old one when its last turn ends", async () => {
  let clock = 0;
  const cache = new McpClientCache({ now: () => clock, ttlMs: 600_000, maxAgeMs: 3_600_000, pruneIntervalMs: 0 });
  let connects = 0;
  const connect = async () => fakeClient(`c${++connects}`);
  const held = await cache.acquire(target("weather"), connect);
  clock = 3_600_000;
  const next = await cache.acquire(target("weather"), connect);
  expect(next.client).not.toBe(held.client);
  expect((held.client as ReturnType<typeof fakeClient>).state.closed).toBe(false);
  await held.release();
  expect((held.client as ReturnType<typeof fakeClient>).state.closed).toBe(true);
  await next.release();
  await cache.close();
});

it("backs off a failing server, doubling up to the maximum, and clears it on success, an install change or a new revision", async () => {
  let clock = 0;
  const events = createEventBus();
  const cache = new McpClientCache({ now: () => clock, events, backoffMs: 15_000, maxBackoffMs: 60_000, pruneIntervalMs: 0 });
  let fail = true;
  let connects = 0;
  const connect = async () => {
    connects++;
    if (fail) throw new Error("refused");
    return fakeClient("ok");
  };
  const waits: number[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const failedAt = clock;
    await expect(cache.acquire(target("weather"), connect)).rejects.toThrow("refused");
    const backingOff = cache.acquire(target("weather"), connect);
    await expect(backingOff).rejects.toBeInstanceOf(McpServerBackingOff);
    const { retryAt } = (await backingOff.catch((error: McpServerBackingOff) => error)) as McpServerBackingOff;
    waits.push(retryAt - failedAt);
    clock = retryAt - 1;
    await expect(cache.acquire(target("weather"), connect)).rejects.toBeInstanceOf(McpServerBackingOff);
    clock = retryAt;
  }
  expect(waits).toEqual([15_000, 30_000, 60_000, 60_000]);
  expect(connects).toBe(4);
  // Another bot's (another key's) connection is not held back.
  fail = false;
  (await cache.acquire(target("weather", "bot_b"), connect)).release();

  // An install change for the item clears its backoff at once.
  fail = true;
  await expect(cache.acquire(target("weather"), connect)).rejects.toThrow("refused");
  events.publish({ type: "install.changed", itemId: "weather" });
  await expect(cache.acquire(target("weather"), connect)).rejects.toThrow("refused");
  // So does a new marketplace revision (an install changed in another process).
  cache.observeRevision("1");
  await expect(cache.acquire(target("weather"), connect)).rejects.toBeInstanceOf(McpServerBackingOff);
  cache.observeRevision("2");
  fail = false;
  const recovered = await cache.acquire(target("weather"), connect);
  await recovered.release();
  // A success forgets the failures: the next one waits the first backoff again.
  await recovered.invalidate();
  fail = true;
  const failedAt = clock;
  await expect(cache.acquire(target("weather"), connect)).rejects.toThrow("refused");
  expect(cache.backingOff(JSON.stringify("unused"))).toBeNull();
  const wait = (await cache.acquire(target("weather"), connect).catch((error: McpServerBackingOff) => error)) as McpServerBackingOff;
  expect(wait.retryAt - failedAt).toBe(15_000);
  await cache.close();
});

it("drops every client when the marketplace revision moves, but not on the first one seen", async () => {
  const cache = new McpClientCache({ pruneIntervalMs: 0 });
  let connects = 0;
  const connect = async () => fakeClient(`c${++connects}`);
  cache.observeRevision("7");
  const a = await cache.acquire(target("a"), connect);
  await a.release();
  cache.observeRevision("7");
  expect((await cache.acquire(target("a"), connect)).client).toBe(a.client);
  cache.observeRevision("8");
  await flush();
  expect((a.client as ReturnType<typeof fakeClient>).state.closed).toBe(false); // still held by the second lease
  const b = await cache.acquire(target("a"), connect);
  expect(b.client).not.toBe(a.client);
  expect(connects).toBe(2);
  await cache.close();
  expect((a.client as ReturnType<typeof fakeClient>).state.closed).toBe(true);
});

it("evicts a client whose session failed without closing it under the turns that hold it", async () => {
  const cache = new McpClientCache({ pruneIntervalMs: 0 });
  let connects = 0;
  const connect = async () => fakeClient(`c${++connects}`);
  const one = await cache.acquire(target("a"), connect);
  const two = await cache.acquire(target("a"), connect);
  one.evict();
  const fresh = await cache.acquire(target("a"), connect);
  expect(fresh.client).not.toBe(one.client);
  await one.release();
  expect((one.client as ReturnType<typeof fakeClient>).state.closed).toBe(false);
  await two.release();
  expect((one.client as ReturnType<typeof fakeClient>).state.closed).toBe(true);
  await fresh.release();
  await cache.close();
});

it("remembers tool lists until they sit idle for the TTL, an install change, a new revision, or an invalidation they raced", async () => {
  let clock = 0;
  const events = createEventBus();
  const cache = new McpClientCache({ now: () => clock, events, ttlMs: 1_000, pruneIntervalMs: 0 });
  const list: CachedToolList = { tools: {}, payloads: new Map([["get", "payload"]]) };
  cache.rememberTools("k1", "item-1", list);
  cache.rememberTools("k2", "item-2", list);
  expect(cache.listedTools("k1")).toBe(list);
  clock = 900;
  expect(cache.listedTools("k1")).toBe(list); // touched: idle from 900
  clock = 1_800;
  expect(cache.listedTools("k1")).toBe(list);
  expect(cache.listedTools("k2")).toBeUndefined();
  events.publish({ type: "install.changed", itemId: "item-1" });
  expect(cache.listedTools("k1")).toBeUndefined();
  cache.rememberTools("k1", "item-1", list);
  cache.observeRevision("1");
  cache.observeRevision("2");
  expect(cache.listedTools("k1")).toBeUndefined();
  // A list read before an invalidation is not kept: it may be from before the change.
  const epoch = cache.epoch;
  events.publish({ type: "install.changed", itemId: "unrelated" });
  cache.rememberTools("k1", "item-1", list, epoch);
  expect(cache.listedTools("k1")).toBeUndefined();
  cache.rememberTools("k1", "item-1", list, cache.epoch);
  expect(cache.listedTools("k1")).toBe(list);
  cache.forgetTools("k1");
  expect(cache.listedTools("k1")).toBeUndefined();
  // Failures recorded for stdio servers keep their note.
  cache.recordFailure("k3", "item-3", "The X tools are not available right now.");
  expect(cache.backingOff("k3")).toEqual({ retryAt: clock + 15_000, note: "The X tools are not available right now." });
  cache.recordSuccess("k3");
  expect(cache.backingOff("k3")).toBeNull();
  await cache.close();
});

// Random turns for three bots (two sharing nothing) on two servers whose connections succeed, fail or hang,
// with install changes, revision bumps, time passing and leases held across steps. Invariants: a turn never
// gets a client connected before the last invalidation it could see, nor another key's client, nor one held
// past its idle TTL or maximum age; a failed server is not reconnected before its backoff and never refused
// once the maximum backoff passed; a turn whose connection hangs is answered as soon as it gives up; no client
// is closed while a turn holds it, and every client is closed in the end.
// BOTYARD_MCP_CACHE_SEED, BOTYARD_MCP_CACHE_RUNS and BOTYARD_MCP_CACHE_STEPS replay or widen it.
const cacheSim = simulationParams("BOTYARD_MCP_CACHE", { runs: 40, steps: 80 });
it("keeps clients fresh, isolated, backed off and closed under random turns, faults and install changes", async () => {
  const BACKOFF = 15_000;
  const MAX_BACKOFF = 120_000;
  const TTL = 600_000;
  const MAX_AGE = 3_600_000;
  await forEachSeed("BOTYARD_MCP_CACHE", cacheSim, async (_seed, random) => {
    let clock = 0;
    const events = createEventBus();
    const cache = new McpClientCache({ now: () => clock, events, ttlMs: TTL, maxAgeMs: MAX_AGE, backoffMs: BACKOFF, maxBackoffMs: MAX_BACKOFF, maxEntries: 16, pruneIntervalMs: 0 });
    const bots = ["bot_a", "bot_b", "bot_c"];
    const items = ["one", "two"];
    const headersOf = (bot: string) => ({ authorization: `Bearer ${bot === "bot_c" ? "bot_a" : bot}-secret` });
    const keyOf = (bot: string, item: string) => `${bot}/${item}`;
    const itemEpoch = new Map(items.map((item) => [item, 0]));
    let revision = 0;
    cache.observeRevision("0");
    const epochOf = (item: string) => `${itemEpoch.get(item)}:${revision}`;
    type Client = CachedMcpClient & { id: number; key: string; epoch: string; createdAt: number; closed: boolean; holders: number; touched: number };
    const clients: Client[] = [];
    const hung: { key: string; settle: (ok: boolean) => void }[] = [];
    const failedAt = new Map<string, number>();
    const held: { key: string; lease: Awaited<ReturnType<McpClientCache<Client>["acquire"]>> }[] = [];
    const log: string[] = [];
    const where = () => log.slice(-12).join(", ");

    const makeClient = (key: string, epoch: string, createdAt: number): Client => {
      const client: Client = {
        id: clients.length, key, epoch, createdAt, closed: false, holders: 0, touched: clock,
        async tools() { return { [`tool_${key}`]: { description: key } as unknown as ToolSet[string] }; },
        async close() { client.closed = true; },
      };
      clients.push(client);
      return client;
    };
    const typed = cache as unknown as McpClientCache<Client>;

    const turn = async (bot: string, item: string) => {
      const key = keyOf(bot, item);
      const mode = pickOne(random, ["ok", "ok", "ok", "fail", "hang"] as const);
      const controller = new AbortController();
      const epoch = epochOf(item);
      const startedAt = clock;
      let connected = false;
      const connect = (): Promise<Client> => {
        connected = true;
        const last = failedAt.get(key);
        if (last !== undefined) expect(clock - last, `${key} reconnected before its backoff; ${where()}`).toBeGreaterThanOrEqual(BACKOFF);
        if (mode === "ok") return Promise.resolve(makeClient(key, epoch, startedAt));
        if (mode === "fail") {
          failedAt.set(key, clock);
          return Promise.reject(new Error("refused"));
        }
        return new Promise<Client>((resolve, reject) => {
          hung.push({
            key,
            settle: (ok) => {
              if (ok) resolve(makeClient(key, epoch, startedAt));
              else {
                // Only a failure of the server as currently installed counts against it.
                if (epochOf(item) === epoch) failedAt.set(key, clock);
                reject(new Error("timed out"));
              }
            },
          });
        });
      };
      const pending = typed.acquire({ itemId: item, url: `https://${item}.example.test/mcp`, headers: headersOf(bot), scope: bot }, connect, controller.signal);
      pending.catch(() => {});
      const status = await Promise.race([pending.then(() => "ok", (error) => error), flush().then(() => "waiting")]);
      if (status === "waiting") {
        // The turn's budget runs out: it must be answered at once, without its tools.
        controller.abort(new DOMException("Budget spent.", "AbortError"));
        const late = await Promise.race([pending.then(() => "ok", () => "rejected"), flush().then(() => "still waiting")]);
        expect(late, `a turn kept waiting after its budget; ${where()}`).toBe("rejected");
        log.push(`${key}:gave-up`);
        return;
      }
      if (status instanceof McpServerBackingOff) {
        const last = failedAt.get(key);
        expect(last, `${key} backed off with no failure since its last reset; ${where()}`).toBeDefined();
        expect(clock - last!, `${key} still refused after the maximum backoff; ${where()}`).toBeLessThan(MAX_BACKOFF);
        log.push(`${key}:backoff`);
        return;
      }
      if (status !== "ok") {
        // Its own connection failed, or one it joined.
        expect(String(status), where()).toMatch(/refused|timed out/);
        log.push(`${key}:failed`);
        return;
      }
      const lease = await pending;
      if (connected) failedAt.delete(key);
      const client = lease.client;
      expect(client.key, `a turn got another key's client; ${where()}`).toBe(key);
      expect(Object.keys(lease.tools), where()).toEqual([`tool_${key}`]);
      expect(client.epoch, `${key} got a client connected before an install change it could see; ${where()}`).toBe(epochOf(item));
      expect(client.closed, `${key} got a closed client; ${where()}`).toBe(false);
      expect(clock - client.createdAt, `${key} got a client past its maximum age; ${where()}`).toBeLessThan(MAX_AGE);
      if (!connected && client.holders === 0) {
        expect(clock - client.touched, `${key} reused a client idle past its TTL; ${where()}`).toBeLessThan(TTL);
      }
      client.holders++;
      client.touched = clock;
      log.push(`${key}:got#${client.id}`);
      if (random() < 0.5) held.push({ key, lease });
      else {
        client.holders--;
        client.touched = clock;
        await lease.release();
      }
    };

    for (let step = 0; step < cacheSim.steps; step++) {
      const pick = random();
      if (pick < 0.4) {
        // One to three turns at once, for the same or different bots and servers.
        const count = 1 + pickInt(random, 3);
        await Promise.all(Array.from({ length: count }, () => turn(pickOne(random, bots), pickOne(random, items))));
      } else if (pick < 0.5) {
        const item = pickOne(random, items);
        itemEpoch.set(item, itemEpoch.get(item)! + 1);
        for (const bot of bots) failedAt.delete(keyOf(bot, item));
        events.publish({ type: "install.changed", itemId: item });
        log.push(`install:${item}`);
      } else if (pick < 0.57) {
        revision++;
        failedAt.clear();
        cache.observeRevision(String(revision));
        log.push(`revision:${revision}`);
      } else if (pick < 0.75) {
        const ms = pickOne(random, [1_000, 14_999, 15_000, 60_000, 200_000, 600_000]);
        clock += ms;
        log.push(`+${ms}`);
      } else if (pick < 0.87 && hung.length) {
        const { key, settle } = hung.splice(pickInt(random, hung.length), 1)[0]!;
        const ok = random() < 0.5;
        settle(ok);
        await flush();
        log.push(`${key}:settled-${ok ? "ok" : "fail"}`);
      } else if (held.length) {
        const { key, lease } = held.splice(pickInt(random, held.length), 1)[0]!;
        expect(lease.client.closed, `a client was closed while a turn held it; ${where()}`).toBe(false);
        lease.client.holders--;
        lease.client.touched = clock;
        await lease.release();
        log.push(`${key}:released`);
      }
      for (const { lease } of held) expect(lease.client.closed, `a client was closed while a turn held it; ${where()}`).toBe(false);
      // Pruning closes idle clients; one still connecting is closed once it connects, so this does not wait for it.
      if (random() < 0.1) {
        void cache.prune();
        await flush();
      }
    }

    for (const { lease } of held.splice(0)) await lease.release();
    for (const { settle } of hung.splice(0)) settle(random() < 0.5);
    await flush();
    await cache.close();
    await flush();
    expect(clients.filter((client) => !client.closed).map((client) => client.id), `clients left open; ${where()}`).toEqual([]);
  });
});
