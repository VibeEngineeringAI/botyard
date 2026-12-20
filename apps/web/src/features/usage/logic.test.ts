import { describe, expect, it } from "vitest";
import type { UsageCounters, UsageReport, UsageRow } from "@botyard/core";
import { decision } from "../models/testkit.ts";
import { callCost, priceOfCall } from "./UsageDrawer.tsx";
import { SERIES_SLOTS, ZERO, assignSlots, comparableReport, filterOf, fold, money, niceCeiling, parseUsageSearch, periodLabel, spanOf, spend, spendNotes, weight } from "./logic.ts";

const counters = (over: Partial<UsageCounters>): UsageCounters => ({ ...ZERO, ...over });
const row = (over: Partial<UsageRow>): UsageRow => ({ ...ZERO, requests: 1, ...over });

describe("spanOf", () => {
  const now = Date.UTC(2026, 10, 25, 13, 30);
  it("covers the last 24 UTC hours, ending with the current one", () => {
    const span = spanOf("24h", now);
    expect(span).toMatchObject({ bucket: "hour", from: "2026-11-24", to: "2026-11-25", since: Date.UTC(2026, 10, 24, 14), until: Date.UTC(2026, 10, 25, 14) });
    expect(span.periods).toHaveLength(24);
    expect([span.periods[0], span.periods.at(-1)]).toEqual(["2026-11-24T14", "2026-11-25T13"]);
  });
  it("covers whole UTC days, today included", () => {
    const span = spanOf("7d", now);
    expect(span).toMatchObject({ bucket: "day", from: "2026-11-19", to: "2026-11-25", since: Date.UTC(2026, 10, 19), until: Date.UTC(2026, 10, 26) });
    expect(span.periods).toEqual(["2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25"]);
    expect(spanOf("90d", now).periods).toHaveLength(90);
  });
  it("covers twelve months from the first day of the earliest, across a year end", () => {
    const span = spanOf("12m", Date.UTC(2027, 0, 31, 23));
    expect(span).toMatchObject({ bucket: "month", from: "2026-02-01", to: "2027-01-31" });
    expect([span.periods[0], span.periods.at(-1), span.periods.length]).toEqual(["2026-02", "2027-01", 12]);
  });
});

describe("periodLabel", () => {
  it("names hours, days and months in UTC", () => {
    expect(periodLabel("2026-11-25T03")).toBe("03:00");
    expect(periodLabel("2026-11-25T03", true)).toBe("25 Nov, 03:00 UTC");
    expect(periodLabel("2026-11-01")).toBe("1 Nov");
    expect(periodLabel("2026-11")).toBe("Nov 2026");
  });
});

describe("fold", () => {
  const rows = [
    row({ period: "2026-11-24", userId: "u_1", requests: 2, costUsd: 1 }),
    row({ period: "2026-11-25", userId: "u_1", requests: 3, costUsd: 2 }),
    row({ period: "2026-11-25", userId: null, requests: 4, inputTokens: 100 }),
    row({ period: "2026-11-20", userId: "u_2", requests: 9 }),
  ];
  it("makes one group per value, with totals and per-period figures, and leaves out periods that are not shown", () => {
    const { groups, total } = fold(rows, "user", ["2026-11-24", "2026-11-25"]);
    expect(groups.map((g) => [g.key, g.total.requests, g.total.costUsd])).toEqual([["u_1", 5, 3], ["none", 4, 0]]);
    expect(groups[0]!.byPeriod.get("2026-11-25")!.requests).toBe(3);
    expect(total.requests).toBe(9);
    expect(fold(rows, "user").total.requests).toBe(18);
  });
  it("keys a model by its provider and name, and turns a group back into the filter that selects it", () => {
    const { groups } = fold([row({ provider: "p", model: "a/b" }), row({ provider: "q", model: "a/b" })], "model");
    expect(groups).toHaveLength(2);
    expect(filterOf(groups[0]!.ref)).toEqual({ provider: "p", model: "a/b" });
    expect(filterOf({ userId: null })).toEqual({ userId: "none" });
    expect(filterOf({ task: "title" })).toEqual({ task: "title" });
  });
});

