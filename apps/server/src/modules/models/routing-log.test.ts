import { afterEach, expect, it, vi } from "vitest";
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
  expect(totals).toEqual({ days: 6, turns: 0, decisions: 6, byTier: { simple: 2, complex: 2, standard: 0 }, fallbacks: 3, escalations: 2,
    byModel: ["two", "one"].map((model, i) => ({ model, provider: "p", profileId: i ? "pr1" : "pr2",
      decisions: 3, inputTokens: 30, outputTokens: 60, costUsd: 0.75 })) });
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
    expect(await res.json()).toMatchObject({ decisions: 10_000 });
    expect(count).toBe(10_000);
  }
});

it("normalizes unexpected short provider text before persisting an attempt", async () => {
  const service = await setup();
  const d = decision(now);
  await service.record({ ...d, attempts: [{ ...d.chosen, ok: false, error: "upstream response details" }] });
  expect(await (await app.app.request("/api/routing/decisions/" + d.id)).json()).toMatchObject({ attempts: [{ error: "error" }] });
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
