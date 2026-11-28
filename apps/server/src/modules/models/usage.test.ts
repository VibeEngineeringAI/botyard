import { afterEach, describe, expect, it, vi } from "vitest";
import {
  idTime,
  idTimePart,
  keys,
  MemoryDocumentStore,
  type Conversation,
  type RoutingDecision,
  type TaskKind,
  type UsageCounters,
  type UsageReport,
  type UsageRow,
  type UsageSubjectMonth,
} from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import { TEST_VIEWER_HEADER } from "../../lib/auth.ts";
import modelsModule from "./index.ts";
import { retentionDays } from "./routing-log.ts";
import { HOURLY_DAYS, usageStore } from "./usage.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Wednesday 25 November 2026, 13:30 UTC. */
const START = Date.UTC(2026, 10, 25, 13, 30);
let now = START;
const apps: BotyardApp[] = [];

async function setup(options: { docs?: MemoryDocumentStore; retention?: number } = {}) {
  const app = await createTestApp({
    modules: [modelsModule],
    now: () => now,
    ...(options.docs ? { docs: options.docs } : {}),
    config: { env: { BOTYARD_SEED: "off", BOTYARD_ROUTING_RETENTION_DAYS: String(options.retention ?? 30) } },
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  vi.restoreAllMocks();
  now = START;
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

let serial = 0;
function decision(at: number, over: Partial<RoutingDecision> = {}): RoutingDecision {
  const chosen = over.chosen ?? { provider: "prv_anthropic", model: "claude-haiku-5-5" };
  return {
    id: `dec_${idTimePart(at)}${String(++serial).padStart(16, "0")}`,
    at,
    task: "chat",
    botId: "b_atlas",
    conversationId: "conv_1",
    userId: "usr_ana",
    chosen,
    attempts: [{ ...chosen, ok: true }],
    inputTokens: 1000,
    outputTokens: 200,
    ...over,
  };
}

/** The same sums, worked out from the decisions themselves. */
function sumOf(list: RoutingDecision[]): UsageCounters {
  const sum: UsageCounters = { requests: 0, failed: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0 };
  for (const d of list) {
    sum.requests++;
    if (!d.attempts.some((a) => a.ok)) sum.failed++;
    sum.inputTokens += d.inputTokens ?? 0;
    sum.cacheReadTokens += d.cacheReadTokens ?? 0;
    sum.cacheWriteTokens += d.cacheWriteTokens ?? 0;
    sum.outputTokens += d.outputTokens ?? 0;
    if (d.costUsd !== undefined) {
      sum.costUsd += d.costUsd;
      if (d.costEstimated) sum.estimatedUsd += d.costUsd;
    } else if ((d.inputTokens ?? 0) + (d.outputTokens ?? 0) > 0) {
      sum.unpricedRequests++;
      sum.unpricedTokens += (d.inputTokens ?? 0) + (d.outputTokens ?? 0);
    }
  }
  return sum;
}

function total(rows: UsageCounters[]): UsageCounters {
  const sum: UsageCounters = { requests: 0, failed: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd: 0, estimatedUsd: 0, unpricedRequests: 0, unpricedTokens: 0 };
  for (const row of rows) for (const field of Object.keys(sum) as (keyof UsageCounters)[]) sum[field] += row[field];
  return sum;
}

function expectSame(actual: UsageCounters, wanted: UsageCounters) {
  const { costUsd, estimatedUsd, ...counts } = actual;
  const { costUsd: wantedCost, estimatedUsd: wantedEstimated, ...wantedCounts } = wanted;
  expect(counts).toEqual(wantedCounts);
  // Each call's cost is stored to a billionth of a dollar.
  expect(costUsd).toBeCloseTo(wantedCost, 7);
  expect(estimatedUsd).toBeCloseTo(wantedEstimated, 7);
}

async function usage(app: BotyardApp, query: string): Promise<UsageReport> {
  const response = await app.app.request(`/api/usage?${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as UsageReport;
}

async function storedDecisions(app: BotyardApp, query = ""): Promise<RoutingDecision[]> {
  const all: RoutingDecision[] = [];
  let cursor: string | undefined;
  do {
    const page = (await (await app.app.request(`/api/routing/decisions?limit=100${query}${cursor ? `&cursor=${cursor}` : ""}`)).json()) as { items: RoutingDecision[]; cursor?: string };
    all.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return all;
}

const counterOnly = ({ period: _p, userId: _u, botId: _b, provider: _pr, model: _m, task: _t, ...rest }: UsageRow): UsageCounters => rest;

/** A varied month: three people and nobody, three bots, three models (one unpriced, one whose provider reports cost), every kind of task. */
async function recordVaried(app: BotyardApp, count = 240): Promise<RoutingDecision[]> {
  const tasks: TaskKind[] = ["chat", "tool-use", "unattended", "title", "classify", "route", "summarize", "review", "instruct"];
  const models = [
    { provider: "prv_anthropic", model: "claude-haiku-5-5" },
    { provider: "prv_openai", model: "gpt-5.4-mini" },
    { provider: "prv_openrouter", model: "deepseek/deepseek-v4" },
  ];
  const record = app.ctx.services.models!.record;
  for (let i = 0; i < count; i++) {
    const at = START - (i % 40) * 17 * HOUR - i * 1000;
    const chosen = models[i % 3]!;
    const failed = i % 29 === 0;
    const task = tasks[i % tasks.length]!;
    await record(decision(at, {
      task,
      botId: ["b_atlas", "b_juno", "b_sol"][i % 5 % 3]!,
      userId: task === "unattended" ? undefined : ["usr_ana", "usr_ben", "usr_cy"][i % 7 % 3],
      conversationId: `conv_${i % 6}`,
      chosen,
      attempts: [{ ...chosen, ok: !failed }],
      inputTokens: failed ? 0 : 900 + i * 37,
      outputTokens: failed ? 0 : 40 + i * 3,
      ...(i % 4 === 0 && !failed ? { cacheReadTokens: 600 + i, cacheWriteTokens: i % 8 === 0 ? 120 : 0 } : {}),
      // OpenAI has no prices here: tokens but no cost. Anthropic is estimated from the price list, OpenRouter reports.
      ...(chosen.provider === "prv_openai" || failed ? {} : { costUsd: 0.000_123_456_789 * (i + 1), costEstimated: chosen.provider === "prv_anthropic" }),
    }));
  }
  return storedDecisions(app);
}

describe("usage totals", () => {
  it("equal the sum of the stored decisions, for every range, split and grouping", async () => {
    const app = await setup();
    const stored = await recordVaried(app);
    expect(stored).toHaveLength(240);
    const first = new Date(Math.min(...stored.map((d) => idTime(d.id)))).toISOString().slice(0, 10);
    const range = `from=${first}&to=2026-11-25`;

    for (const bucket of ["day", "month", "all"]) {
      const everything = await usage(app, `${range}&bucket=${bucket}`);
      expectSame(total(everything.rows), sumOf(stored));
    }
    // Per day: each day's row is that day's decisions.
    const byDay = await usage(app, `${range}&bucket=day`);
    for (const row of byDay.rows) expectSame(counterOnly(row), sumOf(stored.filter((d) => new Date(idTime(d.id)).toISOString().slice(0, 10) === row.period)));
    expect(byDay.rows.length).toBeGreaterThan(20);

    const person = (d: RoutingDecision) => d.userId ?? d.ownerId ?? null;
    const groupings: [string, (row: UsageRow) => (d: RoutingDecision) => boolean][] = [
      ["user", (row) => (d) => person(d) === row.userId],
      ["bot", (row) => (d) => d.botId === row.botId],
      ["model", (row) => (d) => d.chosen.provider === row.provider && d.chosen.model === row.model],
      ["provider", (row) => (d) => d.chosen.provider === row.provider],
      ["task", (row) => (d) => d.task === row.task],
      ["user,bot,task", (row) => (d) => person(d) === row.userId && d.botId === row.botId && d.task === row.task],
    ];
    for (const [by, matches] of groupings) {
      for (const bucket of ["all", "day"]) {
        const grouped = await usage(app, `${range}&bucket=${bucket}&by=${by}`);
        expectSame(total(grouped.rows), sumOf(stored));
        for (const row of grouped.rows) {
          const mine = stored.filter(matches(row)).filter((d) => row.period === undefined || new Date(idTime(d.id)).toISOString().slice(0, 10) === row.period);
          expectSame(counterOnly(row), sumOf(mine));
        }
      }
    }
    expect((await usage(app, `${range}&bucket=all&by=user`)).rows.map((r) => r.userId).sort()).toEqual([null, "usr_ana", "usr_ben", "usr_cy"].sort());

    // Filters narrow the same figures.
    const filtered = await usage(app, `${range}&bucket=all&by=task&userId=usr_ben&botId=b_juno&provider=prv_anthropic`);
    expectSame(total(filtered.rows), sumOf(stored.filter((d) => d.userId === "usr_ben" && d.botId === "b_juno" && d.chosen.provider === "prv_anthropic")));
    const nobody = await usage(app, `${range}&bucket=all&userId=none`);
    expectSame(total(nobody.rows), sumOf(stored.filter((d) => !d.userId)));
    expect(nobody.rows[0]!.requests).toBeGreaterThan(0);

    // A partial month is read from its days, a whole one from its month documents: same answer.
    const november = stored.filter((d) => new Date(idTime(d.id)).toISOString().startsWith("2026-11"));
    expectSame(total((await usage(app, "from=2026-11-01&to=2026-11-30&bucket=all")).rows), sumOf(november));
    expectSame(total((await usage(app, "from=2026-11-02&to=2026-11-25&bucket=day")).rows), sumOf(november.filter((d) => new Date(idTime(d.id)).getUTCDate() >= 2)));
  });

  it("split the last days by hour, and what a person or a bot used this month is one read", async () => {
    const app = await setup();
    const stored = await recordVaried(app);
    const hourly = await usage(app, "from=2026-11-24&to=2026-11-25&bucket=hour&by=bot");
    expect(hourly.hourlyDays).toBe(HOURLY_DAYS);
    const lastTwoDays = stored.filter((d) => idTime(d.id) >= Date.UTC(2026, 10, 24));
    expectSame(total(hourly.rows), sumOf(lastTwoDays));
    for (const row of hourly.rows) {
      expect(row.period).toMatch(/^2026-11-2[45]T\d\d$/);
      expectSame(counterOnly(row), sumOf(lastTwoDays.filter((d) => d.botId === row.botId && new Date(idTime(d.id)).toISOString().slice(0, 13) === row.period)));
    }

    const get = vi.spyOn(app.ctx.docs, "get");
    const query = vi.spyOn(app.ctx.docs, "query");
    const ana = (await (await app.app.request("/api/usage/subjects/user/usr_ana")).json()) as UsageSubjectMonth;
    expect([get.mock.calls.length, query.mock.calls.length]).toEqual([1, 0]);
    const anaInNovember = stored.filter((d) => d.userId === "usr_ana" && new Date(idTime(d.id)).toISOString().startsWith("2026-11"));
    expect(ana).toMatchObject({ kind: "user", id: "usr_ana", month: "2026-11" });
    expectSame(ana.total, sumOf(anaInNovember));
    expectSame(ana.days["25"]!, sumOf(anaInNovember.filter((d) => new Date(idTime(d.id)).getUTCDate() === 25)));
    expectSame(total(Object.values(ana.days)), ana.total);

    const juno = (await (await app.app.request("/api/usage/subjects/bot/b_juno?month=2026-10")).json()) as UsageSubjectMonth;
    expectSame(juno.total, sumOf(stored.filter((d) => d.botId === "b_juno" && new Date(idTime(d.id)).toISOString().startsWith("2026-10"))));
    expect(juno.total.requests).toBeGreaterThan(0);
    expect(((await (await app.app.request("/api/usage/subjects/user/usr_nobody")).json()) as UsageSubjectMonth).total.requests).toBe(0);
  });

  it("outlive the decisions, and a year is read from month documents without touching a decision", async () => {
    const app = await setup({ retention: 3 });
    const record = app.ctx.services.models!.record;
    const made: RoutingDecision[] = [];
    // One call a week for most of a year.
    for (let week = 0; week < 48; week++) {
      now = START + week * 7 * DAY;
      const d = decision(now, { costUsd: 0.01 * (week + 1), costEstimated: true, botId: week % 2 ? "b_atlas" : "b_juno" });
      made.push(d);
      await record(d);
    }
    now += DAY;
    expect((await storedDecisions(app)).map((d) => d.id)).toEqual([made.at(-1)!.id]);

    const query = vi.spyOn(app.ctx.docs, "query");
    const year = await usage(app, "from=2026-11-01&to=2027-10-31&bucket=month&by=bot");
    expectSame(total(year.rows), sumOf(made));
    expect(new Set(year.rows.map((r) => r.period)).size).toBe(12);
    expect(query.mock.calls).toHaveLength(12);
    expect(query.mock.calls.every(([pk, options]) => pk.startsWith("usage#") && options?.prefix === "m#")).toBe(true);

    // Hourly figures go after a week; the day and the month stay.
    const lastDay = new Date(idTime(made.at(-1)!.id)).toISOString().slice(0, 10);
    expect((await usage(app, `from=${lastDay}&to=${lastDay}&bucket=hour`)).rows).toHaveLength(1);
    now += (HOURLY_DAYS + 1) * DAY;
    expect(await storedDecisions(app)).toEqual([]);
    expect((await usage(app, `from=${lastDay}&to=${lastDay}&bucket=hour`)).rows).toEqual([]);
    expectSame(total((await usage(app, `from=${lastDay}&to=${lastDay}&bucket=day`)).rows), sumOf([made.at(-1)!]));
    expectSame(total((await usage(app, "from=2026-11-25&to=2027-10-31&bucket=all")).rows), sumOf(made));
  });

  it("count each call once when several server processes record at the same time", async () => {
    const docs = new MemoryDocumentStore({ now: () => now });
    const servers = await Promise.all([setup({ docs }), setup({ docs }), setup({ docs })]);
    const made: RoutingDecision[] = [];
    // Everything lands on the same bot and mostly the same person, so every write contends.
    for (let i = 0; i < 60; i++) made.push(decision(START - i, { userId: i % 5 ? "usr_ana" : "usr_ben", costUsd: 0.001 * (i + 1), costEstimated: true, cacheReadTokens: i }));
    await Promise.all(made.flatMap((d, i) => {
      const record = servers[i % 3]!.ctx.services.models!.record;
      // Every fourth call is offered by two processes at once, as a retried write would be.
      return i % 4 === 0 ? [record(d), servers[(i + 1) % 3]!.ctx.services.models!.record(d)] : [record(d)];
    }));
    const stored = await storedDecisions(servers[0]!);
    expect(stored).toHaveLength(60);
    for (const app of servers) {
      expectSame(total((await usage(app, "from=2026-11-25&to=2026-11-25&bucket=all")).rows), sumOf(stored));
      expectSame(total((await usage(app, "from=2026-11-25&to=2026-11-25&bucket=hour&by=user")).rows), sumOf(stored));
    }
    const atlas = (await (await servers[1]!.app.request("/api/usage/subjects/bot/b_atlas")).json()) as UsageSubjectMonth;
    expectSame(atlas.total, sumOf(stored));
  });

  it("are filled in from decisions that were stored but not counted, and never twice", async () => {
    const app = await setup();
    const record = app.ctx.services.models!.record;
    const log = vi.spyOn(app.ctx, "log");
    const before = [decision(START - 2 * DAY, { costUsd: 0.02, costEstimated: true }), decision(START - DAY, { userId: "usr_ben" })];
    for (const d of before) await record(d);
    // The totals cannot be written for the next three calls: the decisions are stored, the counts are not.
    const transact = vi.spyOn(app.ctx.docs, "transact").mockRejectedValue(new Error("storage is down"));
    const missed = [decision(START - 3 * HOUR, { costUsd: 0.5, costEstimated: false }), decision(START - 2 * HOUR), decision(START - HOUR, { botId: "b_juno", costUsd: 0.25, costEstimated: true })];
    for (const d of missed) await record(d);
    transact.mockRestore();
    expect(log).toHaveBeenCalledWith("models", "Could not add a call to the usage totals yet.");
    expect(await storedDecisions(app)).toHaveLength(5);
    const range = "from=2026-11-20&to=2026-11-25&bucket=all";
    expectSame(total((await usage(app, range)).rows), sumOf(before));

    const store = usageStore(app.ctx, retentionDays(app.ctx));
    expect(await store.checkRecent()).toBe(3);
    expectSame(total((await usage(app, range)).rows), sumOf([...before, ...missed]));
    expect(await store.checkRecent()).toBe(0);
    expect(await store.check(Math.floor(START / DAY) - 30, Math.floor(START / DAY))).toBe(0);
    for (const d of [...before, ...missed]) expect(await store.count(d)).toBe(false);
    expectSame(total((await usage(app, range)).rows), sumOf([...before, ...missed]));
    // The first check covered everything still stored, and says since when figures can exist.
    expect((await usage(app, range)).since).toBe((Math.floor(START / DAY) - 30) * DAY);

    // While one process holds the lease, another does not start a second pass.
    await app.ctx.docs.put(keys.workspace, keys.usageCheckLease, { hostId: "other" }, { expiresAt: now + 60_000 });
    const query = vi.spyOn(app.ctx.docs, "query");
    expect(await store.checkRecent()).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it("count work nobody asked for directly for the person its conversation belongs to", async () => {
    const app = await setup();
    const record = app.ctx.services.models!.record;
    const conversation = (id: string, extra: Partial<Conversation>) =>
      app.ctx.docs.put(keys.workspace, keys.conversation(id), { id, kind: "run", title: "", botIds: ["b_atlas"], maxBotTurns: 3, memberIds: [], createdAt: now, updatedAt: now, ...extra });
    await conversation("conv_routine", { ownerId: "usr_ana" });
    await conversation("conv_dm", { kind: "bot-dm", sourceConversationId: "conv_chat" });
    await conversation("conv_chat", { kind: "direct", ownerId: "usr_ben" });
    await conversation("conv_old", { kind: "direct" });

    const routine = decision(START, { userId: undefined, task: "unattended", conversationId: "conv_routine" });
    const review = decision(START - 1, { userId: undefined, task: "review", conversationId: "conv_chat" });
    const botToBot = decision(START - 2, { userId: undefined, task: "unattended", conversationId: "conv_dm" });
    const orphan = decision(START - 3, { userId: undefined, task: "unattended", conversationId: "conv_old" });
    const deleted = decision(START - 4, { userId: undefined, task: "summarize", conversationId: "conv_gone" });
    const asked = decision(START - 5, { userId: "usr_cy", conversationId: "conv_chat" });
    for (const d of [routine, review, botToBot, orphan, deleted, asked]) await record(d);

    const stored = new Map((await storedDecisions(app)).map((d) => [d.id, d]));
    expect(stored.get(routine.id)).toEqual({ ...routine, ownerId: "usr_ana" });
    expect(stored.get(review.id)!.ownerId).toBe("usr_ben");
    expect(stored.get(botToBot.id)!.ownerId).toBe("usr_ben");
    expect(stored.get(orphan.id)!.ownerId).toBeUndefined();
    expect(stored.get(asked.id)).toEqual(asked);

    const byUser = await usage(app, "from=2026-11-25&to=2026-11-25&bucket=all&by=user,task");
    const requests = Object.fromEntries(byUser.rows.map((row) => [`${row.userId}/${row.task}`, row.requests]));
    expect(requests).toEqual({ "usr_ana/unattended": 1, "usr_ben/review": 1, "usr_ben/unattended": 1, "null/unattended": 1, "null/summarize": 1, "usr_cy/chat": 1 });
    // The call list follows the same attribution.
    expect((await storedDecisions(app, "&userId=usr_ben")).map((d) => d.id).sort()).toEqual([review.id, botToBot.id].sort());
    expect((await storedDecisions(app, "&userId=none")).map((d) => d.id).sort()).toEqual([orphan.id, deleted.id].sort());
  });

  it("say which costs are estimated and which calls have no price", async () => {
    const app = await setup();
    const record = app.ctx.services.models!.record;
    const provider = (id: string, kind: string) => app.ctx.docs.put(keys.workspace, keys.provider(id), { id, kind, name: id });
    await provider("prv_openrouter", "openrouter");
    await provider("prv_anthropic", "anthropic");
    const at = (provider: string, model = "m") => ({ chosen: { provider, model } });

    await record(decision(START, { ...at("prv_openrouter"), costUsd: 0.4, costEstimated: false }));
    await record(decision(START, { ...at("prv_anthropic"), costUsd: 0.2, costEstimated: true }));
    // No price: tokens, but no cost. Not free, unknown.
    await record(decision(START, { ...at("prv_openai"), inputTokens: 5000, outputTokens: 500 }));
    // Nothing was used: a failed call is not an unpriced one.
    await record(decision(START, { ...at("prv_openai"), inputTokens: 0, outputTokens: 0, attempts: [{ provider: "prv_openai", model: "m", ok: false, error: "timeout" }] }));
    // Decisions from before the flag existed: reported when the provider is OpenRouter, estimated otherwise.
    await record(decision(START, { ...at("prv_openrouter"), costUsd: 0.1 }));
    await record(decision(START, { ...at("prv_anthropic"), costUsd: 0.05 }));
    await record(decision(START, { ...at("prv_deleted"), costUsd: 0.01 }));

    const rows = Object.fromEntries((await usage(app, "from=2026-11-25&to=2026-11-25&bucket=all&by=provider")).rows.map((row) => [row.provider, row]));
    expect(rows.prv_openrouter).toMatchObject({ requests: 2, costUsd: 0.5, estimatedUsd: 0, unpricedRequests: 0 });
    expect(rows.prv_anthropic).toMatchObject({ requests: 2, costUsd: 0.25, estimatedUsd: 0.25, unpricedRequests: 0 });
    expect(rows.prv_openai).toMatchObject({ requests: 2, failed: 1, costUsd: 0, estimatedUsd: 0, unpricedRequests: 1, unpricedTokens: 5500, inputTokens: 5000 });
    expect(rows.prv_deleted).toMatchObject({ costUsd: 0.01, estimatedUsd: 0.01 });
  });

  it("charge a model without a price of its own at the provider's published price", async () => {
    const app = await setup();
    const record = app.ctx.services.models!.record;
    const provider = (id: string, kind: string) => app.ctx.docs.put(keys.workspace, keys.provider(id), { id, kind, name: id });
    await provider("prv_openai", "openai");
    await provider("prv_anthropic", "anthropic");
    await provider("prv_openrouter", "openrouter");
    await provider("prv_gateway", "openai-compatible");
    await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_custom"), { id: "pf_custom", provider: "prv_openai", model: "gpt-5.4-mini", price: { inputPerMTok: 1, outputPerMTok: 2 } });
    await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_plain"), { id: "pf_plain", provider: "prv_anthropic", model: "claude-haiku-5-5" });
    const tokens = { inputTokens: 100_000, cacheReadTokens: 40_000, outputTokens: 10_000 };
    const at = (provider: string, model: string, profileId?: string) => ({ ...tokens, chosen: { provider, model, ...(profileId ? { profileId } : {}) } });

    // A call that arrives without a cost is stored and counted with one, marked as an estimate.
    const mini = decision(START, at("prv_openai", "gpt-5.4-mini"));
    await record(mini);
    // 60k fresh at $0.75, 40k cached at $0.075, 10k out at $4.50 per million.
    const stored = (await storedDecisions(app)).find((d) => d.id === mini.id)!;
    expect(stored.costUsd).toBeCloseTo(0.045 + 0.003 + 0.045, 10);
    expect(stored.costEstimated).toBe(true);

    await record(decision(START, at("prv_openai", "gpt-5.4-mini", "pf_custom"))); // the profile's price: 0.1 + 0.02
    await record(decision(START, at("prv_anthropic", "claude-haiku-5-5", "pf_plain"))); // published: 60k at $0.10, 40k at $0.01, 10k at $0.50
    await record(decision(START, at("prv_openai", "house-model"))); // not a published model
    await record(decision(START, at("prv_gateway", "gpt-5.4-mini"))); // someone else's endpoint
    await record(decision(START, at("prv_openrouter", "openai/gpt-5.4-mini"))); // reports its own cost, and did not
    // A cost that came with the call is never replaced.
    await record(decision(START, { ...at("prv_openai", "gpt-5.4-mini"), costUsd: 9, costEstimated: false }));

    const rows = (await usage(app, "from=2026-11-25&to=2026-11-25&bucket=all&by=model")).rows;
    const of = (provider: string, model: string) => rows.find((row) => row.provider === provider && row.model === model)!;
    expect(of("prv_openai", "gpt-5.4-mini")).toMatchObject({ requests: 3, unpricedRequests: 0 });
    expect(of("prv_openai", "gpt-5.4-mini").costUsd).toBeCloseTo(0.093 + 0.12 + 9, 9);
    expect(of("prv_openai", "gpt-5.4-mini").estimatedUsd).toBeCloseTo(0.093 + 0.12, 9);
    expect(of("prv_anthropic", "claude-haiku-5-5").costUsd).toBeCloseTo(0.006 + 0.0004 + 0.005, 9);
    for (const [provider, model] of [["prv_openai", "house-model"], ["prv_gateway", "gpt-5.4-mini"], ["prv_openrouter", "openai/gpt-5.4-mini"]] as const) {
      expect(of(provider, model)).toMatchObject({ costUsd: 0, unpricedRequests: 1, unpricedTokens: 110_000 });
    }
    // What is stored and what is counted agree.
    expectSame(total(rows), sumOf(await storedDecisions(app)));
  });

  it("count calls stored before prices had a default at today's price for the model", async () => {
    const app = await setup();
    await app.ctx.docs.put(keys.workspace, keys.provider("prv_openai"), { id: "prv_openai", kind: "openai", name: "OpenAI" });
    // As an install from before this change holds them: no cost, and no totals.
    const old = [
      decision(START - 2 * DAY, { chosen: { provider: "prv_openai", model: "gpt-6.2-astra" }, inputTokens: 300_000, cacheReadTokens: 100_000, outputTokens: 10_000 }),
      decision(START - DAY, { chosen: { provider: "prv_openai", model: "gpt-6-luna" }, inputTokens: 50_000, outputTokens: 2_000, userId: "usr_ben" }),
      decision(START - DAY, { chosen: { provider: "prv_openai", model: "house-model" } }),
    ];
    for (const d of old) await app.ctx.docs.put(keys.routingDay(new Date(idTime(d.id)).toISOString().slice(0, 10)), keys.routingDecision(d.id), d, { expiresAt: d.at + 30 * DAY });

    const store = usageStore(app.ctx, retentionDays(app.ctx));
    expect(await store.checkRecent()).toBe(3);
    const rows = Object.fromEntries((await usage(app, "from=2026-11-20&to=2026-11-25&bucket=all&by=model")).rows.map((row) => [row.model, row]));
    // Past 272k input tokens the whole call is at the long-context prices: 200k at $16, 100k cached at $0.80, 10k out at $60.
    expect(rows["gpt-6.2-astra"]!.costUsd).toBeCloseTo(3.2 + 0.08 + 0.6, 9);
    expect(rows["gpt-6.2-astra"]!.estimatedUsd).toBeCloseTo(3.88, 9);
    expect(rows["gpt-6-luna"]!.costUsd).toBeCloseTo(0.005 + 0.001, 9);
    expect(rows["house-model"]).toMatchObject({ costUsd: 0, unpricedRequests: 1 });
    // The stored calls themselves are left as they were.
    expect((await storedDecisions(app)).every((d) => d.costUsd === undefined)).toBe(true);
  });

  it("do not charge a call stored without a cost at the price of a profile that now names another model", async () => {
    const app = await setup();
    await app.ctx.docs.put(keys.workspace, keys.provider("prv_gateway"), { id: "prv_gateway", kind: "openai-compatible", name: "Gateway" });
    await app.ctx.docs.put(keys.workspace, keys.provider("prv_openai"), { id: "prv_openai", kind: "openai", name: "OpenAI" });
    // Both profiles were edited after the calls below: they name another model now, and have a price for it.
    await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_moved"), { id: "pf_moved", provider: "prv_gateway", model: "new-model", price: { inputPerMTok: 100, outputPerMTok: 100 } });
    await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_other"), { id: "pf_other", provider: "prv_openai", model: "gpt-6.2-astra", price: { inputPerMTok: 100, outputPerMTok: 100 } });
    // This one still names the model its call went to.
    await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_same"), { id: "pf_same", provider: "prv_gateway", model: "kept-model", price: { inputPerMTok: 2, outputPerMTok: 4 } });
    const tokens = { inputTokens: 100_000, outputTokens: 10_000 };
    const old = [
      decision(START - DAY, { ...tokens, chosen: { provider: "prv_gateway", model: "house-model", profileId: "pf_moved" } }),
      decision(START - DAY, { ...tokens, chosen: { provider: "prv_openai", model: "gpt-5.4-mini", profileId: "pf_other" } }),
      decision(START - DAY, { ...tokens, chosen: { provider: "prv_gateway", model: "kept-model", profileId: "pf_same" } }),
    ];
    for (const d of old) await app.ctx.docs.put(keys.routingDay(new Date(idTime(d.id)).toISOString().slice(0, 10)), keys.routingDecision(d.id), d, { expiresAt: d.at + 30 * DAY });

    expect(await usageStore(app.ctx, retentionDays(app.ctx)).checkRecent()).toBe(3);
    const rows = Object.fromEntries((await usage(app, "from=2026-11-20&to=2026-11-25&bucket=all&by=model")).rows.map((row) => [row.model, row]));
    // Nobody publishes a price for the gateway's model, and the profile's price is for another: no price.
    expect(rows["house-model"]).toMatchObject({ costUsd: 0, unpricedRequests: 1, unpricedTokens: 110_000 });
    // The published price of the model that was called (100k at $0.75, 10k at $4.50), not the profile's $100.
    expect(rows["gpt-5.4-mini"]!.costUsd).toBeCloseTo(0.075 + 0.045, 9);
    expect(rows["kept-model"]!.costUsd).toBeCloseTo(0.2 + 0.04, 9);
  });

  it("price a stored call from its profile as the profile is now, and without the provider when the profile settles it", async () => {
    const app = await setup();
    await app.ctx.docs.put(keys.workspace, keys.provider("prv_gateway"), { id: "prv_gateway", kind: "openai-compatible", name: "Gateway" });
    const profile = (model: string) => app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_house"), { id: "pf_house", provider: "prv_gateway", model, price: { inputPerMTok: 2, outputPerMTok: 4 } });
    const store = usageStore(app.ctx, retentionDays(app.ctx));
    const call = () => decision(START, { inputTokens: 100_000, outputTokens: 10_000, chosen: { provider: "prv_gateway", model: "house-model", profileId: "pf_house" } });
    const put = (d: RoutingDecision) => app.ctx.docs.put(keys.routingDay(new Date(idTime(d.id)).toISOString().slice(0, 10)), keys.routingDecision(d.id), d, { expiresAt: d.at + 30 * DAY });
    const row = async () => (await usage(app, "from=2026-11-25&to=2026-11-25&bucket=all&by=model")).rows.find((r) => r.model === "house-model")!;

    // The profile's price settles it: the provider is not read, so a failing read of it cannot leave the call uncounted.
    await profile("house-model");
    await put(call());
    const query = app.ctx.docs.query.bind(app.ctx.docs);
    const reads = vi.spyOn(app.ctx.docs, "query").mockImplementation(async (pk, options) => {
      if (pk === keys.workspace && options?.prefix === keys.provider("")) throw new Error("the provider cannot be read");
      return query(pk, options) as never;
    });
    expect(await store.checkRecent()).toBe(1);
    reads.mockRestore();
    expect((await row()).costUsd).toBeCloseTo(0.2 + 0.04, 9);

    // The profile is pointed at another model, and a second old call is counted in the same moment:
    // it is not charged at the price the profile had a moment ago.
    await profile("new-model");
    await put(call());
    expect(await store.checkRecent()).toBe(1);
    expect(await row()).toMatchObject({ requests: 2, unpricedRequests: 1 });
    expect((await row()).costUsd).toBeCloseTo(0.2 + 0.04, 9);
  });

  it("are for admins only, and say what is wrong with a request", async () => {
    const app = await setup();
    await app.ctx.services.models!.record(decision(START, { costUsd: 1 }));
    const member = { headers: { [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "usr_ana", role: "member" }) } };
    for (const path of ["/api/usage", "/api/usage?by=user", "/api/usage/subjects/user/usr_ana", "/api/usage/subjects/bot/b_atlas", "/api/usage/anything"]) {
      const response = await app.app.request(path, member);
      expect(response.status, path).toBe(403);
      expect(await response.text()).not.toMatch(/token|cost|claude|prv_/i);
    }
    const admin = { headers: { [TEST_VIEWER_HEADER]: JSON.stringify({ userId: "usr_boss", role: "admin" }) } };
    expect((await app.app.request("/api/usage", admin)).status).toBe(200);
    // The default range is the last thirty days by day.
    expect(await usage(app, "")).toMatchObject({ from: "2026-10-27", to: "2026-11-25", bucket: "day", by: [] });

    const refused: [string, RegExp][] = [
      ["from=yesterday", /YYYY-MM-DD/],
      ["from=2026-02-30", /YYYY-MM-DD/],
      ["from=2026-11-25&to=2026-11-01", /must not be after/],
      ["bucket=minute", /hour, day or month/],
      ["by=user,color", /grouped by/],
      ["task=dance", /Unknown task/],
      ["from=2026-11-01&to=2026-11-25&bucket=hour", /at most 8 days/],
      ["from=2025-01-01&to=2026-11-25&bucket=day", /at most 366 days/],
    ];
    for (const [query, message] of refused) {
      const response = await app.app.request(`/api/usage?${query}`);
      expect(response.status, query).toBe(400);
      expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(message);
    }
    expect((await app.app.request("/api/usage/subjects/team/x")).status).toBe(400);
    expect((await app.app.request("/api/usage/subjects/user/usr_ana?month=2026-13")).status).toBe(400);
  });
});

describe("the decision list behind a usage row", () => {
  it("filters by person, model and time", async () => {
    const app = await setup();
    const record = app.ctx.services.models!.record;
    const openai = { provider: "prv_openai", model: "gpt-5.4-mini" };
    const a = decision(START - 2 * DAY, { userId: "usr_ana" });
    const b = decision(START - DAY, { userId: "usr_ben", chosen: openai });
    const c = decision(START - HOUR, { userId: "usr_ana", chosen: openai });
    const d = decision(START, { userId: "usr_ana" });
    for (const one of [a, b, c, d]) await record(one);
    const ids = async (query: string) => (await storedDecisions(app, query)).map((one) => one.id);

    expect(await ids("&userId=usr_ana")).toEqual([d.id, c.id, a.id]);
    expect(await ids("&provider=prv_openai&model=gpt-5.4-mini")).toEqual([c.id, b.id]);
    expect(await ids(`&since=${START - DAY}`)).toEqual([d.id, c.id, b.id]);
    expect(await ids(`&until=${START - HOUR}`)).toEqual([b.id, a.id]);
    expect(await ids(`&since=${Date.UTC(2026, 10, 24)}&until=${Date.UTC(2026, 10, 25)}`)).toEqual([b.id]);
    expect(await ids(`&userId=usr_ana&since=${START - DAY}&model=claude-haiku-5-5`)).toEqual([d.id]);
    expect((await app.app.request("/api/routing/decisions?since=noon")).status).toBe(400);
  });
});

it("combines concurrent counts while preserving each caller's marker result", async () => {
  const app = await setup();
  const store = usageStore(app.ctx, 30);
  const writes = vi.spyOn(app.ctx.docs, "transact");
  const calls = Array.from({ length: 25 }, () => decision(now, { costEstimated: false, costUsd: 1 }));
  const results = await Promise.all(calls.map(call => store.count(call)));
  expect(results.every(Boolean)).toBe(true);
  expect(writes.mock.calls).toHaveLength(2);
  expect((await store.subject("bot", "b_atlas", undefined)).total.requests).toBe(25);
  const fresh = decision(now);
  expect(await Promise.all([store.count(calls[0]!), store.count(fresh), store.count(fresh)])).toEqual([false, true, false]);
  expect((await store.subject("bot", "b_atlas", undefined)).total.requests).toBe(26);
});

it("splits batches before sending more than a MiB of totals to storage", async () => {
  const app = await setup();
  const store = usageStore(app.ctx, 30);
  const made = [decision(now), decision(now, { userId: "usr_ben" })];
  // Each decision fits by itself. The six existing cells together exceed one MiB.
  for (const { botId, userId } of made) {
    for (const sk of [keys.usageDay("25", userId, botId), keys.usagePair(userId, botId), keys.usageHours("25", userId, botId)]) {
      await app.ctx.docs.put(keys.usageMonth("2026-11"), sk, { botId, userId, cells: [
        { task: "chat", provider: "p", model: "m".repeat(180_000), requests: 1 },
      ] });
    }
  }
  const writes = vi.spyOn(app.ctx.docs, "transact");
  expect(await Promise.all(made.map(call => store.count(call)))).toEqual([true, true]);
  expect(writes).toHaveBeenCalledTimes(2);
  expect((await store.subject("bot", "b_atlas", undefined)).total.requests).toBe(2);
});