describe("assignSlots", () => {
  const group = (key: string, requests: number) => ({ key, ref: { botId: key }, total: counters({ requests }), byPeriod: new Map() });
  it("gives the biggest groups a colour and keeps it when others come and go", () => {
    const taken = new Map<string, number>();
    const all = [group("a", 50), group("b", 30), group("c", 20)];
    const total = counters({ requests: 100 });
    expect([...assignSlots(all, total, taken)]).toEqual([["a", 0], ["b", 1], ["c", 2]]);
    // A filter removes the biggest: the survivors are not repainted, and a newcomer takes the free colour.
    const next = assignSlots([group("b", 30), group("c", 20), group("d", 90)], total, taken);
    expect([next.get("b"), next.get("c"), next.get("d")]).toEqual([1, 2, 0]);
  });
  it("colours at most seven and leaves the smallest for Other", () => {
    const many = Array.from({ length: 10 }, (_, i) => group(`g${i}`, 100 - i));
    const slots = assignSlots(many, counters({ requests: 1000 }), new Map());
    expect(slots.size).toBe(SERIES_SLOTS);
    expect(slots.has("g9")).toBe(false);
  });
  it("counts a group as big when it is big in any of spend, tokens or requests", () => {
    const total = counters({ requests: 100, costUsd: 10, inputTokens: 1000 });
    expect(weight(counters({ requests: 1, inputTokens: 900 }), total)).toBe(0.9);
    expect(weight(counters({ requests: 10, costUsd: 5 }), total)).toBe(0.5);
  });
});

describe("the words for a cost", () => {
  it("mark an estimate, and never show an unknown cost as an amount", () => {
    expect(spend(counters({ costUsd: 3.2 }))).toEqual({ text: "$3.20" });
    expect(spend(counters({ costUsd: 3.2, estimatedUsd: 1 }))).toEqual({ text: "≈ $3.20" });
    expect(spend(counters({ costUsd: 3.2, unpricedRequests: 2, unpricedTokens: 1500 }))).toEqual({ text: "$3.20", note: "+ 2 calls with no price" });
    expect(spend(counters({ unpricedRequests: 1, unpricedTokens: 1500 }))).toEqual({ text: "No price", note: "1 call, 1.5k tokens" });
    expect(spend(counters({ requests: 3, failed: 3 }))).toEqual({ text: "$0" });
  });
  it("say where a total comes from and what it leaves out", () => {
    expect(spendNotes(counters({ costUsd: 3, estimatedUsd: 1, unpricedRequests: 4, unpricedTokens: 2_000_000 }))).toEqual([
      "$1.00 estimated from published or your own prices, $2.00 reported by the provider.",
      "Not included: 4 calls (2M tokens) to models with no price.",
    ]);
    expect(spendNotes(counters({ costUsd: 3, estimatedUsd: 3 }))).toEqual(["Estimated from published API prices, or your own where a profile sets one."]);
    expect(spendNotes(counters({ costUsd: 3 }))).toEqual(["As reported by the provider."]);
    expect(spendNotes(counters({ unpricedRequests: 2, unpricedTokens: 900 }))).toEqual(["2 calls (900 tokens) to models with no price, so the cost is not known."]);
    expect(spendNotes(ZERO)).toEqual([]);
  });
  it("format amounts of any size", () => {
    expect([money(0), money(0.00421), money(3.2), money(1240.4)]).toEqual(["$0", "$0.0042", "$3.20", "$1,240"]);
  });
});

