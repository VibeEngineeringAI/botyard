import { describe, expect, it } from "vitest";
import type { ModelPolicy, ModelProfile } from "@botyard/core";
import { contextSpread, normalizeTasks, policiesUsing, policyWarnings, resolveCell, TASKS, TASK_INFO, tierForScore, tierSearchOrder, tokens, warningText } from "./logic.ts";

const profile = (id: string, over: Partial<ModelProfile> = {}): ModelProfile => ({
  id,
  label: id.toUpperCase(),
  provider: "prv_or",
  model: `vendor/${id}`,
  tier: "medium",
  contextTokens: 128_000,
  supports: { tools: true, images: false, reasoning: false },
  enabled: true,
  notes: "",
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const map = (...ps: ModelProfile[]) => new Map(ps.map((p) => [p.id, p]));
const route = (simple: string[], standard: string[], complex: string[]) => ({ simple, standard, complex });

describe("tierSearchOrder", () => {
  it("looks at the tier itself, then the nearest, higher first", () => {
    expect(tierSearchOrder("simple")).toEqual(["simple", "standard", "complex"]);
    expect(tierSearchOrder("standard")).toEqual(["standard", "complex", "simple"]);
    expect(tierSearchOrder("complex")).toEqual(["complex", "standard", "simple"]);
  });
});

describe("resolveCell", () => {
  const profiles = map(profile("a"), profile("b"), profile("off", { enabled: false }));

  it("uses the cell's own enabled profiles in order", () => {
    const r = resolveCell({ chat: route(["b", "off", "a"], [], []) }, "chat", "simple", profiles);
    expect(r.profiles.map((p) => p.id)).toEqual(["b", "a"]);
    expect(r).toMatchObject({ task: "chat", tier: "simple", borrowed: false });
  });

  it("borrows the nearest tier with profiles, higher first, when the cell is empty", () => {
    const tasks = { chat: route(["a"], [], ["b"]) };
    expect(resolveCell(tasks, "chat", "standard", profiles)).toMatchObject({ tier: "complex", borrowed: true });
    expect(resolveCell({ chat: route(["a"], [], []) }, "chat", "complex", profiles)).toMatchObject({ tier: "simple", borrowed: true });
    expect(resolveCell({ chat: route([], ["a"], ["b"]) }, "chat", "simple", profiles).profiles.map((p) => p.id)).toEqual(["a"]);
  });

  it("treats a cell holding only disabled profiles as empty", () => {
    const r = resolveCell({ chat: route(["off"], ["b"], []) }, "chat", "simple", profiles);
    expect(r).toMatchObject({ tier: "standard", borrowed: true });
  });

  it("falls back to the chat entry when the task has no entry at all", () => {
    const r = resolveCell({ chat: route(["a"], ["b"], []) }, "tool-use", "simple", profiles);
    expect(r).toMatchObject({ task: "chat", tier: "simple", borrowed: true });
    expect(r.profiles.map((p) => p.id)).toEqual(["a"]);
  });

  it("treats an entry with nothing the task reads as no entry, as the server routes it", () => {
    const r = resolveCell({ chat: route(["a"], [], []), "tool-use": route([], [], []) }, "tool-use", "simple", profiles);
    expect(r).toMatchObject({ task: "chat", tier: "simple", borrowed: true });
    expect(r.profiles.map((p) => p.id)).toEqual(["a"]);
    // A light task reads only `standard`: lists in its other tiers do not stop it using chat's.
    expect(resolveCell({ chat: route([], ["b"], []), title: route(["a"], [], []) }, "title", "standard", profiles)).toMatchObject({ task: "chat", borrowed: true });
    // An entry whose models are all off is still the task's own: it does not borrow.
    expect(resolveCell({ chat: route(["a"], [], []), "tool-use": route(["off"], [], []) }, "tool-use", "simple", profiles)).toMatchObject({ task: "tool-use", profiles: [] });
  });

  it("drops entries that read nothing, and lists a light task never reads", () => {
    expect(normalizeTasks({ chat: route(["a"], [], []), "tool-use": route([], [], []), title: route(["a"], ["b"], ["c"]), route: route(["a"], [], []) })).toEqual({
      chat: route(["a"], [], []),
      title: route([], ["b"], []),
    });
  });

  it("uses only the standard list for tasks that are not tiered", () => {
    expect(resolveCell({ title: route(["a"], ["b"], []) }, "title", "simple", profiles).profiles.map((p) => p.id)).toEqual(["b"]);
    // No nearest-tier search for them: standard empty means nothing from this entry.
    expect(resolveCell({ title: route(["a"], [], []) }, "title", "complex", profiles).profiles).toEqual([]);
    // No entry: chat's standard list.
    expect(resolveCell({ chat: route(["a"], ["b"], []) }, "summarize", "complex", profiles)).toMatchObject({ task: "chat", tier: "standard" });
  });

  it("returns nothing for a policy with no entries", () => {
    expect(resolveCell({}, "chat", "standard", profiles)).toMatchObject({ profiles: [], borrowed: false });
  });

  it("includes voice as a non-tiered task using its standard list", () => {
    expect(TASKS).toContain("voice");
    expect(TASK_INFO.voice.label).toBe("Voice");
    expect(resolveCell({ voice: route(["a"], ["b"], []) }, "voice", "complex", profiles).profiles.map((p) => p.id)).toEqual(["b"]);
    expect(normalizeTasks({ voice: route(["a"], ["b"], ["c"]) })).toEqual({ voice: route([], ["b"], []) });
  });
});

describe("policyWarnings", () => {
  it("warns when a tiered task has no enabled model at all", () => {
    const profiles = map(profile("a"), profile("off", { enabled: false }));
    expect(policyWarnings({}, profiles).filter((w) => w.kind === "no-models").map((w) => w.task)).toEqual(["chat", "tool-use", "unattended"]);
    // Tool use and unattended borrow chat; an entry with only a disabled profile counts as nothing.
    const w = policyWarnings({ chat: route([], ["a"], []), unattended: route(["off"], [], []) }, profiles);
    expect(w.map((x) => x.kind === "no-models" && x.task)).toEqual(["unattended"]);
    expect(warningText(w[0]!)).toContain("Unattended has no enabled model");
  });

  it("warns once per profile that cannot use tools in what tool use resolves to", () => {
    const profiles = map(profile("a"), profile("notools", { supports: { tools: false, images: false, reasoning: false } }));
    const w = policyWarnings({ chat: route(["a"], ["a"], ["a"]), "tool-use": route(["notools"], ["a", "notools"], []) }, profiles);
    expect(w.filter((x) => x.kind === "no-tools")).toHaveLength(1);
    // Borrowed from chat counts too.
    const borrowed = policyWarnings({ chat: route(["notools"], [], []) }, profiles);
    expect(borrowed.some((x) => x.kind === "no-tools")).toBe(true);
  });

  it("warns when a cell's context windows differ a lot", () => {
    const profiles = map(profile("small", { contextTokens: 32_000 }), profile("big", { contextTokens: 200_000 }), profile("mid", { contextTokens: 50_000 }));
    expect(contextSpread(["small", "mid"], profiles)).toBeUndefined();
    const spread = contextSpread(["big", "small", "mid"], profiles)!;
    expect([spread.smallest.id, spread.largest.id]).toEqual(["small", "big"]);
    const w = policyWarnings({ chat: route([], ["big", "small"], []) }, profiles).find((x) => x.kind === "context-spread")!;
    expect(warningText(w)).toBe("Chat · Standard: context windows range from 32k to 200k. Compaction is planned against the smallest, so BIG gets no more context than SMALL.");
  });
});

describe("helpers", () => {
  it("drops task entries with nothing in them", () => {
    expect(normalizeTasks({ chat: route(["a"], [], []), title: route([], [], []) })).toEqual({ chat: route(["a"], [], []) });
  });

  it("maps a score onto tiers with the thresholds inclusive", () => {
    const t = { standard: 0.35, complex: 0.7 };
    expect([0, 0.34, 0.35, 0.69, 0.7, 1].map((s) => tierForScore(s, t))).toEqual(["simple", "simple", "standard", "standard", "complex", "complex"]);
  });

  it("formats tokens and finds the policies that use a profile", () => {
    expect([999, 32_000, 128_000, 1_048_576].map(tokens)).toEqual(["999", "32k", "128k", "1M"]);
    const p = (id: string, tasks: ModelPolicy["tasks"]) => ({ id, name: id, tasks }) as ModelPolicy;
    expect(policiesUsing("a", [p("x", { chat: route([], ["a"], []) }), p("y", { chat: route(["b"], [], []) })]).map((x) => x.id)).toEqual(["x"]);
  });
});
