// What `forBot` reads on each call: the install records only when the marketplace revision moved, each
// snapshot once, the bot and the people behind it at most every `revalidateMs`, a tool server's address at
// most every 30 s; and a seeded simulation checking that a second process converges on what the first sees.
import { afterEach, expect, it } from "vitest";
import { MemoryDocumentStore, MemoryObjectStore, keys, type Bot, type DocumentStore, type ObjectStore } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { authoredInstall, authoredPublishOps } from "./authored.ts";
import { createMarketplaceModule, type MarketplaceOptions } from "./index.ts";

const T0 = 1_760_000_000_000;
const REGISTRY = "https://registry.example.com/items.json";
const SKILL = "bot-skill-00000000000000000000000001";
const opened: BotyardApp[] = [];
afterEach(async () => {
  while (opened.length) await opened.pop()!.close();
});

/** Every call to a store, as `method key`. */
function counted<T extends object>(target: T, calls: string[]): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(`${String(property)} ${typeof args[0] === "string" ? args[0] : ""} ${typeof args[1] === "string" ? args[1] : JSON.stringify(args[1] ?? "")}`.trim());
        return value.apply(object, args);
      };
    },
  });
}

const bot = (id: string, createdBy = "boss") => ({
  id, name: id, role: "", instructions: "", color: "#112233", glyph: "circle", createdBy,
  routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
  computer: { enabled: true, autoStart: false, memoryMiB: 256, distro: "alpine", network: true },
  canMessage: "all", requireApprovalFor: [], createdAt: T0, updatedAt: T0,
});

async function harness(options: MarketplaceOptions & { clock?: { now: number }; docs?: MemoryDocumentStore; objects?: MemoryObjectStore; registries?: string } = {}) {
  const clock = options.clock ?? { now: T0 };
  const now = () => clock.now;
  const store = options.docs ?? new MemoryDocumentStore({ now });
  const blobs = options.objects ?? new MemoryObjectStore({ now });
  const docCalls: string[] = [];
  const objectCalls: string[] = [];
  const { clock: _c, docs: _d, objects: _o, registries, ...moduleOptions } = options;
  const app = await createTestApp({
    modules: [createMarketplaceModule({ refreshOnStartup: registries ? "await" : false, registryTimeoutMs: 100, resolve: async () => ["93.184.215.14"], ...moduleOptions })],
    now,
    docs: counted<DocumentStore>(store, docCalls),
    objects: counted<ObjectStore>(blobs, objectCalls),
    config: { env: { NODE_ENV: "test", ...(registries ? { BOTYARD_REGISTRIES: registries } : {}) } },
  });
  opened.push(app);
  for (const id of ["bot_a", "bot_b", "bot_c"]) await store.put(keys.workspace, keys.bot(id), bot(id));
  await store.put(keys.workspace, keys.user("boss"), { id: "boss", role: "admin" });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await app.app.request(path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const forBot = (botId: string) => app.ctx.services.capabilities!.forBot(botId);
  return { app, clock, store, blobs, docCalls, objectCalls, api, forBot };
}

it("reads the install records again only when the marketplace revision moved", async () => {
  const h = await harness({ revalidateMs: 2_000 });
  expect((await h.api("PUT", "/api/installs/release-notes", { botIds: ["bot_a"] })).status).toBe(200);
  expect((await h.forBot("bot_a")).skills.map((skill) => skill.itemId)).toEqual(["release-notes"]);
  const scans = () => h.docCalls.filter((call) => call.startsWith("query ws#default") && call.includes("install#")).length;
  const before = scans();
  for (let i = 0; i < 5; i++) {
    h.clock.now += 2_000;
    await h.forBot("bot_a");
  }
  expect(scans()).toBe(before);
  expect(h.docCalls.filter((call) => call === "get ws#default marketplace#revision").length).toBeGreaterThanOrEqual(5);

  // Another process (sharing the store) installs something: seen at the next revalidation.
  const other = await harness({ docs: h.store, objects: h.blobs, clock: h.clock });
  expect((await other.api("PUT", "/api/installs/weekly-status", { botIds: ["bot_a"] })).status).toBe(200);
  expect((await h.forBot("bot_a")).skills.map((skill) => skill.itemId)).toEqual(["release-notes"]);
  h.clock.now += 2_000;
  expect((await h.forBot("bot_a")).skills.map((skill) => skill.itemId)).toEqual(["release-notes", "weekly-status"]);
  expect(scans()).toBe(before + 1);
});

it("reads each installed snapshot once, in parallel, across changes to other installs", async () => {
  const h = await harness({ revalidateMs: 0 });
  await h.api("PUT", "/api/installs/release-notes", { botIds: ["bot_a"] });
  await h.api("PUT", "/api/installs/time-mcp", { botIds: ["bot_a"] });
  await h.forBot("bot_a");
  const reads = (item: string) => h.objectCalls.filter((call) => call.startsWith("get ") && call.includes(`/${item}/`)).length;
  const first = { skill: reads("release-notes"), server: reads("time-mcp") };
  expect(first.skill).toBeGreaterThan(0);
  expect(first.server).toBe(1);
  await h.api("PUT", "/api/installs/weekly-status", { botIds: ["bot_b"] });
  await h.forBot("bot_a");
  await h.forBot("bot_b");
  expect({ skill: reads("release-notes"), server: reads("time-mcp") }).toEqual(first);
});

it("hands out frozen results that keep a server's secret values, without copying them per call", async () => {
  const h = await harness();
  const secret = "ghp_fixture_secret_value";
  expect((await h.api("PUT", "/api/installs/github-mcp", { botIds: ["bot_a"], secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: secret } })).status).toBe(200);
  const { mcpServers } = await h.forBot("bot_a");
  const server = mcpServers[0]!;
  expect(server.secretValues).toEqual([secret]);
  expect(JSON.stringify(server)).not.toContain("secretValues");
  expect(Object.isFrozen(server) && Object.isFrozen(server.spec)).toBe(true);
  expect(() => { (server.spec as { url: string }).url = "https://elsewhere.test"; }).toThrow(TypeError);
  expect((await h.forBot("bot_a")).mcpServers[0]).toBe(server);
});

