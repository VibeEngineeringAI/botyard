import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolSet } from "ai";
import { createEventBus, createTestApp, type BotyardApp } from "../../app.ts";
import { connectMcp } from "../chat/tools.ts";
import { McpClientCache, mcpCacheKey, McpServerBackingOff, sharedToolServerGuard, ToolServerGuard, toolServerFetch } from "./toolservers.ts";

let server: Server | undefined;
let app: BotyardApp | undefined;
afterEach(async () => {
  await new Promise(resolve => server ? server.close(resolve) : resolve(undefined));
  server = undefined;
  await app?.close();
  app = undefined;
});

/** A local server standing in for a tool server; it records the Host header of each request. */
async function listen(answer: (path: string) => { status: number; headers?: Record<string, string>; body?: string }) {
  const hosts: string[] = [];
  server = createServer((req, res) => {
    hosts.push(req.headers.host ?? "");
    const { status, headers, body } = answer(req.url ?? "");
    res.writeHead(status, headers).end(body);
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, hosts };
}

it("connects to the address it checked, once resolved, and keeps the URL's host name", async () => {
  const { port, hosts } = await listen(() => ({ status: 200, headers: { "content-type": "application/json" }, body: '{"ok":true}' }));
  const lookups: string[] = [];
  // The name exists only in this stub: the request can reach the listener only through the checked address.
  const fetch = toolServerFetch({ allow: "mcp.lan.test", resolve: async host => { lookups.push(host); return ["127.0.0.1"]; } });
  const response = await fetch(`http://mcp.lan.test:${port}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  expect(await response.json()).toEqual({ ok: true });
  expect(hosts).toEqual([`mcp.lan.test:${port}`]);
  expect(lookups).toEqual(["mcp.lan.test"]);
});

it("refuses private, loopback and metadata addresses and plain http without connecting, unless an admin allows them", async () => {
  const { port, hosts } = await listen(() => ({ status: 200, body: "" }));
  const answers: Record<string, string[]> = {
    "inside.test": ["10.0.0.5"], "mixed.test": ["93.184.215.14", "127.0.0.1"], "metadata.test": ["169.254.169.254"], "wire.test": ["168.63.129.16"],
  };
  const fetch = toolServerFetch({ allow: undefined, resolve: async host => answers[host] ?? [] });
  for (const url of ["https://inside.test/mcp", "https://mixed.test/mcp", "https://metadata.test/", "https://wire.test/", `https://127.0.0.1:${port}/`,
    `http://public.example.test:${port}/mcp`, "https://localhost/mcp", "https://nowhere.test/"]) {
    await expect(fetch(url), url).rejects.toThrow(/tool server/);
  }
  expect(hosts).toEqual([]);
  // A range an admin opened is reachable by address, plain http included.
  const opened = toolServerFetch({ allow: "127.0.0.1", resolve: async () => [] });
  expect((await opened(`http://127.0.0.1:${port}/mcp`)).status).toBe(200);
});

