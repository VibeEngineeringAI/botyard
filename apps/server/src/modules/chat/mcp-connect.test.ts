// connectMcp's remote and host-stdio connections: deadlines that cancel the requests, backoff, invalidation on a
// new marketplace revision or a failed session, the host-stdio handshake, the credential scan, and a seeded
// simulation of turns for several bots against flaky servers.
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { keys, type InstalledMcpServer } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { REVISION_KEY } from "../marketplace/authored.ts";
import { McpClientCache } from "../marketplace/toolservers.ts";
import { connectMcp, credentialCheckForServers } from "./tools.ts";

const apps: BotyardApp[] = [];
const caches: McpClientCache[] = [];
const scratch = join(import.meta.dirname, "../../../../../.tmp/mcp");
afterEach(async () => {
  for (const cache of caches.splice(0)) await cache.close();
  for (const app of apps.splice(0)) await app.close();
  await rm(scratch, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const callOptions = { toolCallId: "t", messages: [], context: {} } as never;

async function app(env: Record<string, string> = {}) {
  const clock = { time: 1_760_000_000_000 };
  const created = await createTestApp({ modules: [], now: () => clock.time, config: { env } });
  apps.push(created);
  const cache = new McpClientCache({ now: () => clock.time, pruneIntervalMs: 0 });
  caches.push(cache);
  return { ctx: created.ctx, clock, cache };
}

type Mode = "ok" | "fail" | "hang";
const fingerprint = (auth: string) => createHash("sha256").update(auth).digest("hex").slice(0, 12);

/**
 * A streamable-HTTP MCP server (JSON responses) for any number of URLs. Each initialize opens a session;
 * a tool call answers with a fingerprint of the caller's authorization header and its session id. A URL's mode makes its
 * requests succeed, fail at once, or hang until their signal aborts.
 */
function mcpServers() {
  const state = {
    modes: new Map<string, Mode>(),
    sessions: new Map<string, { url: string; auth: string; epoch: number; closed: boolean; tag: string }>(),
    epoch: 0,
    requests: [] as { url: string; auth: string; method: string; tag: string }[],
    hung: [] as { aborted: boolean }[],
    /** Answer the next tool call on this URL with an expired-session 404 (or a JSON-RPC error). */
    failCall: new Map<string, "404" | "rpc">(),
  };
  /** A fetch whose requests are recorded with `tag` (which turn connected). */
  const fetchFor = (tag: string) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization") ?? "";
    const method = init?.method ?? "GET";
    const session = headers.get("mcp-session-id");
    if (method === "DELETE") {
      if (session && state.sessions.has(session)) state.sessions.get(session)!.closed = true;
      return new Response(null, { status: 200 });
    }
    if (method === "GET") return new Response(null, { status: 405 });
    const message = JSON.parse(String(init?.body));
    state.requests.push({ url, auth, method: message.method, tag });
    const mode = state.modes.get(url) ?? "ok";
    if (mode === "fail") throw new TypeError("fetch failed");
    if (mode === "hang") {
      const record = { aborted: false };
      state.hung.push(record);
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        const onAbort = () => {
          record.aborted = true;
          reject(signal.reason);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (message.id === undefined) return new Response(null, { status: 202 });
    const json = (body: unknown, extra: Record<string, string> = {}, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
    const reply = (result: unknown, extra: Record<string, string> = {}) => json({ jsonrpc: "2.0", id: message.id, result }, extra);
    switch (message.method) {
      case "initialize": {
        const id = `s${state.sessions.size + 1}`;
        state.sessions.set(id, { url, auth, epoch: state.epoch, closed: false, tag });
        return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "weather", version: "1.0.0" } }, { "mcp-session-id": id });
      }
      case "tools/list":
        return reply({ tools: [{ name: "whoami", description: "Who is asking", inputSchema: { type: "object", properties: {} } }] });
      case "tools/call": {
        const failure = state.failCall.get(url);
        state.failCall.delete(url);
        if (failure === "404") return new Response("session not found", { status: 404 });
        if (failure === "rpc") return json({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Bad arguments." } });
        // Who called, without echoing the credential (which the turn would withhold).
        return reply({ content: [{ type: "text", text: `${fingerprint(auth)}|${session}` }] });
      }
      default:
        return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no" } });
    }
  }) as typeof globalThis.fetch;
  return Object.assign(state, { fetch: fetchFor(""), fetchFor });
}

const http = (itemId: string, url: string, auth = "Bearer t"): InstalledMcpServer => ({ itemId, name: "Weather", spec: { transport: "http", url, headers: { authorization: auth } } });
const initializes = (server: ReturnType<typeof mcpServers>) => server.requests.filter((r) => r.method === "initialize").length;

it("cancels a hung remote connection at its deadline, then leaves the server alone for its backoff", async () => {
  const { ctx, clock, cache } = await app();
  const server = mcpServers();
  server.modes.set("http://slow.test/mcp", "hang");
  const servers = [http("slow", "http://slow.test/mcp")];
  const started = performance.now();
  const turn = await connectMcp(ctx, servers, { fetch: server.fetch, cache, scope: "bot_a", connectTimeoutMs: 50 });
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(turn.notes).toEqual(["The Weather tools are not available right now: the server is taking too long to answer."]);
  await turn.close();
  await sleep(30);
  // The hung request itself was aborted, not just left behind.
  expect(server.hung.length).toBeGreaterThan(0);
  expect(server.hung.every((request) => request.aborted)).toBe(true);

  // Within the backoff the server is not asked at all.
  const asked = server.requests.length;
  server.modes.set("http://slow.test/mcp", "ok");
  const skipped = await connectMcp(ctx, servers, { fetch: server.fetch, cache, scope: "bot_a", connectTimeoutMs: 50 });
  expect(skipped.notes).toEqual(["The Weather tools are not available right now: the server could not be reached."]);
  expect(server.requests.length).toBe(asked);
  await skipped.close();

  clock.time += 15_000;
  const back = await connectMcp(ctx, servers, { fetch: server.fetch, cache, scope: "bot_a" });
  expect(Object.keys(back.tools)).toEqual(["mcp_weather__whoami"]);
  await back.close();
});

it("connects again after another process changed an install (the marketplace revision moved)", async () => {
  const { ctx, clock, cache } = await app();
  const server = mcpServers();
  const servers = [http("weather", "http://mcp.test/mcp")];
  const turn = async () => {
    const connection = await connectMcp(ctx, servers, { fetch: server.fetch, cache, scope: "bot_a" });
    await connection.close();
  };
  await turn();
  await turn();
  expect(initializes(server)).toBe(1);
  await ctx.docs.put(keys.workspace, REVISION_KEY, {});
  // The revision is read at most every two seconds.
  await turn();
  expect(initializes(server)).toBe(1);
  clock.time += 2_000;
  await turn();
  expect(initializes(server)).toBe(2);
  await turn();
  expect(initializes(server)).toBe(2);
});

it("drops a client whose session expired, but keeps one the server answered with an error", async () => {
  const { ctx, cache } = await app();
  const server = mcpServers();
  const servers = [http("weather", "http://mcp.test/mcp")];
  const turn = async (failure?: "404" | "rpc") => {
    const connection = await connectMcp(ctx, servers, { fetch: server.fetch, cache, scope: "bot_a" });
    if (failure) server.failCall.set("http://mcp.test/mcp", failure);
    const outcome = await connection.tools.mcp_weather__whoami!.execute!({} as never, callOptions).then(() => "ok", () => "failed");
    await connection.close();
    return outcome;
  };
  expect(await turn("rpc")).toBe("failed");
  expect(await turn()).toBe("ok");
  expect(initializes(server)).toBe(1);
  expect(await turn("404")).toBe("failed");
  expect(await turn()).toBe("ok");
  expect(initializes(server)).toBe(2);
  await cache.close();
  // The server had already dropped the first session; the second is closed with the cache.
  expect([...server.sessions.values()].map((session) => session.closed)).toEqual([false, true]);
});

/** A legacy stdio MCP server that never answers methods it does not know (such as `server/discover`). */
const LEGACY_STDIO_SERVER = `
const fs = require("node:fs");
fs.appendFileSync(process.env.SPAWN_LOG, "spawn\\n");
const seen = [];
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    seen.push(message.method);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
    if (message.method === "initialize") reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } });
    else if (message.method === "tools/list") reply({ tools: [{ name: "seen", description: "Methods received", inputSchema: { type: "object", properties: {} } }] });
    else if (message.method === "tools/call") reply({ content: [{ type: "text", text: seen.join(",") }] });
  }
});
`;

it("starts a legacy host stdio server without a discovery probe, and only once its tools are listed and cached, when one is called", async () => {
  const { ctx, cache } = await app({ BOTYARD_ALLOW_HOST_MCP: "1" });
  await mkdir(scratch, { recursive: true });
  const spawnLog = join(scratch, `spawns-${process.pid}.log`);
  await writeFile(spawnLog, "");
  const servers: InstalledMcpServer[] = [{
    itemId: "legacy", name: "Legacy",
    spec: { transport: "stdio", runsOn: "host", command: process.execPath, args: ["-e", LEGACY_STDIO_SERVER], env: { SPAWN_LOG: spawnLog, PATH: process.env.PATH ?? "" } },
  }];
  const spawns = async () => (await readFile(spawnLog, "utf8")).split("\n").filter(Boolean).length;

  const started = performance.now();
  const first = await connectMcp(ctx, servers, { cache, scope: "bot_a" });
  // A discovery probe would cost this server a one-second timeout.
  expect(performance.now() - started).toBeLessThan(900);
  expect(first.notes).toEqual([]);
  const output = await first.tools.mcp_legacy__seen!.execute!({} as never, callOptions) as { content: { text: string }[] };
  expect(output.content[0]!.text).toBe("initialize,notifications/initialized,tools/list,tools/call");
  await first.close();
  expect(await spawns()).toBe(1);

  // The next turn offers the cached tools without starting the server...
  const second = await connectMcp(ctx, servers, { cache, scope: "bot_a" });
  expect(Object.keys(second.tools)).toEqual(["mcp_legacy__seen"]);
  expect(await spawns()).toBe(1);
  // ...and starts it when a tool is called.
  const lazy = await second.tools.mcp_legacy__seen!.execute!({} as never, callOptions) as { content: { text: string }[] };
  expect(lazy.content[0]!.text).toBe("initialize,notifications/initialized,tools/list,tools/call");
  expect(await spawns()).toBe(2);
  await second.close();

  // Another bot lists for itself.
  const other = await connectMcp(ctx, servers, { cache, scope: "bot_b" });
  expect(await spawns()).toBe(3);
  await other.close();
});

/** The credential check as it was before it was combined into one expression: the oracle it must agree with. */
function oldCredentialCheck(server: InstalledMcpServer): (value: unknown) => boolean {
  const spec = server.spec;
  const fields = spec.transport === "http" ? spec.headers : spec.env;
  const conventional = Object.entries(fields)
    .filter(([name]) => /authorization|cookie|password|secret|token|api[-_]?key/i.test(name))
    .map(([, value]) => value);
  const rawValues = new Set([...(server.secretValues ?? []), ...conventional].filter(Boolean));
  const patterns = [...rawValues]
    .flatMap((value) => [value, value.replace(/^(?:Basic|Bearer)\s+/i, "")])
    .filter(Boolean)
    .map((value) => {
      const literal = JSON.stringify(value).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(value.length < 4 ? `(?<![a-zA-Z0-9_])${literal}(?![a-zA-Z0-9_])` : literal);
    });
  return (value) => {
    if (!patterns.length) return false;
    const json = JSON.stringify(value) ?? "";
    return patterns.some((pattern) => pattern.test(json));
  };
}

function oldCredentialCheckForServers(servers: readonly InstalledMcpServer[]): (value: unknown) => boolean {
  const checks = servers.map(oldCredentialCheck);
  if (checks.length === 0) return () => false;
  return (value) => checks.some((check) => check(value));
}

const withSecrets = (server: InstalledMcpServer, secretValues: string[]): InstalledMcpServer =>
  secretValues.length ? Object.defineProperty({ ...server }, "secretValues", { value: secretValues, enumerable: false }) : server;

it("finds credentials exactly where the per-server check did, in strings with and without characters JSON escapes", () => {
  const servers = [
    withSecrets({ itemId: "a", name: "A", spec: { transport: "http", url: "https://a.test", headers: { Authorization: "Bearer tok-123", "x-plain": "visible" } } }, []),
    withSecrets({ itemId: "b", name: "B", spec: { transport: "stdio", runsOn: "computer", command: "b", args: [], env: { DSN: 'pg://u:p"w@h', API_KEY: "n" } } }, ['pg://u:p"w@h']),
  ];
  const check = credentialCheckForServers(servers);
  const old = oldCredentialCheckForServers(servers);
  const cases: unknown[] = [
    "no secret here", "token tok-123 leaked", "tok-12", "a\nn\tb", "\n", "n", "an", "(n)", 'pg://u:p"w@h', "pg://u:p\\\"w@h",
    "\\n", "lone \ud800 surrogate", "emoji 😀 n", { nested: ["tok-123"] }, { n: 1 }, ["Bearer tok-123"], 42, null, undefined, "",
  ];
  for (const value of cases) expect(check(value), JSON.stringify(value) ?? String(value)).toBe(old(value));
  expect(credentialCheckForServers([])("tok-123")).toBe(false);
});

// Random secrets (short and long, with quotes, backslashes, control characters, surrogates and Bearer prefixes)
// and random strings and objects built around them: the combined check must agree with the old one every time.
// BOTYARD_MCP_CREDSCAN_SEED, BOTYARD_MCP_CREDSCAN_RUNS and BOTYARD_MCP_CREDSCAN_STEPS replay or widen it.
const scanSim = simulationParams("BOTYARD_MCP_CREDSCAN", { runs: 200, steps: 60 });
it("redacts exactly as the per-server credential check did, for random secrets and outputs", async () => {
  const alphabet = ["a", "b", "n", "u", "0", "_", "-", " ", '"', "\\", "\n", "\t", "\u0001", "\ud83d", "\ude00", "é", "/", ":", "{", "}", "B"];
  const word = (random: () => number, max: number) => Array.from({ length: pickInt(random, max) }, () => pickOne(random, alphabet)).join("");
  await forEachSeed("BOTYARD_MCP_CREDSCAN", scanSim, (_seed, random) => {
    const secrets = Array.from({ length: 1 + pickInt(random, 4) }, () => (random() < 0.3 ? "Bearer " : "") + word(random, 7));
    const servers: InstalledMcpServer[] = Array.from({ length: pickInt(random, 4) }, (_, index) => {
      const mine = secrets.filter(() => random() < 0.5);
      const fields = Object.fromEntries(mine.map((secret, i) => [pickOne(random, ["Authorization", "DSN", "X-Api-Key", "Plain"]) + i, secret]));
      const declared = mine.filter(() => random() < 0.5);
      const server: InstalledMcpServer = random() < 0.5
        ? { itemId: `s${index}`, name: "S", spec: { transport: "http", url: "https://s.test", headers: fields } }
        : { itemId: `s${index}`, name: "S", spec: { transport: "stdio", runsOn: "computer", command: "s", args: [], env: fields } };
      return withSecrets(server, declared);
    });
    const check = credentialCheckForServers(servers);
    const old = oldCredentialCheckForServers(servers);
    const singles = servers.map((server) => [credentialCheckForServers([server]), oldCredentialCheck(server)] as const);
    for (let step = 0; step < scanSim.steps; step++) {
      const around = pickOne(random, secrets);
      const text = word(random, 6) + (random() < 0.6 ? around.slice(pickInt(random, 3)) : "") + word(random, 6);
      const value = pickOne(random, [text, text, { output: text }, [text, word(random, 4)], { [text]: 1 }]);
      expect(check(value), JSON.stringify({ secrets, value })).toBe(old(value));
      for (const [mine, theirs] of singles) expect(mine(value), JSON.stringify({ secrets, value })).toBe(theirs(value));
    }
  });
});

// Turns for three bots (two of them with the same credential, one with its own) against two remote servers
// whose requests succeed, fail or hang as the run goes on, with install changes in this process (events) and
// in another (the revision), time passing, and concurrent turns. Invariants: no turn waits much past its
// budget; a tool call reaches the server with the calling bot's own credential, over a session opened after
// the last install change the turn could see; a server that just failed is not asked again within its
// backoff; every hung request is aborted, and every session opened is closed in the end.
// BOTYARD_MCP_CONNECT_SEED, BOTYARD_MCP_CONNECT_RUNS and BOTYARD_MCP_CONNECT_STEPS replay or widen it.
const connectSim = simulationParams("BOTYARD_MCP_CONNECT", { runs: 6, steps: 25 });
it("keeps turns within budget and tools fresh and isolated under random server faults and install changes", async () => {
  const BUDGET = 40;
  await forEachSeed("BOTYARD_MCP_CONNECT", connectSim, async (_seed, random) => {
    const { ctx, clock, cache } = await app();
    const events = ctx.events;
    const server = mcpServers();
    const urls = ["http://one.test/mcp", "http://two.test/mcp"];
    const auths: Record<string, string> = { bot_a: "Bearer alpha", bot_b: "Bearer bravo", bot_c: "Bearer alpha" };
    const itemOf = (url: string) => (url === urls[0] ? "one" : "two");
    // When each item was last changed (server epoch), and when a key last failed (fake time).
    const changedAt = new Map<string, number>();
    const changedClock = new Map<string, number>();
    const failedAt = new Map<string, number>();
    const log: string[] = [];
    const where = () => log.slice(-10).join(", ");
    // The cache drops everything on a revision change only after it saw a first revision.
    await ctx.docs.put(keys.workspace, REVISION_KEY, {});
    cache.observeRevision(String((await ctx.docs.get(keys.workspace, REVISION_KEY))!.version));
    events.subscribe((event) => {
      if (event.type === "install.changed") void cache.invalidate(event.itemId);
    });

    let turns = 0;
    const turn = async (bot: string) => {
      const tag = `${bot}#${++turns}`;
      const chosen = urls.filter(() => random() < 0.7);
      const servers = chosen.map((url) => ({ ...http(itemOf(url), url, auths[bot]), name: itemOf(url) }));
      const started = performance.now();
      const connection = await connectMcp(ctx, servers, { fetch: server.fetchFor(tag), cache, scope: bot, connectTimeoutMs: BUDGET });
      const waited = performance.now() - started;
      expect(waited, `a turn waited ${waited} ms; ${where()}`).toBeLessThan(BUDGET + 400);
      for (const url of chosen) {
        const key = `${bot}|${url}`;
        const connected = server.requests.some((request) => request.tag === tag && request.url === url);
        const last = failedAt.get(key);
        if (connected && last !== undefined && (changedClock.get(itemOf(url)) ?? -1) < last) {
          expect(clock.time - last, `${key} was asked again within its backoff; ${where()}`).toBeGreaterThanOrEqual(15_000);
        }
        const failed = connection.notes.some((note) => note.startsWith(`The ${itemOf(url)} tools are not available right now`));
        if (connected && failed) failedAt.set(key, clock.time);
      }
      for (const [name, definition] of Object.entries(connection.tools)) {
        if (random() < 0.5) continue;
        // A server that hangs mid-call is cut off by the turn's own signal.
        const result = await definition.execute!({} as never, { ...(callOptions as object), abortSignal: AbortSignal.timeout(BUDGET) } as never).then((output: unknown) => output as { content: { text: string }[] }, () => null);
        if (!result) continue;
        const [auth, session] = result.content[0]!.text.split("|");
        expect(auth, `a tool call carried another bot's credential; ${where()}`).toBe(fingerprint(auths[bot]!));
        const opened = server.sessions.get(session!)!;
        expect(opened.tag.split("#")[0], `${name} ran over another bot's session; ${where()}`).toBe(bot);
        expect(opened.epoch, `${name} ran over a session opened before an install change; ${where()}`).toBeGreaterThanOrEqual(changedAt.get(itemOf(opened.url)) ?? 0);
      }
      await connection.close();
      log.push(`${tag}:${chosen.map(itemOf).join("+") || "-"}:${Object.keys(connection.tools).length}`);
    };

    for (let step = 0; step < connectSim.steps; step++) {
      const pick = random();
      if (pick < 0.45) {
        const count = 1 + pickInt(random, 3);
        await Promise.all(Array.from({ length: count }, () => turn(pickOne(random, Object.keys(auths)))));
      } else if (pick < 0.6) {
        const url = pickOne(random, urls);
        const mode = pickOne(random, ["ok", "ok", "fail", "hang"] as const);
        server.modes.set(url, mode);
        log.push(`${itemOf(url)}=${mode}`);
      } else if (pick < 0.7) {
        const item = pickOne(random, ["one", "two"]);
        server.epoch++;
        changedAt.set(item, server.epoch);
        changedClock.set(item, clock.time);
        events.publish({ type: "install.changed", itemId: item });
        log.push(`install:${item}`);
      } else if (pick < 0.78) {
        // Another process changes an install; this one sees it once it reads the revision again.
        await ctx.docs.put(keys.workspace, REVISION_KEY, {});
        server.epoch++;
        for (const item of ["one", "two"]) {
          changedAt.set(item, server.epoch);
          changedClock.set(item, clock.time);
        }
        clock.time += 2_000;
        log.push("revision");
      } else {
        const ms = pickOne(random, [1_000, 14_000, 15_000, 60_000, 700_000]);
        clock.time += ms;
        log.push(`+${ms}`);
      }
      // A hung connection fails at its deadline, shortly after the turn gave up on it.
      if (server.hung.some((request) => !request.aborted)) await sleep(BUDGET + 20);
    }
    await sleep(BUDGET + 20);
    expect(server.hung.filter((request) => !request.aborted), `hung requests left running; ${where()}`).toEqual([]);
    await cache.close();
    expect([...server.sessions].filter(([, session]) => !session.closed).map(([id]) => id), `sessions left open; ${where()}`).toEqual([]);
  });
}, 60_000);
