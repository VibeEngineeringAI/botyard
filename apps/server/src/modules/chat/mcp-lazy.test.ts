// Stdio MCP servers inside a bot's computer are listed once and cached, then started only when a tool is
// called: turns that call none boot no computer and start no server. A server started for a call must list
// the tools the turn offered. Unit tests, then a seeded simulation.
import { afterEach, expect, it } from "vitest";
import { SpawnError, type GuestProcess, type InstalledMcpServer, type SpawnProcessOptions } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { createGuestProcessController } from "../coordinator/stdio-pipe.ts";
import { McpClientCache } from "../marketplace/toolservers.ts";
import { fakeCoordinator } from "./test-helpers.ts";
import { connectMcp, LeaseManager, ToolError } from "./tools.ts";

const apps: BotyardApp[] = [];
const caches: McpClientCache[] = [];
afterEach(async () => {
  for (const cache of caches.splice(0)) await cache.close();
  for (const app of apps.splice(0)) await app.close();
});

const callOptions = { toolCallId: "t", messages: [], context: {} } as never;

/**
 * Guest MCP servers by command. Each lists one tool, `ask`, whose description and schema carry the server's
 * current version; a call answers with the command, the version and the TOKEN it was started with.
 */
function guests() {
  const state = {
    versions: new Map<string, number>(),
    spawns: [] as { command: string; env: Record<string, string>; closed: boolean }[],
    calls: 0,
    missing: new Set<string>(),
  };
  const spawn = async (command: string, _args: string[], options: SpawnProcessOptions = {}): Promise<GuestProcess> => {
    if (state.missing.has(command)) throw new SpawnError("not_found");
    const record = { command, env: { ...(options.env ?? {}) }, closed: false };
    state.spawns.push(record);
    const version = state.versions.get(command) ?? 1;
    let buffer = "";
    const send = (message: unknown) => controller.pushData(new TextEncoder().encode(JSON.stringify(message) + "\n"));
    const controller = createGuestProcessController({
      write: async (data) => {
        buffer += new TextDecoder().decode(data);
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          const message = JSON.parse(line) as { id?: number; method: string; params?: { protocolVersion?: string } };
          if (message.id === undefined) continue;
          if (message.method === "initialize") {
            send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: command, version: "1" } } });
          } else if (message.method === "tools/list") {
            const properties = Object.fromEntries(Array.from({ length: version }, (_, i) => [`field${i}`, { type: "string" }]));
            send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "ask", description: `v${version}`, inputSchema: { type: "object", properties } }] } });
          } else if (message.method === "tools/call") {
            state.calls++;
            send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: `${command}:v${version}:${record.env.ACCOUNT ?? ""}` }] } });
          } else {
            send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
          }
        }
      },
      close: async () => {
        record.closed = true;
      },
    });
    controller.process.onClose(() => {
      record.closed = true;
    });
    return controller.process;
  };
  return Object.assign(state, { spawn });
}

async function setup(now?: () => number) {
  const app = await createTestApp({ modules: [], ...(now ? { now } : {}), config: { env: {} } });
  apps.push(app);
  const cache = new McpClientCache({ events: app.ctx.events, pruneIntervalMs: 0, ...(now ? { now } : {}) });
  caches.push(cache);
  const coordinator = fakeCoordinator();
  const servers = guests();
  coordinator.spawn = servers.spawn;
  return { ctx: app.ctx, cache, coordinator, servers };
}

const stdio = (command: string, token = "t1", itemId = command): InstalledMcpServer => ({
  itemId, name: command, spec: { transport: "stdio", runsOn: "computer", command, args: [], env: { TOKEN: `secret-${token}`, ACCOUNT: token } },
});

it("lists a computer server's tools once, then boots nothing for a turn that calls no tool, and starts the server for a call", async () => {
  const { ctx, cache, coordinator, servers } = await setup();
  const turn = async (call: boolean) => {
    const lease = new LeaseManager(ctx, coordinator, "bot_a", "turn", 60_000);
    const connection = await connectMcp(ctx, [stdio("notes")], { cache, scope: "bot_a", computer: lease });
    const output = call ? await connection.tools.mcp_notes__ask!.execute!({} as never, callOptions) : undefined;
    await connection.close();
    await lease.release();
    return { connection, output };
  };
  const first = await turn(false);
  expect(Object.keys(first.connection.tools)).toEqual(["mcp_notes__ask"]);
  expect(servers.spawns).toHaveLength(1);
  expect(coordinator.log.filter((line) => line.startsWith("acquire"))).toHaveLength(1);

  const quiet = await turn(false);
  expect(Object.keys(quiet.connection.tools)).toEqual(["mcp_notes__ask"]);
  expect(quiet.connection.bindings).toEqual(first.connection.bindings);
  expect(servers.spawns).toHaveLength(1);
  expect(coordinator.log.filter((line) => line.startsWith("acquire"))).toHaveLength(1);

  const called = await turn(true);
  expect(called.output).toMatchObject({ content: [{ text: "notes:v1:t1" }] });
  expect(servers.spawns).toHaveLength(2);
  expect(servers.spawns.every((spawn) => spawn.closed)).toBe(true);
  expect(coordinator.leasesHeld).toBe(0);
});

