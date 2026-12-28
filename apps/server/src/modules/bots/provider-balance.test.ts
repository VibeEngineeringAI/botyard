import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { idTimePart, keys, type RoutingDecision } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import modelsModule from "../models/index.ts";
import bots from "./index.ts";

const START = Date.UTC(2026, 11, 28, 12);
let now = START;
let server: BotyardApp;

beforeEach(async () => {
  now = START;
  server = await createTestApp({ modules: [bots, modelsModule], now: () => now, config: { env: { BOTYARD_SEED: "off" } } });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
});

const send = (method: string, path: string, body: object) =>
  server.app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const create = async (body: object) => (await (await send("POST", "/api/providers", body)).json()) as { id: string; monthlyBudgetUsd?: number };
const balance = async (id: string) => {
  const response = await server.app.request(`/api/providers/${id}/balance`);
  expect(response.status).toBe(200);
  return response.json();
};
const openRouter = () => create({ name: "OpenRouter", kind: "openrouter", apiKey: "sk-or-fixture" });

/** Answers OpenRouter's two routes; a number is an HTTP status. */
function answers(replies: { key: object | number; credits: object | number }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const reply = String(input).endsWith("/key") ? replies.key : replies.credits;
    return typeof reply === "number" ? Response.json({ error: { message: "sk-or-fixture refused" } }, { status: reply }) : Response.json({ data: reply });
  });
}

let serial = 0;
async function call(provider: string, over: Partial<RoutingDecision> = {}) {
  const chosen = { provider, model: "some-model" };
  await server.ctx.services.models!.record({
    id: `dec_${idTimePart(now)}${String(++serial).padStart(16, "0")}`, at: now, task: "chat", botId: "b_1", conversationId: "conv_1", userId: "usr_1",
    chosen, attempts: [{ ...chosen, ok: true }], inputTokens: 100, outputTokens: 10, ...over,
  } as RoutingDecision);
}

it("reports the budget that blocks an OpenRouter key first, and the account's credit", async () => {
  const { id } = await openRouter();
  const fetched = answers({
    key: { limit: 100, limit_remaining: 90, limit_reset: "monthly", effective_budget: { limit_usd: 50, remaining_usd: 12.4, reset_interval: "weekly" } },
    credits: { total_credits: 100, total_usage: 68.75 },
  });
  expect(await balance(id)).toEqual({ limit: { limitUsd: 50, remainingUsd: 12.4, resets: "weekly" }, creditUsd: 31.25 });
  expect(fetched.mock.calls.map(([url]) => String(url)).sort()).toEqual(["https://openrouter.ai/api/v1/credits", "https://openrouter.ai/api/v1/key"]);
  for (const [, init] of fetched.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-or-fixture");
});

it("falls back to the key's own limit, tells no limit from an unknown one, and credit a key may not read", async () => {
  const { id } = await openRouter();
  answers({ key: { limit: 20, limit_remaining: 0, limit_reset: null }, credits: 403 });
  expect(await balance(id)).toEqual({ limit: { limitUsd: 20, remainingUsd: 0, resets: null }, creditUsd: null });
  now += 61_000;
  answers({ key: { limit: null, limit_remaining: null, limit_reset: null, effective_budget: null }, credits: 403 });
  expect(await balance(id)).toEqual({ limit: null, creditUsd: null });
});

it("asks OpenRouter once a minute, and again at once after a problem or a changed key", async () => {
  const { id } = await openRouter();
  const good = { key: { limit: 20, limit_remaining: 5, limit_reset: null }, credits: 403 };
  const down = answers({ key: 500, credits: 500 });
  expect(await balance(id)).toEqual({ problem: "Could not read the key's limit or the account's credit from OpenRouter." });
  down.mockRestore();
  const fetched = answers(good);
  await Promise.all([balance(id), balance(id)]);
  await balance(id);
  expect(fetched).toHaveBeenCalledTimes(2);
  await send("PATCH", `/api/providers/${id}`, { apiKey: "sk-or-other" });
  await balance(id);
  expect(fetched).toHaveBeenCalledTimes(4);
  now += 61_000;
  await balance(id);
  expect(fetched).toHaveBeenCalledTimes(6);
});

it("says a key was rejected without repeating it, and asks nothing without one", async () => {
  const { id } = await openRouter();
  const fetched = answers({ key: 401, credits: 401 });
  expect(await balance(id)).toEqual({ problem: "OpenRouter rejected the API key." });
  fetched.mockRejectedValue(new Error("connect failed with sk-or-fixture"));
  expect(JSON.stringify(await balance(id))).not.toContain("sk-or-fixture");
  fetched.mockClear();
  const bare = await create({ name: "No key", kind: "openrouter" });
  expect(await balance(bare.id)).toEqual({});
  expect(fetched).not.toHaveBeenCalled();
});

it("compares a monthly budget with this month's recorded spend at that provider only", async () => {
  const fetched = vi.spyOn(globalThis, "fetch");
  const openai = await create({ name: "OpenAI", kind: "openai", apiKey: "sk-fixture", monthlyBudgetUsd: 50 });
  const anthropic = await create({ name: "Anthropic", kind: "anthropic", apiKey: "sk-ant-fixture" });
  expect(openai.monthlyBudgetUsd).toBe(50);
  expect(await balance(openai.id)).toEqual({ budget: { limitUsd: 50, spentUsd: 0, unpricedRequests: 0 } });
  await call(openai.id, { costUsd: 1.5 });
  await call(openai.id, { costUsd: 2 });
  await call(openai.id);
  await call(anthropic.id, { costUsd: 9 });
  expect(await balance(openai.id)).toEqual({ budget: { limitUsd: 50, spentUsd: 3.5, unpricedRequests: 1 } });
  expect(await balance(anthropic.id)).toEqual({});

  now = Date.UTC(2027, 0, 1, 0, 1);
  expect(await balance(openai.id)).toEqual({ budget: { limitUsd: 50, spentUsd: 0, unpricedRequests: 0 } });
  // The key stays on the server: no vendor is asked for a figure it does not give.
  expect(fetched).not.toHaveBeenCalled();
});

it("keeps a budget through other edits, removes it with null, and refuses one that is not an amount", async () => {
  const { id } = await create({ name: "OpenAI", kind: "openai", apiKey: "sk-fixture", monthlyBudgetUsd: 50 });
  expect((await (await send("PATCH", `/api/providers/${id}`, { name: "Renamed" })).json()).monthlyBudgetUsd).toBe(50);
  for (const monthlyBudgetUsd of [0, -1, "50"]) expect((await send("PATCH", `/api/providers/${id}`, { monthlyBudgetUsd })).status).toBe(400);
  expect(await (await send("PATCH", `/api/providers/${id}`, { monthlyBudgetUsd: null })).json()).not.toHaveProperty("monthlyBudgetUsd");
  expect((await server.ctx.docs.get(keys.workspace, keys.provider(id)))!.data).not.toHaveProperty("monthlyBudgetUsd");
  expect(await balance(id)).toEqual({});
});

it("is for admins only, and not found for a provider that is not there", async () => {
  const { id } = await create({ name: "OpenAI", kind: "openai", monthlyBudgetUsd: 50 });
  const member = { [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "usr_m", role: "member" }) };
  expect((await server.app.request(`/api/providers/${id}/balance`, { headers: member })).status).toBe(403);
  expect((await server.app.request("/api/providers/prv_gone/balance")).status).toBe(404);
});
