import { afterEach, expect, it } from "vitest";
import { keys, newId, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../app.ts";
import { peerUrl, WAKE_PATH, wakeSender } from "./event-wake.ts";

const apps: BotyardApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function appWithPresence() {
  const created = await createTestApp({ eventPresence: true, modules: [], config: { env: { BOTYARD_PEER_URL: "http://10.0.0.9:8787" } } });
  apps.push(created);
  const got: WorkspaceEvent[] = [];
  created.ctx.events.subscribe((event) => got.push(event));
  return { ...created, got };
}

function signed(app: BotyardApp, payload: unknown, signature?: string) {
  const body = JSON.stringify(payload);
  return app.app.request(WAKE_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-botyard-signature": signature ?? app.ctx.secrets.sign("events.wake", body) },
    body,
  });
}

it("reads the records a signed wake-up names and delivers their events", async () => {
  const self = await appWithPresence();
  const { got } = self;
  const sk = keys.workspaceEvent(newId("evt"));
  await self.ctx.docs.put(keys.workspaceEvents, sk, { host: "host_peer", v: 2, events: [{ type: "conversation.changed", conversationId: "c1" }] });
  const response = await signed(self, { from: "host_peer", keys: [sk], at: Date.now() });
  expect(response.status).toBe(204);
  await expect.poll(() => got).toEqual([{ type: "conversation.changed", conversationId: "c1" }]);
  // The same wake-up again delivers nothing new.
  expect((await signed(self, { from: "host_peer", keys: [sk], at: Date.now() })).status).toBe(204);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(got).toHaveLength(1);
});

it("refuses unsigned, stale and malformed wake-ups without needing a signed-in user", async () => {
  const created = await appWithPresence();
  const sk = keys.workspaceEvent(newId("evt"));
  const unsigned = await signed(created, { from: "host_peer", keys: [sk], at: Date.now() }, "k1.x.bad");
  expect(unsigned.status).toBe(403);
  expect((await unsigned.json()).error.message).toMatch(/not signed/);
  const stale = await signed(created, { from: "host_peer", keys: [sk], at: Date.now() - 120_000 });
  expect(stale.status).toBe(403);
  expect((await signed(created, { from: "host_peer", keys: ["../etc"], at: Date.now() })).status).toBe(400);
  expect((await signed(created, { from: "host peer", keys: [], at: Date.now() })).status).toBe(400);
  const big = await created.app.request(WAKE_PATH, { method: "POST", headers: { "x-botyard-signature": "k1.x.y" }, body: "x".repeat(70_000) });
  expect(big.status).toBe(413);
  const chunked = await created.app.request(WAKE_PATH, {
    method: "POST",
    headers: { "x-botyard-signature": "k1.x.y" },
    body: new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(16_384)); } }),
    duplex: "half",
  } as RequestInit);
  expect(chunked.status).toBe(413);
});

it("has no wake-up route without presence", async () => {
  const created = await createTestApp({ modules: [] });
  apps.push(created);
  expect((await created.app.request(WAKE_PATH, { method: "POST", body: "{}" })).status).not.toBe(204);
});

it("signs what it sends so the receiving route accepts it", async () => {
  const created = await appWithPresence();
  const sk = keys.workspaceEvent(newId("evt"));
  await created.ctx.docs.put(keys.workspaceEvents, sk, { host: "host_peer", v: 2, event: { type: "conversation.changed", conversationId: "c2" } });
  const send = wakeSender(created.ctx.secrets, Date.now, async (input, init) => created.app.request(String(input).replace("http://10.0.0.9:8787", ""), init));
  expect(await send("http://10.0.0.9:8787", { from: "host_peer", keys: [sk] })).toBe(true);
  await expect.poll(() => created.got).toEqual([{ type: "conversation.changed", conversationId: "c2" }]);
});

it("finds this process's address for wake-ups", () => {
  const interfaces = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [{ address: "fe80::1", family: "IPv6", internal: false }, { address: "10.1.2.3", family: "IPv4", internal: false }],
  } as unknown as ReturnType<typeof import("node:os").networkInterfaces>;
  expect(peerUrl({}, 8787, interfaces)).toBe("http://10.1.2.3:8787");
  expect(peerUrl({ BOTYARD_PEER_URL: "https://pod-1.botyard:8443/" }, 8787, interfaces)).toBe("https://pod-1.botyard:8443");
  expect(peerUrl({ BOTYARD_PEER_URL: "off" }, 8787, interfaces)).toBeUndefined();
  expect(peerUrl({}, 8787, { lo: interfaces.lo })).toBeUndefined();
  expect(() => peerUrl({ BOTYARD_PEER_URL: "ftp://x" }, 8787, interfaces)).toThrow(/http/);
});
