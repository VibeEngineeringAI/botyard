import { describe, expect, it } from "vitest";
import { ComplexityReason, ComplexitySettings, type Message } from "@botyard/core";
import { assess, extractSignals, judgesShortPhrases, parseJudge, recordTurn, scoreSignals, stabilize, tierFor, wantsJudge } from "./complexity.ts";

const settings = ComplexitySettings.parse({});
const user = (text: string) => ({ role: "user" as const, author: { type: "user" as const }, meta: {}, parts: [{ type: "text", text }] });
const answer = (text: string, extra: Partial<Message> = {}) => ({ role: "assistant" as const, author: { type: "bot" as const, botId: "b" }, meta: {}, parts: [{ type: "text", text }], ...extra });

const STACK = `My server crashes on start:

TypeError: Cannot read properties of undefined (reading 'port')
    at loadConfig (/app/src/config.ts:42:17)
    at main (/app/src/index.ts:8:3)
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)

What is wrong?`;

const BUILD = `Build me a small inventory service for the warehouse team. Here is what it needs:
1. A REST API with endpoints to add, update, list and delete items, each with a SKU, a name, a quantity and a location.
2. Authentication so only staff accounts can change stock levels, with an audit log of who changed what.
3. A Postgres schema and migrations for the items and the audit log.
4. Tests for every endpoint, including the permission checks.
5. A Dockerfile and a short README that explains how to run it locally and how to deploy it.
Then set up CI so the tests run on every pull request.`;

describe("assessment table", () => {
  const cases: { name: string; request: string; recent?: ReturnType<typeof user | typeof answer>[]; tier: "simple" | "standard" | "complex" }[] = [
    { name: "a greeting", request: "hi there!", tier: "simple" },
    { name: "a one-line factual question", request: "What is the capital of Australia?", tier: "simple" },
    { name: "a request with a stack trace", request: STACK, tier: "standard" },
    { name: "a multi-step build task", request: BUILD, tier: "complex" },
    {
      name: "a follow-up correction",
      request: "No, that's wrong, it still fails with the same error.",
      recent: [user("Why does my build fail?"), answer("Try clearing the cache.")],
      tier: "standard",
    },
  ];
  for (const testCase of cases) {
    it(`puts ${testCase.name} in ${testCase.tier}`, () => {
      const signals = extractSignals({ request: user(testCase.request), recent: testCase.recent ?? [], conversationId: "c", settings });
      const { assessment } = assess({ signals, settings });
      expect(assessment.tier, JSON.stringify(assessment)).toBe(testCase.tier);
      expect(assessment.method).toBe("heuristic");
      for (const reason of assessment.reasons) expect(ComplexityReason.options).toContain(reason);
      // Signals and reasons are numbers, flags and fixed words: never the request's text.
      const json = JSON.stringify(assessment);
      const vocabulary = `${ComplexityReason.options.join(" ")} ${Object.keys(assessment.signals).join(" ")} ${Object.keys(assessment).join(" ")}`.toLowerCase();
      for (const word of testCase.request.match(/[A-Za-z]{6,}/g) ?? []) if (!vocabulary.includes(word.toLowerCase())) expect(json).not.toContain(word);
    });
  }

  it("names its reasons from the fixed vocabulary", () => {
    const stack = assess({ signals: extractSignals({ request: user(STACK), recent: [], conversationId: "c", settings }), settings }).assessment;
    expect(stack.reasons).toContain("contains-code");
    const build = assess({ signals: extractSignals({ request: user(BUILD), recent: [], conversationId: "c", settings }), settings }).assessment;
    expect(build.reasons).toEqual(expect.arrayContaining(["multi-step-request", "long-request"]));
    const hi = assess({ signals: extractSignals({ request: user("hi"), recent: [], conversationId: "c", settings }), settings }).assessment;
    expect(hi.reasons).toEqual(["short-simple-request"]);
  });

  it("recognises sequenced requests as multi-step", () => {
    const signals = extractSignals({ request: user("Build an API, then add tests, then deploy it."), recent: [], conversationId: "c", settings });
    expect(signals.multiStep).toBe(true);
    expect(extractSignals({ request: user("What happened then?"), recent: [], conversationId: "c", settings }).multiStep).toBe(false);
  });

  it("counts tool calls, failures, a retried request and an incomplete answer", () => {
    const tool = (state: string, output?: unknown) => ({ type: "tool-computer_exec", toolCallId: "x", state, input: {}, ...(output ? { output } : {}) });
    const signals = extractSignals({
      request: user("Why does the deploy script fail on staging?"),
      recent: [
        user("Why does the deploy script fail on staging?"),
        answer("", { parts: [tool("output-available", { exitCode: 1 }), tool("output-error"), tool("output-available", { exitCode: 0 })], meta: { incomplete: true } }),
      ],
      conversationId: "c",
      settings,
    });
    expect(signals).toMatchObject({ recentToolCalls: 3, recentToolFailures: 2, dissatisfaction: true, previousIncomplete: true });
    expect(scoreSignals(signals).reasons).toEqual(expect.arrayContaining(["heavy-tool-use", "tool-failures", "user-dissatisfied", "previous-answer-incomplete"]));
  });

  it("uses the person's recent conversations with the bot, leaving out this one", () => {
    const history = {
      conversations: [
        { conversationId: "c", tier: "simple" as const, turns: 9, escalations: 0, updatedAt: 9 },
        { conversationId: "a", tier: "complex" as const, turns: 4, escalations: 2, updatedAt: 5 },
        { conversationId: "b", tier: "complex" as const, turns: 4, escalations: 2, updatedAt: 4 },
      ],
    };
    const signals = extractSignals({ request: user("hello"), recent: [], history, conversationId: "c", settings });
    expect(signals).toMatchObject({ recentConversationTiers: ["complex", "complex"], recentEscalationRate: 0.5, basedOn: { conversations: 2 } });
    expect(scoreSignals(signals).reasons).toContain("history-suggests-harder");
    const easy = extractSignals({ request: user("hello"), recent: [], history: { conversations: [{ ...history.conversations[1]!, tier: "simple", escalations: 0 }] }, conversationId: "c", settings });
    expect(scoreSignals(easy).reasons).toContain("history-suggests-easier");
  });
});

