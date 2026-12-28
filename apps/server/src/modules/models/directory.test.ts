import { describe, expect, it } from "vitest";
import { ModelPolicy, ModelProfile } from "@botyard/core";
import { routeCandidates, type Availability } from "./directory.ts";

const availability: Availability = {
  demoOnly: false,
  kindOf: (id) => (id === "prv_ant" ? "anthropic" : id === "prv_oai" ? "openai" : undefined),
  permitsPin: () => true,
};

describe("routeCandidates workingTokens", () => {
  it("carries workingTokens from profiles, omits it when absent, and preserves it on matching pins", () => {
    const wide = ModelProfile.parse({
      id: "mpf_wide", label: "Wide", provider: "prv_ant", model: "claude-sonnet-5-6", tier: "medium",
      contextTokens: 1_000_000, workingTokens: 200_000, createdAt: 0, updatedAt: 0,
    });
    const plain = ModelProfile.parse({
      id: "mpf_plain", label: "Plain", provider: "prv_oai", model: "gpt-6-luna", tier: "small",
      contextTokens: 128_000, createdAt: 0, updatedAt: 0,
    });
    const profiles = new Map([[wide.id, wide], [plain.id, plain]]);
    const policy = ModelPolicy.parse({
      id: "pol_1", name: "Standard",
      tasks: { chat: { simple: [plain.id], standard: [wide.id, plain.id], complex: [wide.id] } },
      complexity: {}, compaction: {},
      createdAt: 0, updatedAt: 0,
    });

    const candidates = routeCandidates(profiles, policy, undefined, "chat", "standard", availability);
    expect(candidates[0]).toMatchObject({ profileId: wide.id, contextTokens: 1_000_000, workingTokens: 200_000 });
    expect(candidates[1]).toMatchObject({ profileId: plain.id, contextTokens: 128_000 });
    expect(candidates[1]).not.toHaveProperty("workingTokens");

    // A bot pinning the same model with overridePolicy still inherits the profile's workingTokens.
    const pinned = routeCandidates(
      profiles,
      policy,
      { routing: { primary: { provider: "prv_ant", model: "claude-sonnet-5-6" }, fallbacks: [], overridePolicy: true } },
      "chat",
      "standard",
      availability,
    );
    expect(pinned[0]).toMatchObject({ profileId: wide.id, contextTokens: 1_000_000, workingTokens: 200_000 });
  });
});