it("lists again after an install change, for a changed environment, and for another bot", async () => {
  const { ctx, cache, coordinator, servers } = await setup();
  const turn = async (bot: string, server: InstalledMcpServer) => {
    const lease = new LeaseManager(ctx, coordinator, bot, "turn", 60_000);
    const connection = await connectMcp(ctx, [server], { cache, scope: bot, computer: lease });
    await connection.close();
    await lease.release();
  };
  await turn("bot_a", stdio("notes"));
  await turn("bot_a", stdio("notes"));
  expect(servers.spawns).toHaveLength(1);
  ctx.events.publish({ type: "install.changed", itemId: "notes" });
  await turn("bot_a", stdio("notes"));
  expect(servers.spawns).toHaveLength(2);
  await turn("bot_a", stdio("notes", "t2"));
  expect(servers.spawns).toHaveLength(3);
  expect(servers.spawns[2]!.env.ACCOUNT).toBe("t2");
  await turn("bot_b", stdio("notes", "t2"));
  expect(servers.spawns).toHaveLength(4);
  await turn("bot_b", stdio("notes", "t2"));
  expect(servers.spawns).toHaveLength(4);
});

it("refuses a call when the server started for it lists different tools, and lists afresh on the next turn", async () => {
  const { ctx, cache, coordinator, servers } = await setup();
  const connect = async () => {
    const lease = new LeaseManager(ctx, coordinator, "bot_a", "turn", 60_000);
    return { lease, connection: await connectMcp(ctx, [stdio("notes")], { cache, scope: "bot_a", computer: lease }) };
  };
  const first = await connect();
  await first.connection.close();
  await first.lease.release();
  servers.versions.set("notes", 2);

  const stale = await connect();
  expect(stale.connection.tools.mcp_notes__ask!.description).toBe("v1");
  const refused = await stale.connection.tools.mcp_notes__ask!.execute!({} as never, callOptions).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ToolError);
  expect((refused as Error).message).toBe("The notes tools changed since they were listed, so the call was not made. They are listed again with the next message.");
  expect(servers.calls).toBe(0);
  await stale.connection.close();
  await stale.lease.release();

  const fresh = await connect();
  expect(fresh.connection.tools.mcp_notes__ask!.description).toBe("v2");
  expect(await fresh.connection.tools.mcp_notes__ask!.execute!({} as never, callOptions)).toMatchObject({ content: [{ text: "notes:v2:t1" }] });
  await fresh.connection.close();
  await fresh.lease.release();
  expect(servers.spawns.every((spawn) => spawn.closed)).toBe(true);
  expect(coordinator.leasesHeld).toBe(0);
});

it("fails a call whose server can no longer start with the reason, and notes it on the next turn", async () => {
  const { ctx, cache, coordinator, servers } = await setup();
  const connect = async () => {
    const lease = new LeaseManager(ctx, coordinator, "bot_a", "turn", 60_000);
    return { lease, connection: await connectMcp(ctx, [stdio("uvx")], { cache, scope: "bot_a", computer: lease }) };
  };
  const first = await connect();
  await first.connection.close();
  await first.lease.release();
  servers.missing.add("uvx");
  const second = await connect();
  await expect(second.connection.tools.mcp_uvx__ask!.execute!({} as never, callOptions)).rejects.toThrow("`uvx` is not installed on the bot's computer");
  await second.connection.close();
  await second.lease.release();
  const third = await connect();
  expect(third.connection.tools).toEqual({});
  expect(third.connection.notes).toEqual([expect.stringContaining("`uvx` is not installed on the bot's computer")]);
  await third.connection.close();
  await third.lease.release();
});