describe("judge", () => {
  it("accepts only a bare number from 0 to 1", () => {
    expect(parseJudge("0.8")).toBe(0.8);
    expect(parseJudge(" 1 \n")).toBe(1);
    expect(parseJudge("0")).toBe(0);
    for (const garbage of ["0.8 because it is long", "1.5", "-0.2", "about 0.5", "0.2-0.4", "", "NaN", "high"]) expect(parseJudge(garbage)).toBeUndefined();
  });

  it("is asked never, always, or only near a threshold", () => {
    expect(wantsJudge(0.15, { ...settings, judge: "uncertain" })).toBe(false);
    expect(wantsJudge(0.3, { ...settings, judge: "uncertain" })).toBe(true);
    expect(wantsJudge(0.75, { ...settings, judge: "uncertain" })).toBe(true);
    expect(wantsJudge(0.15, { ...settings, judge: "always" })).toBe(true);
    expect(wantsJudge(0.35, { ...settings, judge: "off" })).toBe(false);
  });

  it("leaves simple short phrases to the heuristic unless short-phrase judging is turned on", () => {
    const request = "Prove the Riemann hypothesis.";
    const score = scoreSignals(extractSignals({ request: user(request), recent: [], conversationId: "c", settings })).score;
    expect(score).toBeLessThan(settings.thresholds.standard - settings.uncertainBand);
    // Off: the answer does not wait on a model call for an everyday message.
    expect(wantsJudge(score, settings, request, { shortPhrases: false })).toBe(false);
    expect(wantsJudge(score, settings, request, { shortPhrases: true })).toBe(true);
    // Off does not silence the other reasons to ask.
    expect(wantsJudge(0.3, settings, request, { shortPhrases: false })).toBe(true);
    expect(wantsJudge(score, { ...settings, judge: "always" }, request, { shortPhrases: false })).toBe(true);
  });

  it("judges short phrases only when the server opts in with BOTYARD_COMPLEXITY_JUDGE=1", () => {
    expect(judgesShortPhrases({})).toBe(false);
    expect(judgesShortPhrases({ BOTYARD_COMPLEXITY_JUDGE: "0" })).toBe(false);
    expect(judgesShortPhrases({ BOTYARD_COMPLEXITY_JUDGE: "1" })).toBe(true);
  });

  it("blends the judge's score in and says which way it moved", () => {
    const signals = extractSignals({ request: user("hi"), recent: [], conversationId: "c", settings });
    const raised = assess({ signals, settings, judgeScore: 1 }).assessment;
    expect(raised).toMatchObject({ method: "judge", tier: "standard", signals: { judgeScore: 1 } });
    expect(raised.reasons).toContain("judge-raised");
    const lowered = assess({ signals: extractSignals({ request: user(BUILD), recent: [], conversationId: "c", settings }), settings, judgeScore: 0 }).assessment;
    expect(lowered.reasons).toContain("judge-lowered");
  });
});

