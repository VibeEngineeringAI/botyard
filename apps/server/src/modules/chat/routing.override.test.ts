import { describe, expect, it } from "vitest";
import { Bot, ModelPolicy, ModelProfile, type ComplexityTier, type TaskKind } from "@botyard/core";
import { routeCandidates, type Availability } from "../models/directory.ts";
import { planWith, stepUpOrder } from "./routing.ts";

const availability: Availability = {
  demoOnly: false,
  kindOf: (id) => (id === "prv_demo" ? "mock" : "openai"),
  permitsPin: (ref) => ref.provider !== "prv_demo",
};

const stamps = { createdAt: 0, updatedAt: 0 };

function profile(id: string, model: string, tier: "small" | "medium" | "large") {
  return ModelProfile.parse({ ...stamps, id, label: model, provider: "prv_openai", model, tier });
}

describe("overridePolicy routing precedence through planWith and stepUpOrder", () => {
  it("keeps pinned models ahead of all policy tiers when overridePolicy is true", async () => {
    const pSmall = profile("mpf_s", "gpt-6-luna", "small");
    const pMed = profile("mpf_m", "gpt-6.2-sol", "medium");
    const pLarge = profile("mpf_l", "gpt-6.2-astra", "large");
    const profiles = new Map([pSmall, pMed, pLarge].map((p) => [p.id, p]));
    const policy = ModelPolicy.parse({
      ...stamps,
      id: "mpl_std",
      name: "Standard",
      isDefault: true,
      tasks: {
        chat: { simple: [pSmall.id], standard: [pMed.id], complex: [pLarge.id] },
      },
      complexity: {},
      compaction: {},
      review: {},
    });

    const overrideBot = Bot.parse({
      ...stamps,
      id: "bot_override",
      name: "Pinned",
      color: "#000000",
      glyph: "circle",
      computer: {},
      routing: {
        overridePolicy: true,
        primary: { provider: "prv_openai", model: "custom-pinned-primary" },
        fallbacks: [{ provider: "prv_openai", model: "custom-pinned-fallback" }],
        cheap: { provider: "prv_openai", model: "custom-pinned-cheap" },
      },
    });

    const resolve = async (task: TaskKind, tier: ComplexityTier) => ({
      policy,
      candidates: routeCandidates(profiles, policy, overrideBot, task, tier, availability),
    });

    const chatPlan = await planWith(overrideBot, "chat", "simple", resolve);
    expect(chatPlan.candidates.map((c) => c.model)).toEqual([
      "custom-pinned-primary",
      "custom-pinned-fallback",
      "gpt-6-luna",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
    ]);

    const titlePlan = await planWith(overrideBot, "title", "standard", resolve);
    expect(titlePlan.candidates.map((c) => c.model)).toEqual([
      "custom-pinned-cheap",
      "custom-pinned-primary",
      "custom-pinned-fallback",
      "gpt-6.2-sol",
    ]);
  });

  it("keeps legacy pins (without overridePolicy) behind all policy tiers in stepUpOrder", () => {
    const ordered = stepUpOrder([
      {
        tier: "simple",
        candidates: [
          { provider: "prv_openai", model: "gpt-6-luna", profileId: "mpf_s" },
          { provider: "prv_openai", model: "legacy-pin" },
        ],
      },
      {
        tier: "standard",
        candidates: [
          { provider: "prv_openai", model: "gpt-6.2-sol", profileId: "mpf_m" },
          { provider: "prv_openai", model: "legacy-pin" },
        ],
      },
    ]);
    expect(ordered.map((c) => c.model)).toEqual(["gpt-6-luna", "gpt-6.2-sol", "legacy-pin"]);
  });
});