describe("one call's cost", () => {
  it("is the stored cost, an estimate at the model's price when the call was stored without one, or unknown", () => {
    const tokens = { inputTokens: 100_000, cacheReadTokens: 40_000, outputTokens: 10_000 };
    expect(callCost(decision("a", { costUsd: 0.2, costEstimated: false }))).toBe("$0.20");
    expect(callCost(decision("b", { costUsd: 0.2, costEstimated: true }))).toBe("≈ $0.20");
    expect(callCost(decision("c", { ...tokens, costUsd: undefined }), { inputPerMTok: 0.75, outputPerMTok: 4.5, cacheReadPerMTok: 0.075 })).toBe("≈ $0.09");
    expect(callCost(decision("d", { ...tokens, costUsd: undefined }))).toBe("No price");
    expect(callCost(decision("e", { inputTokens: 0, outputTokens: 0, costUsd: undefined }))).toBe("$0");
  });

  it("is estimated at the price the totals were counted with: a profile's only while it still names the call's model", () => {
    const providers = [{ id: "prv_oai", kind: "openai" as const }, { id: "prv_gw", kind: "openai-compatible" as const }];
    const own = { inputPerMTok: 100, outputPerMTok: 100 };
    const profiles = new Map([
      ["pf_kept", { provider: "prv_gw", model: "house-model", price: { inputPerMTok: 2, outputPerMTok: 4 } }],
      // Edited after the calls below were made: it names another model now.
      ["pf_moved", { provider: "prv_oai", model: "gpt-6.2-astra", price: own }],
      ["pf_gone", { provider: "prv_gw", model: "new-model", price: own }],
    ]);
    const tokens = { inputTokens: 100_000, outputTokens: 10_000, costUsd: undefined };
    const call = (id: string, provider: string, model: string, profileId?: string) => decision(id, { ...tokens, chosen: { provider, model, ...(profileId ? { profileId } : {}) } });
    const cost = (d: ReturnType<typeof decision>) => callCost(d, priceOfCall(d, profiles, providers));
    expect(cost(call("a", "prv_gw", "house-model", "pf_kept"))).toBe("≈ $0.24");
    // The published price of the model that was called (100k at $0.75, 10k at $4.50), not the profile's $100.
    expect(cost(call("b", "prv_oai", "gpt-5.4-mini", "pf_moved"))).toBe("≈ $0.12");
    expect(cost(call("c", "prv_gw", "house-model", "pf_gone"))).toBe("No price");
    expect(cost(call("d", "prv_oai", "gpt-5.4-mini"))).toBe("≈ $0.12");
    // Before the providers have loaded there is no published price to go by.
    expect(priceOfCall(call("e", "prv_oai", "gpt-5.4-mini"), profiles)).toBeUndefined();
  });
});

describe("niceCeiling", () => {
  it("rounds up to a number whose half is clean too", () => {
    expect([0, 0.07, 1, 2.1, 37, 470, 950, 1000].map(niceCeiling)).toEqual([1, 0.08, 1, 3, 40, 500, 1000, 1000]);
  });
});

describe("parseUsageSearch", () => {
  it("keeps what it knows and falls back to the last 30 days by person", () => {
    expect(parseUsageSearch({})).toEqual({ range: "30d", by: "user" });
    expect(parseUsageSearch({ range: "12m", by: "model", botId: "b_1", task: "title", open: "b_1", userId: "none" })).toEqual({ range: "12m", by: "model", botId: "b_1", task: "title", open: "b_1", userId: "none" });
    expect(parseUsageSearch({ range: "1y", by: "colour", task: "dance", botId: "", model: 5 })).toEqual({ range: "30d", by: "user", model: "5" });
  });
});

describe("comparableReport", () => {
  const report = (bucket: UsageReport["bucket"], by: UsageReport["by"]): UsageReport => ({ from: "2026-11-01", to: "2026-11-28", bucket, by, rows: [], hourlyDays: 7 });
  it("keeps the previous report only when it has the same periods and split", () => {
    const daily = report("day", ["user"]);
    expect(comparableReport(daily, "day", "user")).toBe(daily);
    expect(comparableReport(daily, "hour", "user")).toBeUndefined();
    expect(comparableReport(daily, "day", "bot")).toBeUndefined();
    expect(comparableReport(report("day", ["user", "bot"]), "day", "user")).toBeUndefined();
    expect(comparableReport(undefined, "day", "user")).toBeUndefined();
  });
});