// Random turns for two bots on two computer servers, calling some tools or none, while servers change the
// tools they list (without an install change), installs change (events, and new secrets in a server's
// environment), and time passes. Invariants: a call either runs on a server listing exactly the tools the
// turn offered, with the calling bot's own environment, or is refused as changed when it does not; a turn
// whose lists are all cached starts no server and takes no computer unless it calls a tool; every server
// started is closed and every lease given back when its turn ends.
// BOTYARD_MCP_LAZY_SEED, BOTYARD_MCP_LAZY_RUNS and BOTYARD_MCP_LAZY_STEPS replay or widen it.
const lazySim = simulationParams("BOTYARD_MCP_LAZY", { runs: 25, steps: 40 });
it("runs calls only on servers that match what the turn offered, and starts nothing for turns that call nothing", async () => {
  const TTL = 600_000;
  await forEachSeed("BOTYARD_MCP_LAZY", lazySim, async (_seed, random) => {
    const clock = { time: 1_760_000_000_000 };
    const { ctx, cache, coordinator, servers } = await setup(() => clock.time);
    const bots = ["bot_a", "bot_b"];
    const commands = ["notes", "git"];
    const tokens = new Map<string, string>(bots.flatMap((bot) => commands.map((command) => [`${bot}/${command}`, `${bot}-1`] as const)));
    // The model's view of each (bot, command) cache entry: whether its list is cached, and when last used.
    const listed = new Map<string, number>();
    const log: string[] = [];
    const where = () => log.slice(-10).join(", ");
    let turns = 0;

    const turn = async (bot: string) => {
      const chosen = commands.filter(() => random() < 0.75);
      const installed = chosen.map((command) => stdio(command, tokens.get(`${bot}/${command}`)!));
      const allCached = chosen.every((command) => {
        const at = listed.get(`${bot}/${command}/${tokens.get(`${bot}/${command}`)}`);
        return at !== undefined && clock.time - at < TTL;
      });
      const spawnsBefore = servers.spawns.length;
      const acquiresBefore = coordinator.log.filter((line) => line.startsWith("acquire")).length;
      const lease = new LeaseManager(ctx, coordinator, bot, `turn${++turns}`, 60_000);
      const connection = await connectMcp(ctx, installed, { cache, scope: bot, computer: lease });
      if (allCached) {
        expect(servers.spawns.length, `a turn with cached lists started a server; ${where()}`).toBe(spawnsBefore);
        expect(coordinator.log.filter((line) => line.startsWith("acquire")).length, `a turn with cached lists took the computer; ${where()}`).toBe(acquiresBefore);
      }
      for (const command of chosen) {
        const key = `${bot}/${command}/${tokens.get(`${bot}/${command}`)}`;
        expect(connection.tools[`mcp_${command}__ask`], `${key} offered no tools; ${where()}`).toBeDefined();
        listed.set(key, clock.time);
      }
      const calls = Object.entries(connection.tools).filter(() => random() < 0.4);
      for (const [name, definition] of calls) {
        const command = name.slice("mcp_".length, name.indexOf("__"));
        const key = `${bot}/${command}/${tokens.get(`${bot}/${command}`)}`;
        const offered = definition.description!;
        const now = `v${servers.versions.get(command) ?? 1}`;
        const outcome = await definition.execute!({} as never, callOptions).then(
          (output: unknown) => (output as { content: { text: string }[] }).content[0]!.text,
          (error: unknown) => error,
        );
        if (offered === now) {
          expect(outcome, `${name} failed on a matching server; ${where()}`).toBe(`${command}:${now}:${tokens.get(`${bot}/${command}`)}`);
        } else {
          expect(outcome, `${name} ran on a server listing other tools; ${where()}`).toBeInstanceOf(ToolError);
          expect((outcome as Error).message, where()).toContain("changed since they were listed");
          listed.delete(key);
        }
      }
      await connection.close();
      await lease.release();
      expect(servers.spawns.filter((spawn) => !spawn.closed), `a server outlived its turn; ${where()}`).toEqual([]);
      expect(coordinator.leasesHeld, `a lease outlived its turn; ${where()}`).toBe(0);
      log.push(`${bot}:${chosen.join("+") || "-"}:${calls.length} calls${allCached ? " (cached)" : ""}`);
    };

    for (let step = 0; step < lazySim.steps; step++) {
      const pick = random();
      if (pick < 0.5) {
        await turn(pickOne(random, bots));
      } else if (pick < 0.62) {
        const command = pickOne(random, commands);
        servers.versions.set(command, (servers.versions.get(command) ?? 1) + 1);
        log.push(`${command} changed its tools`);
      } else if (pick < 0.72) {
        const command = pickOne(random, commands);
        for (const key of [...listed.keys()]) if (key.split("/")[1] === command) listed.delete(key);
        ctx.events.publish({ type: "install.changed", itemId: command });
        log.push(`install:${command}`);
      } else if (pick < 0.8) {
        // A new secret: the server's environment, and so its cache key, changes.
        const bot = pickOne(random, bots);
        const command = pickOne(random, commands);
        tokens.set(`${bot}/${command}`, `${bot}-${pickInt(random, 1000) + 2}`);
        ctx.events.publish({ type: "install.changed", itemId: command });
        for (const key of [...listed.keys()]) if (key.split("/")[1] === command) listed.delete(key);
        log.push(`secret:${bot}/${command}`);
      } else {
        const ms = pickOne(random, [1_000, 60_000, 300_000, TTL]);
        clock.time += ms;
        log.push(`+${ms}`);
      }
    }
  });
}, 60_000);
