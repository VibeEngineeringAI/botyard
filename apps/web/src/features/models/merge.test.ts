import { describe, expect, it } from "vitest";
import { ReviewSettings, reviewSettings as coreReviewSettings } from "@botyard/core";
import { DEFAULT_REVIEW_SETTINGS, mergeDrafts, reviewSettings, toDraft } from "./merge.ts";
import { policy } from "./testkit.ts";

const base = toDraft(policy("p", "P", { tasks: { chat: { simple: ["a"], standard: ["a"], complex: ["a"] } } }));
const withChat = (simple: string[], complex: string[]) => ({ ...base, tasks: { chat: { simple, standard: ["a"], complex } } });

describe("mergeDrafts", () => {
  it("takes each side's change to a different cell", () => {
    const { draft, conflicts } = mergeDrafts(base, withChat(["a", "b"], ["a"]), withChat(["a"], ["c"]));
    expect(draft.tasks.chat).toEqual({ simple: ["a", "b"], standard: ["a"], complex: ["c"] });
    expect(conflicts).toEqual([]);
  });

  it("flags a cell both changed differently and keeps mine; the same change on both sides is no conflict", () => {
    expect(mergeDrafts(base, withChat(["b"], ["a"]), withChat(["c"], ["a"])).conflicts).toEqual([{ kind: "cell", task: "chat", tier: "simple" }]);
    expect(mergeDrafts(base, withChat(["b"], ["a"]), withChat(["c"], ["a"])).draft.tasks.chat?.simple).toEqual(["b"]);
    expect(mergeDrafts(base, withChat(["b"], ["a"]), withChat(["b"], ["a"])).conflicts).toEqual([]);
  });

  it("merges settings per field and drops a task whose cells all end up empty", () => {
    const mine = { ...withChat([], []), tasks: {}, review: { ...base.review, enabled: false } };
    const theirs = { ...base, review: { ...base.review, everyMessages: 42 } };
    const { draft, conflicts } = mergeDrafts(base, mine, theirs);
    expect(draft.review).toMatchObject({ enabled: false, everyMessages: 42 });
    expect(draft.tasks).toEqual({});
    expect(conflicts).toEqual([]);
  });

  it("keeps a held field (text not yet valid) as mine, flagging their change to it", () => {
    const theirs = { ...base, complexity: { ...base.complexity, recentTurns: 10, stepDownAfter: 7 } };
    const held = new Set(["recentTurns"]);
    const { draft, conflicts } = mergeDrafts(base, base, theirs, held);
    expect(draft.complexity.recentTurns).toBe(base.complexity.recentTurns);
    expect(draft.complexity.stepDownAfter).toBe(7);
    expect(conflicts).toEqual([{ kind: "setting", group: "complexity", field: "recentTurns" }]);
    expect(mergeDrafts(base, base, { ...base, review: { ...base.review, everyMessages: 42 } }, held).conflicts).toEqual([]);
    // Theirs equal to a valid value typed on the way to the held text still clashes with what is typed.
    const typed = { ...base, complexity: { ...base.complexity, recentTurns: 10 } };
    expect(mergeDrafts(base, typed, theirs, held).conflicts).toEqual([{ kind: "setting", group: "complexity", field: "recentTurns" }]);
  });
});

describe("reviewSettings", () => {
  it("defaults to core's ReviewSettings defaults (kept locally so the policy pages load no zod)", () => {
    expect(DEFAULT_REVIEW_SETTINGS).toEqual(ReviewSettings.parse({}));
    expect(reviewSettings(undefined)).toEqual(coreReviewSettings(undefined));
    expect(reviewSettings({})).toEqual(coreReviewSettings({}));
  });

  it("returns a policy's own settings as a copy the caller may change", () => {
    const own = { ...ReviewSettings.parse({}), everyMessages: 20 };
    const got = reviewSettings({ review: own });
    expect(got).toEqual(own);
    got.everyMessages = 3;
    expect(own.everyMessages).toBe(20);
    reviewSettings(undefined).enabled = false;
    expect(DEFAULT_REVIEW_SETTINGS.enabled).toBe(true);
  });
});