it("does not follow a redirect to another host", async () => {
  const { port } = await listen(() => ({ status: 307, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
  const fetch = toolServerFetch({ allow: "mcp.lan.test", resolve: async () => ["127.0.0.1"] });
  await expect(fetch(`http://mcp.lan.test:${port}/mcp`)).rejects.toThrow("redirect");
});

it("refuses a status a Response cannot carry instead of crashing the process", async () => {
  const { port } = await listen(() => ({ status: 999, body: "x" }));
  const fetch = toolServerFetch({ allow: "mcp.lan.test", resolve: async () => ["127.0.0.1"] });
  await expect(fetch(`http://mcp.lan.test:${port}/mcp`)).rejects.toThrow(/status 999/);
});

it("is what a bot's turn connects remote tool servers through", async () => {
  const { port, hosts } = await listen(() => ({ status: 200, body: "" }));
  app = await createTestApp({ modules: [], config: { env: {} } });
  const connection = await connectMcp(app.ctx, [{ itemId: "x", name: "Local", spec: { transport: "http", url: `http://127.0.0.1:${port}/mcp`, headers: {} } }], {});
  expect(connection.notes).toEqual(["The Local tools are not available right now: the server could not be reached."]);
  expect(hosts).toEqual([]);
  await connection.close();
});

it("caches DNS lookups with TTL and bounded LRU eviction inside ToolServerGuard and toolServerFetch", async () => {
  let clock = 1_000;
  const lookups: string[] = [];
  const guard = new ToolServerGuard({
    allow: "mcp.lan.test",
    selfAddresses: ["127.0.0.1"],
    now: () => clock,
    cacheMs: 30_000,
    maxCacheEntries: 2,
    resolve: async (host) => {
      lookups.push(host);
      return ["93.184.215.14"];
    },
  });

  expect(await guard.addressFor("a.example.test")).toBe("93.184.215.14");
  expect(await guard.addressFor("a.example.test")).toBe("93.184.215.14");
  expect(lookups).toEqual(["a.example.test"]);

  // Add b, touch a, add c -> b is least-recently-used and evicted.
  await guard.addressFor("b.example.test");
  await guard.addressFor("a.example.test");
  await guard.addressFor("c.example.test");
  expect(guard.cachedHosts).toBe(2);
  expect(lookups).toEqual(["a.example.test", "b.example.test", "c.example.test"]);

  // a is still cached, b was evicted and must re-resolve.
  await guard.addressFor("a.example.test");
  expect(lookups).toEqual(["a.example.test", "b.example.test", "c.example.test"]);
  await guard.addressFor("b.example.test");
  expect(lookups).toEqual(["a.example.test", "b.example.test", "c.example.test", "b.example.test"]);

  // After TTL expires, cached host resolves again.
  clock += 30_000;
  await guard.addressFor("b.example.test");
  expect(lookups).toEqual(["a.example.test", "b.example.test", "c.example.test", "b.example.test", "b.example.test"]);

  // Shared guard memoization reuses the same instance for identical allow strings.
  expect(sharedToolServerGuard("shared.example.test")).toBe(sharedToolServerGuard("shared.example.test"));
  expect(sharedToolServerGuard("shared.example.test")).not.toBe(sharedToolServerGuard("other.example.test"));

  // toolServerFetch caches DNS across consecutive requests within TTL.
  const { port } = await listen(() => ({ status: 200, body: "ok" }));
  const fetchLookups: string[] = [];
  const fetch = toolServerFetch({
    allow: "cached.lan.test",
    now: () => clock,
    cacheMs: 30_000,
    resolve: async (host) => { fetchLookups.push(host); return ["127.0.0.1"]; },
  });
  expect((await fetch(`http://cached.lan.test:${port}/one`)).status).toBe(200);
  expect((await fetch(`http://cached.lan.test:${port}/two`)).status).toBe(200);
  expect(fetchLookups).toEqual(["cached.lan.test"]);
  clock += 30_000;
  expect((await fetch(`http://cached.lan.test:${port}/three`)).status).toBe(200);
  expect(fetchLookups).toEqual(["cached.lan.test", "cached.lan.test"]);
});

it("caches credential-scoped MCP clients, invalidates on install.changed and idle TTL, and closes cleanly", async () => {
  let clock = 10_000;
  const events = createEventBus();
  const shutdowns: Array<() => Promise<void> | void> = [];
  const cache = new McpClientCache({
    ttlMs: 60_000,
    maxEntries: 2,
    now: () => clock,
    events,
    onShutdown: (fn) => shutdowns.push(fn),
  });

  // Key is deterministic across header order and never leaks credentials.
  const keyA = mcpCacheKey("https://mcp.example.test", { Authorization: "Bearer secret-1", "X-Org": "acme" });
  const keyA2 = mcpCacheKey("https://mcp.example.test", { "X-Org": "acme", Authorization: "Bearer secret-1" });
  const keyB = mcpCacheKey("https://mcp.example.test", { Authorization: "Bearer secret-2", "X-Org": "acme" });
  expect(keyA).toBe(keyA2);
  expect(keyA).not.toBe(keyB);
  expect(keyA).not.toContain("secret-1");

  const created: Array<{ id: number; closed: boolean; toolsCalls: number }> = [];
  const makeConnect = (label: string) => vi.fn(async () => {
    const rec = { id: created.length + 1, closed: false, toolsCalls: 0 };
    created.push(rec);
    return {
      async tools(): Promise<ToolSet> {
        rec.toolsCalls++;
        return { [label]: { description: label } as unknown as ToolSet[string] };
      },
      async close() {
        rec.closed = true;
      },
    };
  });

  // Concurrent acquires coalesce into one client connection + tools() call.
  const connectA = makeConnect("toolA");
  const [l1, l2] = await Promise.all([
    cache.acquire({ itemId: "item-a", url: "https://mcp.example.test", headers: { Authorization: "Bearer secret-1" } }, connectA),
    cache.acquire({ itemId: "item-a", url: "https://mcp.example.test", headers: { Authorization: "Bearer secret-1" } }, connectA),
  ]);
  expect(connectA).toHaveBeenCalledTimes(1);
  expect(l1.client).toBe(l2.client);
  expect(created[0]!.toolsCalls).toBe(1);

  // Different credentials get a completely separate client.
  const connectB = makeConnect("toolB");
  const lB = await cache.acquire({ itemId: "item-b", url: "https://mcp.example.test", headers: { Authorization: "Bearer secret-2" } }, connectB);
  expect(connectB).toHaveBeenCalledTimes(1);
  expect(lB.client).not.toBe(l1.client);

  // install.changed for item-a evicts item-a, defers close until active leases release, and leaves item-b untouched.
  events.publish({ type: "install.changed", itemId: "item-a" });
  expect(created[0]!.closed).toBe(false);
  expect(created[1]!.closed).toBe(false);
  await l1.release();
  expect(created[0]!.closed).toBe(false);
  await l2.release();
  expect(created[0]!.closed).toBe(true);
  expect(created[1]!.closed).toBe(false);

  // TTL expiration closes idle entry and reconnects on next acquire.
  await lB.release();
  clock += 60_000;
  const lB2 = await cache.acquire({ itemId: "item-b", url: "https://mcp.example.test", headers: { Authorization: "Bearer secret-2" } }, connectB);
  expect(connectB).toHaveBeenCalledTimes(2);
  expect(created[1]!.closed).toBe(true);
  expect(created[2]!.closed).toBe(false);

  // Failed connect is not retained in cache.
  let failOnce = true;
  const flakyConnect = async () => {
    if (failOnce) { failOnce = false; throw new Error("boom"); }
    return (await makeConnect("recovered")());
  };
  await expect(cache.acquire({ itemId: "item-c", url: "https://flaky.example.test", headers: {} }, flakyConnect)).rejects.toThrow("boom");
  // It is left alone for the backoff, then tried again.
  await expect(cache.acquire({ itemId: "item-c", url: "https://flaky.example.test", headers: {} }, flakyConnect)).rejects.toBeInstanceOf(McpServerBackingOff);
  clock += 15_000;
  const recovered = await cache.acquire({ itemId: "item-c", url: "https://flaky.example.test", headers: {} }, flakyConnect);
  expect(recovered.tools).toHaveProperty("recovered");

  // Shutdown hook closes all tracked clients cleanly.
  expect(shutdowns).toHaveLength(1);
  await shutdowns[0]!();
  expect(created[2]!.closed).toBe(true);
  expect(created[3]!.closed).toBe(true);
  expect(cache.size).toBe(0);
  await lB2.release();
  await recovered.release();
});