describe("stability and pins", () => {
  it("steps up at once and down only after stepDownAfter lower assessments in a row", () => {
    let state = stabilize("complex", undefined, 3).state;
    const tiers: string[] = [];
    for (const raw of ["simple", "simple", "standard", "simple", "simple", "simple"] as const) {
      const next = stabilize(raw, state, 3);
      tiers.push(next.tier);
      state = next.state;
    }
    expect(tiers).toEqual(["complex", "complex", "standard", "standard", "standard", "simple"]);
    expect(stabilize("complex", { tier: "simple", lowerStreak: 2 }, 3)).toEqual({ tier: "complex", state: { tier: "complex", lowerStreak: 0 }, held: false });
  });

  it("explains a held tier", () => {
    const signals = extractSignals({ request: user("thanks"), recent: [], conversationId: "c", settings });
    const { assessment, state } = assess({ signals, settings, state: { tier: "complex", lowerStreak: 0 } });
    expect(assessment).toMatchObject({ tier: "complex", rawTier: "simple", previousTier: "complex" });
    expect(assessment.reasons).toContain("held-by-step-down-rule");
    expect(state).toEqual({ tier: "complex", lowerStreak: 1 });
  });

  it("lets a pin override everything, and treats disabled complexity as standard", () => {
    const signals = extractSignals({ request: user(BUILD), recent: [], conversationId: "c", settings });
    expect(assess({ signals, settings, pinned: "simple" })).toMatchObject({ assessment: { tier: "simple", method: "pinned", reasons: ["pinned-by-admin"] } });
    expect(assess({ signals, settings, pinned: "simple" }).state).toBeUndefined();
    expect(assess({ signals, settings: { ...settings, enabled: false } })).toMatchObject({ assessment: { tier: "standard", method: "disabled", reasons: ["complexity-disabled"] } });
  });

  it("maps scores to tiers by the thresholds", () => {
    expect([0, 0.34, 0.35, 0.69, 0.7, 1].map((s) => tierFor(s, settings.thresholds))).toEqual(["simple", "simple", "standard", "standard", "complex", "complex"]);
  });
});

describe("history document", () => {
  it("keeps one bounded entry per conversation, newest first", () => {
    let history = null as ReturnType<typeof recordTurn> | null;
    for (let i = 0; i < 25; i++) history = recordTurn(history, { conversationId: `c${i}`, tier: "simple", escalated: false, at: i });
    history = recordTurn(history, { conversationId: "c24", tier: "complex", escalated: true, at: 100 });
    expect(history.conversations).toHaveLength(20);
    expect(history.conversations[0]).toEqual({ conversationId: "c24", tier: "complex", turns: 2, escalations: 1, updatedAt: 100 });
  });
});

it("counts computer timeouts with no exit code as failed tool calls", () => {
  const recent = [answer("", { parts: [{ type: "tool-computer_exec", state: "output-available",
    output: { exitCode: null, timedOut: true } }] })];
  expect(extractSignals({ request: user("Next"), recent, conversationId: "c", settings }).recentToolFailures).toBe(1);
});
