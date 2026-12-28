import { afterEach, describe, expect, it, vi } from "vitest";
import { idTimePart, keys, type RoutingDecision, type RoutingSummary } from "@botyard/core";
import { createTestApp, type BotyardApp } from "../../app.ts";
import modelsModule from "./index.ts";

const DAY = 86_400_000;
const noon = Date.UTC(2026, 1, 2, 12);
let now = noon;
let app: BotyardApp;
async function setup(days = 30) {
  now = noon;
  app = await createTestApp({ modules: [modelsModule], testViewers: true, now: () => now,
    config: { env: { BOTYARD_SEED: "off", BOTYARD_ROUTING_RETENTION_DAYS: String(days) } } });
  return app.ctx.services.models!;
}
afterEach(async () => { vi.restoreAllMocks(); await app.close(); });

function decision(at: number, index = 0): RoutingDecision {
  const chosen = { model: index % 2 ? "one" : "two", provider: "p", profileId: index % 2 ? "pr1" : "pr2" };
  return {
    id: "rtd_" + idTimePart(at) + "0".repeat(16), at,
    task: index % 3 ? "chat" : "title", botId: "b" + index % 3, conversationId: "c" + index % 4, chosen,
    attempts: [...(index % 2 ? [{ provider: "q", model: "third", ok: false, error: "rate_limited" }] : []), { ...chosen, ok: true }],
    inputTokens: 10, outputTokens: 20, costUsd: 0.25,
    ...(index % 3 && { assessment: {
      tier: index % 2 ? "complex" : "simple", previousTier: "standard", rawTier: "standard", score: 0.5, method: "heuristic",
      reasons: [], basedOn: { messages: 1, conversations: 0 }, signals: { requestChars: 100, hasCode: false,
        hasAttachment: false, multiStep: false, recentToolCalls: 0, recentToolFailures: 0, dissatisfaction: false,
        previousIncomplete: false, recentConversationTiers: [], recentEscalationRate: 0 },
    } }),
  };
}

it("drops invalid and failed records, never logs provider errors and strips extra input fields", async () => {
  const service = await setup();
  const log = vi.spyOn(app.ctx, "log");
  const d = decision(now);
  const secret = "x".repeat(81);
  await expect(service.record({ ...d, attempts: [{ ...d.chosen, ok: false, error: secret }] })).resolves.toBeUndefined();
  expect(await (await app.app.request("/api/routing/decisions")).json()).toEqual({ items: [] });
  expect(log).toHaveBeenCalledWith("models", expect.stringContaining("attempt error"));
  vi.spyOn(app.ctx.docs, "put").mockRejectedValueOnce(new Error(secret));
  await expect(service.record(d)).resolves.toBeUndefined();
  const extra = { ...d, text: "private message", attempts: [{ ...d.chosen, ok: true, text: "private message" }] };
  await service.record(extra);
  await service.record({ ...d, costUsd: 10 });
  expect(await (await app.app.request("/api/routing/decisions/" + d.id)).json()).toEqual(d);
  expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
});

it("pages across three UTC days, fills sparse filtered pages, looks up IDs and expires records", async () => {
  const service = await setup(3);
  const records = [];
  for (let i = 0; i < 12; i++) {
    const d = decision(now - Math.floor(i / 4) * DAY - i, i);
    await service.record(d);
    records.push(d);
  }
  for (const [filter, predicate] of [
    ["", () => true], ["botId=b2", d => d.botId === "b2"], ["tier=complex", d => d.assessment?.tier === "complex"],
    ["profileId=pr1", d => d.chosen.profileId === "pr1"], ["task=title", d => d.task === "title"],
    ["conversationId=c3", d => d.conversationId === "c3"], ["task=title&profileId=pr2", d => d.task === "title" && d.chosen.profileId === "pr2"],
  ] as [string, (d: RoutingDecision) => boolean][]) {
    const expected = records.filter(predicate);
    const result: RoutingDecision[] = [];
    let cursor: string | undefined;
    do {
      const res = await app.app.request("/api/routing/decisions?limit=3&" + filter + (cursor ? "&cursor=" + cursor : ""));
      expect(res.status).toBe(200);
      const page = await res.json() as { items: RoutingDecision[]; cursor?: string };
      expect(page.items).toEqual(expected.slice(result.length, result.length + 3));
      result.push(...page.items);
      cursor = page.cursor;
    } while (cursor);
    expect(result).toEqual(expected);
  }
  const oldest = records.at(-1)!;
  const pk = keys.routingDay(new Date(oldest.at).toISOString().slice(0, 10));
  const doc = await app.ctx.docs.get(pk, keys.routingDecision(oldest.id));
  expect(doc?.expiresAt).toBe(oldest.at + 3 * DAY);
  expect((await app.app.request("/api/routing/decisions/" + oldest.id)).status).toBe(200);
  now = doc!.expiresAt!;
  expect((await app.app.request("/api/routing/decisions/" + oldest.id)).status).toBe(404);
  expect((await app.app.request("/api/routing/decisions?cursor=bad")).status).toBe(400);
  expect((await app.app.request("/api/routing/decisions?limit=0")).status).toBe(400);
});

