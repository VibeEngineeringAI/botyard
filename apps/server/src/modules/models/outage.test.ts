import { afterEach, expect, it, vi } from "vitest";
import { keys, type ModelOutage, type ModelOutageNotification, type Provider, type RoutingDecision, type WorkspaceEvent } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import modelsModule from "./index.ts";

const T0 = Date.UTC(2026, 11, 18, 15);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let now = T0;
let app: BotyardApp;
afterEach(async () => { vi.restoreAllMocks(); await app.close(); });

async function setup() {
  now = T0;
  app = await createTestApp({ modules: [modelsModule], testViewers: true, now: () => now, config: { env: { BOTYARD_SEED: "off" } } });
  const alerts: ModelOutageNotification[] = [];
  const events: WorkspaceEvent[] = [];
  app.ctx.services.notifications = { notifyPendingAction: async () => {}, notifyModelOutage: async (event) => void alerts.push(event) };
  app.ctx.onShutdown(app.ctx.events.subscribe((event) => void events.push(event)));
  const provider = (id: string, name: string, updatedAt = T0 - HOUR) =>
    app.ctx.docs.put<Provider>(keys.workspace, keys.provider(id), { id, name, kind: "openai", headers: {}, createdAt: T0 - HOUR, updatedAt });
  await provider("p_ant", "Anthropic");
  await provider("p_oai", "OpenAI");
  let calls = 0;
  /** One model call: which providers were tried, and what each answered ("ok" or a failure category). */
  const call = (attempts: Record<string, string>, conversationId = `conv_${calls}`) => {
    const tried = Object.entries(attempts).map(([id, result]) => ({ provider: id, model: "m", ok: result === "ok", ...(result === "ok" ? {} : { error: result }) }));
    const decision: RoutingDecision = {
      id: `dec_${String(++calls).padStart(6, "0")}`, at: now, task: "chat", botId: "b", conversationId,
      chosen: { provider: tried.at(-1)!.provider, model: "m" }, attempts: tried, inputTokens: 0, outputTokens: 0,
    };
    return app.ctx.services.models!.record(decision);
  };
  const down = async () => ((await (await app.app.request("/api/models/outage")).json()) as ModelOutage).providers;
  return { alerts, events, provider, call, down };
}

it("reports a rejected key on the second unanswered call, once, with the time of the first", async () => {
  const { alerts, events, call, down } = await setup();
  await call({ p_ant: "auth" });
  expect(await down()).toEqual([]);
  now += 1000;
  await call({ p_ant: "auth" });
  expect(await down()).toEqual([{ providerId: "p_ant", name: "Anthropic", reason: "auth", since: T0 }]);
  expect(alerts).toEqual([{ kind: "model_outage", at: now, providers: [{ name: "Anthropic", reason: "auth" }] }]);
  now += 2 * MINUTE;
  await call({ p_ant: "auth" });
  expect(alerts).toHaveLength(1);
  expect(events.filter((event) => event.type === "model-outage.changed")).toHaveLength(1);
});

it("gives failures that may pass three calls and five minutes", async () => {
  const { call, down } = await setup();
  for (let i = 0; i < 4; i++) await call({ p_oai: "rate_limited" });
  expect(await down()).toEqual([]);
  now += 5 * MINUTE;
  await call({ p_oai: "rate_limited" });
  expect(await down()).toMatchObject([{ providerId: "p_oai", reason: "rate_limited" }]);
});

it("says nothing while another model answers, and clears only the provider that answered", async () => {
  const { alerts, call, down } = await setup();
  for (let i = 0; i < 5; i++) await call({ p_ant: "auth", p_oai: "ok" });
  expect(await down()).toEqual([]);
  for (let i = 0; i < 2; i++) await call({ p_ant: "auth", p_oai: "no_credit" });
  expect((await down()).map((p) => p.providerId)).toEqual(["p_ant", "p_oai"]);
  await call({ p_oai: "ok" });
  expect((await down()).map((p) => p.providerId)).toEqual(["p_ant"]);
  expect(alerts).toHaveLength(1);
});

it("starts again after an answer in between, and after an admin changes the provider", async () => {
  const { provider, call, down } = await setup();
  await call({ p_ant: "auth" });
  await call({ p_ant: "ok" });
  await call({ p_ant: "auth" });
  expect(await down()).toEqual([]);
  await call({ p_ant: "auth" });
  expect(await down()).toHaveLength(1);
  now += MINUTE;
  await provider("p_ant", "Anthropic", now);
  app.ctx.events.publish({ type: "models.changed" });
  expect(await down()).toEqual([]);
  now += 1000;
  await call({ p_ant: "auth" });
  expect(await down()).toEqual([]);
  await call({ p_ant: "auth" });
  expect(await down()).toMatchObject([{ since: now }]);
});

it("ignores stopped calls and one conversation's refused request", async () => {
  const { call, down } = await setup();
  for (let i = 0; i < 4; i++) {
    await call({ p_ant: "auth", p_oai: "aborted" });
    await call({ p_oai: "bad_request" }, "conv_same");
    now += 3 * MINUTE;
  }
  expect(await down()).toEqual([]);
  for (let i = 0; i < 3; i++) await call({ p_oai: "bad_request" });
  expect(await down()).toMatchObject([{ providerId: "p_oai", reason: "bad_request" }]);
});

it("repeats the alert daily while it lasts, and waits an hour before a new outage alerts", async () => {
  const { alerts, call } = await setup();
  const fail = async () => { await call({ p_ant: "auth" }); await call({ p_ant: "auth" }); };
  await fail();
  now += 23 * HOUR;
  await fail();
  expect(alerts).toHaveLength(1);
  now += HOUR;
  await fail();
  expect(alerts).toHaveLength(2);
  await call({ p_ant: "ok" });
  now += 30 * MINUTE;
  await fail();
  expect(alerts).toHaveLength(2);
  now += 30 * MINUTE;
  await fail();
  expect(alerts).toHaveLength(3);
});

it("alerts once when calls fail at the same moment", async () => {
  const { alerts, call, down } = await setup();
  await Promise.all(Array.from({ length: 5 }, () => call({ p_ant: "auth", p_oai: "auth" })));
  expect(await down()).toHaveLength(2);
  expect(alerts).toHaveLength(1);
});

it("forgets a provider nobody has called for three days", async () => {
  const { call, down } = await setup();
  await call({ p_ant: "auth" });
  await call({ p_ant: "auth" });
  now += 72 * HOUR;
  expect(await down()).toEqual([]);
});

it("is for admins only and never throws into a turn", async () => {
  const { call } = await setup();
  const member = JSON.stringify({ userId: "u", role: "member", name: "M", email: "m@example.test", via: "session" });
  const { TEST_VIEWER_HEADER } = await import("../../lib/auth.ts");
  expect((await app.app.request("/api/models/outage", { headers: { [TEST_VIEWER_HEADER]: member } })).status).toBe(403);
  vi.spyOn(app.ctx.docs, "get").mockRejectedValue(new Error("store is down"));
  await expect(call({ p_ant: "auth" })).resolves.toBeUndefined();
});
