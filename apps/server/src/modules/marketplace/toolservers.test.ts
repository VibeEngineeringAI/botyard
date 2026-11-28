import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { connectMcp } from "../chat/tools.ts";
import { toolServerFetch } from "./toolservers.ts";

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