it("reads the bot and the people behind its assignments at most every revalidateMs", async () => {
  const h = await harness({ revalidateMs: 2_000 });
  await h.store.put(keys.workspace, keys.user("alice"), { id: "alice", role: "member" });
  await h.store.put(keys.workspace, keys.bot("bot_a"), bot("bot_a", "alice"));
  await h.store.put(keys.workspace, keys.bot("bot_b"), bot("bot_b", "carol"));
  // Alice's bot published a skill and she put it on Carol's bot too (as a record from before the rules would).
  const record = { ...authoredInstall(bot("bot_a", "alice") as unknown as Bot, "alice", T0, SKILL, "Weekly", "How we write it.", "Three bullets."), botIds: ["bot_a", "bot_b"] };
  await h.store.transact(keys.workspace, await authoredPublishOps(h.store, record));
  expect((await h.forBot("bot_a")).skills.map((skill) => skill.itemId)).toEqual([SKILL]);
  expect((await h.forBot("bot_b")).skills).toEqual([]);
  const reads = () => h.docCalls.filter((call) => /^get ws#default (bot#bot_[ab]|user#alice)$/.test(call)).length;
  const before = reads();
  for (let i = 0; i < 5; i++) {
    await h.forBot("bot_a");
    await h.forBot("bot_b");
  }
  expect(reads()).toBe(before);
  // Carol's bot passes to Alice: seen once revalidateMs has passed.
  await h.store.put(keys.workspace, keys.bot("bot_b"), bot("bot_b", "alice"));
  expect((await h.forBot("bot_b")).skills).toEqual([]);
  h.clock.now += 2_000;
  expect((await h.forBot("bot_b")).skills.map((skill) => skill.itemId)).toEqual([SKILL]);
  expect(reads()).toBeGreaterThan(before);
});

it("checks a registry tool server's address at most every 30 seconds", async () => {
  const lookups: string[] = [];
  const item = {
    id: "remote-mcp", type: "mcp", name: "Remote", publisher: "Acme", description: "Remote MCP server", version: "1.0.0",
    icon: { glyph: "hex", color: "#654321" }, mcp: { transport: "http", url: "https://mcp.acme.test/mcp", headers: {} },
  };
  const fetch = (async () => new Response(JSON.stringify({ items: [item] }), { headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch;
  const h = await harness({ registries: REGISTRY, fetch, revalidateMs: 2_000, resolve: async (host) => { lookups.push(host); return ["93.184.215.14"]; } });
  expect((await h.api("PUT", "/api/installs/remote-mcp", { botIds: ["bot_a"] })).status).toBe(200);
  lookups.length = 0;
  for (let i = 0; i < 10; i++) {
    expect((await h.forBot("bot_a")).mcpServers.map((server) => server.itemId)).toEqual(["remote-mcp"]);
    h.clock.now += 2_500;
  }
  expect(lookups.length).toBe(1);
  h.clock.now += 30_000;
  await h.forBot("bot_a");
  expect(lookups.length).toBe(2);
});

// Two processes share one store. The first installs, re-installs with new secrets and bot lists, and removes
// items at random while time passes; the second keeps answering `forBot` from its cache. Invariant: once
// `revalidateMs` has passed since the last change, the second process gives every bot exactly what the first
// (which changed the installs itself) gives it.
// BOTYARD_MCP_CAPS_SEED, BOTYARD_MCP_CAPS_RUNS and BOTYARD_MCP_CAPS_STEPS replay or widen it.
const capsSim = simulationParams("BOTYARD_MCP_CAPS", { runs: 6, steps: 20 });
it("converges on the writer's capabilities within revalidateMs under random installs, secrets and removals", async () => {
  const REVALIDATE = 2_000;
  await forEachSeed("BOTYARD_MCP_CAPS", capsSim, async (_seed, random) => {
    const writer = await harness({ revalidateMs: REVALIDATE });
    const reader = await harness({ docs: writer.store, objects: writer.blobs, clock: writer.clock, revalidateMs: REVALIDATE });
    const items = ["release-notes", "weekly-status", "time-mcp", "github-mcp", "code-review-kit"];
    const bots = ["bot_a", "bot_b", "bot_c"];
    const log: string[] = [];
    const view = async (h: Awaited<ReturnType<typeof harness>>, botId: string) => {
      const { skills, mcpServers } = await h.forBot(botId);
      return JSON.stringify({
        skills: skills.map((skill) => [skill.itemId, skill.instructions.length, Object.keys(skill.files)]),
        servers: mcpServers.map((server) => [server.itemId, server.spec, server.secretValues ?? []]),
      });
    };
    for (let step = 0; step < capsSim.steps; step++) {
      const pick = random();
      const item = pickOne(random, items);
      if (pick < 0.55) {
        const botIds = random() < 0.2 ? "all" : bots.filter(() => random() < 0.5);
        const secrets = item === "github-mcp" || item === "code-review-kit" ? { GITHUB_PERSONAL_ACCESS_TOKEN: `token-${pickInt(random, 100)}` } : undefined;
        const result = await writer.api("PUT", `/api/installs/${item}`, { botIds, ...(secrets ? { secrets } : {}) });
        log.push(`put ${item} ${JSON.stringify(botIds)} ${result.status}`);
      } else if (pick < 0.75) {
        const result = await writer.api("DELETE", `/api/installs/${item}`);
        log.push(`delete ${item} ${result.status}`);
      } else {
        // The reader may answer from its cache before its revalidation is due.
        await reader.forBot(pickOne(random, bots));
        log.push("read");
      }
      if (random() < 0.6) {
        writer.clock.now += REVALIDATE;
        for (const botId of bots) {
          expect(await view(reader, botId), `${botId} after ${log.slice(-6).join(", ")}`).toBe(await view(writer, botId));
        }
        log.push("checked");
      } else {
        writer.clock.now += pickInt(random, REVALIDATE);
      }
    }
    while (opened.length) await opened.pop()!.close();
  });
}, 60_000);