it("stops after 500 documents and resumes a sparse search inside the same day", async () => {
  await setup();
  for (let i = 0; i < 506; i++) {
    const d = { ...decision(now - i), botId: i > 500 ? "match" : "other" };
    await app.ctx.docs.put(keys.routingDay("2026-02-02"), keys.routingDecision(d.id), d);
  }
  const read = vi.spyOn(app.ctx.docs, "query");
  const url = "/api/routing/decisions?botId=match";
  const first = await (await app.app.request(url)).json() as { items: RoutingDecision[]; cursor: string };
  expect(first.items).toHaveLength(0);
  expect(first.cursor).toBeTruthy();
  expect(read.mock.calls.filter(([pk]) => pk.startsWith("routing#")).reduce((n, [, opts]) => n + opts!.limit!, 0)).toBe(500);
  const next = await (await app.app.request(url + "&cursor=" + first.cursor)).json() as { items: RoutingDecision[]; cursor?: string };
  expect(next.items).toHaveLength(5);
  expect(next.cursor).toBeUndefined();
});

it("summarizes calls by tier and model and reuses the cached totals", async () => {
  const service = await setup();
  for (let i = 0; i < 7; i++) await service.record(decision(now - i * DAY, i));
  const summary = async () => await (await app.app.request("/api/routing/summary?days=6")).json() as RoutingSummary;
  const totals = await summary();
  // The decision exactly six days old is on the window's (exclusive) start.
  expect(totals).toEqual({ days: 6, from: now - 6 * DAY, to: now, turns: 0, decisions: 6, byTier: { simple: 2, complex: 2, standard: 0 }, fallbacks: 3, escalations: 2,
    byModel: ["two", "one"].map((model, i) => ({ model, provider: "p", profileId: i ? "pr1" : "pr2",
      // A cost stored without saying where it came from, on a provider that is not OpenRouter, is an estimate (as the usage totals count it).
      decisions: 3, inputTokens: 30, outputTokens: 60, costUsd: 0.75, estimatedUsd: 0.75, unpricedRequests: 0, unpricedTokens: 0, unknownRequests: 0, pendingRequests: 0 })) });
  const query = vi.spyOn(app.ctx.docs, "query");
  expect(await summary()).toEqual(totals);
  expect(query).not.toHaveBeenCalled();
  await service.record(decision(now - 10));
  expect(await summary()).toEqual(totals);
  expect(query.mock.calls.filter(([pk]) => pk.startsWith("routing#"))).toHaveLength(0);
  now += 5000;
  expect((await summary()).decisions).toBe(7);
  expect((await app.app.request("/api/routing/summary?days=0")).status).toBe(400);
});

it("returns a marked, cached summary when the scan hits 10,000 decisions", async () => {
  await setup();
  const d = decision(now);
  const doc = { pk: keys.routingDay("2026-02-02"), sk: keys.routingDecision(d.id), version: 1, updatedAt: now, data: d };
  let count = 0;
  // Simulate a busy day without generating 10,000 event-bus writes.
  const original = app.ctx.docs.query.bind(app.ctx.docs);
  vi.spyOn(app.ctx.docs, "query").mockImplementation(async <T>(pk: string, opts?: import("@botyard/core").QueryOptions) => {
    if (pk !== doc.pk) return original<T>(pk, opts);
    count += opts!.limit!;
    return { items: Array(opts!.limit!).fill(doc), cursor: String(count) };
  });
  const url = "/api/routing/summary?days=1";
  for (let i = 0; i < 2; i++) {
    const res = await app.app.request(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Botyard-Summary-Limited")).toBe("true");
    expect(await res.json()).toMatchObject({ decisions: 10_000, limited: true });
    expect(count).toBe(10_000);
  }
});

it("normalizes unexpected short provider text before persisting an attempt", async () => {
  const service = await setup();
  const d = decision(now);
  await service.record({ ...d, attempts: [{ ...d.chosen, ok: false, error: "upstream response details" }] });
  expect(await (await app.app.request("/api/routing/decisions/" + d.id)).json()).toMatchObject({ attempts: [{ error: "error" }] });
});

it("preserves the no_credit attempt error category", async () => {
  const service = await setup();
  const d = decision(now);
  await service.record({ ...d, attempts: [{ ...d.chosen, ok: false, error: "no_credit" }] });
  expect(await (await app.app.request("/api/routing/decisions/" + d.id)).json()).toMatchObject({ attempts: [{ error: "no_credit" }] });
});

it("counts one escalated turn when two model calls produced the same answer", async () => {
  const service = await setup();
  const first = { ...decision(now, 1), messageId: "answer" };
  const second = { ...first, id: decision(now - 1).id, task: "tool-use" as const };
  await service.record(first);
  await service.record(second);
  expect(await (await app.app.request("/api/routing/summary")).json()).toMatchObject({ decisions: 2, turns: 1, escalations: 1 });
});

it("a recorded chat call publishes one stored-decision event", async () => {
  const { recordDecision } = await import("../chat/routing.ts");
  await setup();
  const events: string[] = [];
  app.ctx.events.subscribe(event => { if (event.type === "routing.decision") events.push(event.decisionId); });
  const d = decision(now);
  await Promise.all([recordDecision(app.ctx, d), recordDecision(app.ctx, d)]);
  expect(events).toEqual([d.id]);
});

it("covers the last 24 hours, not the UTC day, just after midnight", async () => {
  const service = await setup();
  now = Date.UTC(2026, 1, 3, 0, 5);
  for (const at of [now - 25 * 3_600_000, now - DAY, now - 65 * 60_000, now - 3 * 60_000]) await service.record(decision(at, 1));
  const res = await app.app.request("/api/routing/summary?days=1");
  expect(res.headers.get("X-Botyard-Summary-Limited")).toBeNull();
  const totals = await res.json() as RoutingSummary & { from: number; to: number; limited?: boolean };
  expect(totals).toMatchObject({ days: 1, from: now - DAY, to: now, decisions: 2 });
  expect(totals.limited).toBeUndefined();
  // The list beside it, read for the same window, shows the same calls.
  const listed = await (await app.app.request(`/api/routing/decisions?since=${totals.from + 1}`)).json() as { items: RoutingDecision[] };
  expect(listed.items).toHaveLength(totals.decisions);
});

it("counts a turn of several calls once in its tier, at its newest call's tier", async () => {
  const service = await setup();
  const base = decision(now - 3, 1);
  const turn = { ...base, messageId: "answer" };
  await service.record(turn);
  await service.record({ ...turn, id: decision(now - 2).id, task: "tool-use" as const });
  await service.record({ ...turn, id: decision(now - 1).id, assessment: { ...turn.assessment!, tier: "standard" as const } });
  await service.record({ ...base, id: decision(now).id });
  const totals = await (await app.app.request("/api/routing/summary?days=1")).json() as RoutingSummary;
  expect(totals).toMatchObject({ decisions: 4, turns: 1, byTier: { simple: 0, standard: 1, complex: 1 } });
});

it("keeps estimates and unpriced calls apart in the summary, agreeing with the usage totals", async () => {
  const service = await setup();
  const chosen = { profileId: "pf_house", provider: "p", model: "m" };
  const call = (index: number, extra: Partial<RoutingDecision>) => ({ ...decision(now - index), chosen, attempts: [{ ...chosen, ok: true }], ...extra });
  const unpriced = { ...call(3, {}), costUsd: undefined };
  await service.record(call(1, { costUsd: 0.5, costEstimated: false }));
  await service.record(call(2, { costUsd: 0.25, costEstimated: true }));
  await service.record(unpriced);
  // Two calls with no tokens and no cost are free, not unpriced.
  await service.record({ ...call(4, {}), costUsd: undefined, inputTokens: 0, outputTokens: 0 });
  // Pricing the profile afterwards prices later calls, not the one already counted without a price.
  await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_house"), { id: "pf_house", provider: "p", model: "m", price: { inputPerMTok: 1000, outputPerMTok: 1000 } });
  const totals = await (await app.app.request("/api/routing/summary?days=1")).json() as RoutingSummary;
  const row = totals.byModel.find((m) => m.model === "m");
  expect(row).toMatchObject({ decisions: 4, costUsd: 0.75, estimatedUsd: 0.25, unpricedRequests: 1, unpricedTokens: 30 });
  const report = await (await app.app.request("/api/usage?from=2026-02-02&to=2026-02-02&bucket=all&by=model")).json() as import("@botyard/core").UsageReport;
  const counted = report.rows.find((r) => r.model === "m")!;
  expect(row).toMatchObject({ costUsd: counted.costUsd, estimatedUsd: counted.estimatedUsd, unpricedRequests: counted.unpricedRequests, unpricedTokens: counted.unpricedTokens });
  expect(counted.requests).toBe(row!.decisions);
});

describe("calls stored without a cost", () => {
  const chosen = { profileId: "pf_late", provider: "p", model: "late" };
  const uncosted = (at: number) => ({ ...decision(at), chosen, attempts: [{ ...chosen, ok: true }], costUsd: undefined });
  const lateRow = async () => (await (await app.app.request("/api/routing/summary?days=1")).json() as RoutingSummary).byModel.find((m) => m.model === "late");
  const usageRow = async () => ((await (await app.app.request("/api/usage?from=2026-02-02&to=2026-02-02&bucket=all&by=model")).json()) as import("@botyard/core").UsageReport).rows.find((r) => r.model === "late");
  const putDecision = (d: RoutingDecision, expiresAt?: number) =>
    app.ctx.docs.put(keys.routingDay("2026-02-02"), keys.routingDecision(d.id), d, expiresAt === undefined ? {} : { expiresAt });

  it("are never priced at today's price: unpriced once counted, unknown for old markers, pending before they are counted", async () => {
    await setup();
    const { usageStore } = await import("./usage.ts");
    const store = usageStore(app.ctx, 30);
    // The profile has a price today; the calls below were stored without a cost.
    await app.ctx.docs.put(keys.workspace, keys.modelProfile("pf_late"), { id: "pf_late", provider: "p", model: "late", price: { inputPerMTok: 1000, outputPerMTok: 1000 } });
    // Counted by the periodic check: booked as unpriced, not at the profile's price.
    const counted = uncosted(now - 3);
    await putDecision(counted, counted.at + 30 * DAY);
    expect(await store.count(counted, counted.at + 30 * DAY)).toBe(true);
    // Counted by an older version, which may have priced it: its marker says only when.
    const legacy = uncosted(now - 2);
    await putDecision(legacy);
    await app.ctx.docs.put(keys.usageMonth("2026-02"), keys.usageCounted("02", legacy.id), { at: legacy.at });
    // Stored and not counted yet.
    await putDecision(uncosted(now - 1));

    const row = await lateRow();
    expect(row).toMatchObject({ decisions: 3, costUsd: 0, estimatedUsd: 0, unpricedRequests: 1, unpricedTokens: 30, unknownRequests: 1, pendingRequests: 1, inputTokens: 30, outputTokens: 60 });
    const totals = await usageRow();
    // The summary states no cost the totals do not hold, and the totals hold no cost for these calls.
    expect(totals).toMatchObject({ costUsd: 0, estimatedUsd: 0 });
    expect(row!.costUsd).toBe(totals!.costUsd);
  });

  it("keep their marker until the stored decision expires, whatever retention says later", async () => {
    await setup();
    const { usageStore } = await import("./usage.ts");
    const d = uncosted(now - 1);
    const source = d.at + 30 * DAY;
    await putDecision(d, source);
    expect(await usageStore(app.ctx, 3).count(d, source)).toBe(true);
    const marker = await app.ctx.docs.get(keys.usageMonth("2026-02"), keys.usageCounted("02", d.id));
    expect(marker?.expiresAt).toBe(source);
    expect(marker?.data).toMatchObject({ at: d.at, booked: { requests: 1, unpricedRequests: 1 } });
    // Long after a three-day retention would have expired the marker, the check still finds the call counted.
    now += 10 * DAY;
    expect(await usageStore(app.ctx, 30).check(Math.floor(d.at / DAY), Math.floor(d.at / DAY))).toBe(0);
    // A decision stored without an expiry gets a marker without one.
    const forever = uncosted(now - 10 * DAY - 2);
    await putDecision(forever);
    expect(await usageStore(app.ctx, 3).check(Math.floor(forever.at / DAY), Math.floor(forever.at / DAY))).toBe(1);
    expect((await app.ctx.docs.get(keys.usageMonth("2026-02"), keys.usageCounted("02", forever.id)))?.expiresAt).toBeUndefined();
  });
});
