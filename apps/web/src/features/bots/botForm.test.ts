import { describe, expect, it } from "vitest";
import type { Bot, PublicProvider } from "@botyard/core";
import { ApiError } from "../../lib/api.ts";
import { isDirty, newDraft, quickDraftState, readQuickDraft, serverError, toDraft, toInput, toPatch, validate } from "./botForm.ts";
import { filterModels } from "./ModelCombobox.tsx";
import { moveItem } from "./RoutingSection.tsx";

const provider = (id: string, kind: PublicProvider["kind"], name = id): PublicProvider => ({ id, name, kind, headers: {}, hasApiKey: false, createdAt: 0, updatedAt: 0 });
const providers = [provider("prv_or", "openrouter", "OpenRouter"), provider("prv_vllm", "openai-compatible"), provider("prv_demo", "mock")];

const atlas: Bot = {
  id: "bot_atlas",
  name: "Atlas",
  role: "Research",
  instructions: "Be careful.",
  color: "#3867C8",
  glyph: "circle",
  routing: {
    primary: { provider: "prv_or", model: "anthropic/claude-sonnet-5.5" },
    fallbacks: [
      { provider: "prv_vllm", model: "meta/llama-4-70b" },
      { provider: "prv_demo", model: "demo" },
    ],
    cheap: { provider: "prv_or", model: "openai/gpt-6-mini" },
    maxDailyUsd: 25,
    openrouter: { sort: "price", order: ["anthropic"], allowFallbacks: false },
  },
  computer: { enabled: true, autoStart: false, idleShutdownSeconds: 90, memoryMiB: 512, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: ["bot_juno"],
  requireApprovalFor: ["computer_exec"],
  createdAt: 1,
  updatedAt: 2,
};

describe("bot form model", () => {
  it("round-trips a bot without changing it", () => {
    const input = toInput(toDraft(atlas), providers);
    // Instructions are not part of the form: nobody types them.
    const { id: _id, createdAt: _c, updatedAt: _u, instructions: _i, ...rest } = atlas;
    expect(input).toEqual({
      ...rest,
      connectedBots: [],
      approvalRules: [],
      backgroundApprovalProfile: "bot_default",
    });
    expect(toDraft(atlas).computer.idleMinutes).toBe("1.5");
  });

  it("gives a bot saved before disks had a size the default, and checks the size's range", () => {
    const { diskMiB: _none, ...computer } = atlas.computer;
    const old = { ...atlas, computer } as unknown as Bot;
    const d = toDraft(old);
    expect(d.computer.diskMiB).toBe(2048);
    expect(newDraft(providers, []).computer.diskMiB).toBe(2048);
    d.computer.diskMiB = 8192;
    expect(toPatch(old, d, providers).computer?.diskMiB).toBe(8192);
    d.computer.diskMiB = 32;
    expect(validate(d, providers).disk).toBe("Disk size must be between 64 MiB and 64 GiB.");
  });

  it("patches only the fields that changed", () => {
    const d = toDraft(atlas);
    expect(toPatch(atlas, d, providers)).toEqual({});
    d.name = "Atlas 2";
    d.computer.idleMinutes = "10";
    const patch = toPatch(atlas, d, providers);
    expect(Object.keys(patch).sort()).toEqual(["computer", "name"]);
    expect(patch.computer?.idleShutdownSeconds).toBe(600);
  });

  it("tracks dirtiness by value, not by edits", () => {
    const base = toDraft(atlas);
    const d = toDraft(atlas);
    d.role = "Research!";
    expect(isDirty(base, d, providers)).toBe(true);
    d.role = "Research";
    expect(isDirty(base, d, providers)).toBe(false);
  });

  it("drops OpenRouter preferences once no model uses OpenRouter, and the cheap model when off", () => {
    const d = toDraft(atlas);
    d.primary = { provider: "prv_vllm", model: "x" };
    d.cheapEnabled = false;
    const input = toInput(d, providers);
    expect(input.routing?.openrouter).toBeUndefined();
    expect(input.routing?.cheap).toBeUndefined();
    d.canMessageAll = true;
    expect(toInput(d, providers).canMessage).toBe("all");
  });

  it("starts new bots on OpenRouter with an unused colour and glyph", () => {
    const d = newDraft(providers, [atlas]);
    expect(d.primary).toEqual({ provider: "prv_or", model: "" });
    expect(d.color).not.toBe("#3867C8");
    expect(d.glyph).not.toBe("circle");
    expect(newDraft([provider("prv_demo", "mock")], []).primary).toEqual({ provider: "prv_demo", model: "demo" });
  });

  it("validates in plain sentences", () => {
    const d = newDraft(providers, []);
    d.modelMode = "pinned";
    d.maxDailyUsd = "lots";
    d.computer.idleMinutes = "0";
    d.fallbacks = [{ key: "k", provider: "prv_gone", model: "m" }];
    const e = validate(d, providers);
    expect(e.name).toBe("Give the bot a name.");
    expect(e.primary).toBe("Enter the primary model slug.");
    expect(e["fallbacks.0"]).toMatch(/no longer exists/);
    expect(e.maxDailyUsd).toMatch(/US dollars/);
    expect(e.idle).toMatch(/minutes/);
    expect(validate(toDraft(atlas), providers)).toEqual({});
  });

  it("starts new bots on the workspace default policy", () => {
    const d = newDraft(providers, []);
    d.name = "Pike";
    expect(d.modelMode).toBe("policy");
    const input = toInput(d, providers);
    expect(input).not.toHaveProperty("routing");
    expect(input).not.toHaveProperty("modelPolicyId");
    expect(validate(d, providers)).toEqual({});
    d.modelPolicyId = "pol_fast";
    d.pinnedTier = "complex";
    expect(toInput(d, providers)).toMatchObject({ modelPolicyId: "pol_fast", pinnedTier: "complex" });
  });

  it("reads the mode from the bot and clears model fields with null when they go away", () => {
    expect(toDraft(atlas).modelMode).toBe("pinned");
    const policyBot: Bot = { ...atlas, routing: undefined, modelPolicyId: "pol_fast", pinnedTier: "simple" };
    expect(toDraft(policyBot)).toMatchObject({ modelMode: "policy", modelPolicyId: "pol_fast", pinnedTier: "simple" });

    // Pinned -> workspace default policy: the pinned model is removed.
    const d = toDraft(atlas);
    d.modelMode = "policy";
    expect(toPatch(atlas, d, providers)).toEqual({ routing: null });
    // Pinned -> a named policy.
    d.modelPolicyId = "pol_fast";
    expect(toPatch(atlas, d, providers)).toEqual({ routing: null, modelPolicyId: "pol_fast" });

    // Own policy -> default, and unpin the tier.
    const p = toDraft(policyBot);
    p.modelPolicyId = "";
    p.pinnedTier = "";
    expect(toPatch(policyBot, p, providers)).toEqual({ modelPolicyId: null, pinnedTier: null });
  });

  it("never reads or sends model fields for members", () => {
    const member = { scope: { models: false } };
    const { routing: _r, ...memberBot } = atlas;
    const d = toDraft(memberBot);
    d.name = "Atlas 2";
    const input = toInput(d, [], member.scope);
    for (const key of ["routing", "modelPolicyId", "pinnedTier"]) expect(input).not.toHaveProperty(key);
    expect(toPatch(memberBot, d, [], member.scope)).toEqual({ name: "Atlas 2" });
    // Model problems are not the member's to fix.
    d.modelMode = "pinned";
    expect(validate(d, [], member.scope)).toEqual({});
  });

  it("maps server errors onto fields", () => {
    expect(serverError(new ApiError(409, "conflict", "A bot named Atlas already exists."))).toEqual({ message: "A bot named Atlas already exists.", field: "name" });
    expect(serverError(new ApiError(400, "invalid_request", "routing.primary.model: Too small")).field).toBe("primary");
    expect(serverError(new ApiError(400, "invalid_request", "routing.fallbacks.1.model: Too small")).field).toBe("fallbacks.1");
    expect(serverError(new ApiError(400, "invalid_request", "Provider prv_x does not exist."))).toEqual({ message: "Provider prv_x does not exist." });
    expect(serverError(new ApiError(400, "invalid_request", "This bot's computer already has a 4096 MiB disk, and a disk cannot be made smaller. Choose 4096 MiB or more.")).field).toBe("disk");
  });

  it("trims approval rule tool patterns and drops blank rules on save", () => {
    const d = toDraft(atlas);
    d.approvalRules = [
      { id: "r1", tool: "  mcp_github__*  ", scope: "background", action: "ask", condition: { kind: "always" } },
      { id: "r2", tool: "   ", scope: "all", action: "deny", condition: { kind: "always" } },
    ];
    expect(toInput(d, providers).approvalRules).toEqual([
      { id: "r1", tool: "mcp_github__*", scope: "background", action: "ask", condition: { kind: "always" } },
    ]);
  });

  it("round-trips, clears with null, and validates bot voice preferences for both admins and members", () => {
    const withVoice: Bot = { ...atlas, voice: { name: "coral", instructions: "Keep spoken replies brief." } };
    const d = toDraft(withVoice);
    expect(d.voice).toEqual({ name: "coral", instructions: "Keep spoken replies brief." });
    expect(toInput(d, providers).voice).toEqual({ name: "coral", instructions: "Keep spoken replies brief." });

    // Clearing voice sends `voice: null` even for member creators (models: false).
    d.voice = { name: "", instructions: "   " };
    expect(toPatch(withVoice, d, providers)).toEqual({ voice: null });
    const { routing: _r, ...memberWithVoice } = withVoice;
    expect(toPatch(memberWithVoice, d, [], { models: false })).toEqual({ voice: null });

    // Validation bounds
    d.voice = { name: "x".repeat(61), instructions: "y".repeat(1001) };
    const errs = validate(d, providers);
    expect(errs["voice.name"]).toMatch(/60/);
    expect(errs["voice.instructions"]).toMatch(/1,000/);
  });

  it("filters models by every typed word and moves items", () => {
    const models = [{ id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet" }, { id: "openai/gpt-6-mini" }];
    expect(filterModels(models, "claude son").map((m) => m.id)).toEqual(["anthropic/claude-sonnet-5.5"]);
    expect(filterModels(models, "")).toHaveLength(2);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
  });
});

describe("quick draft history state", () => {
  it("round-trips only the name, colour and shape", () => {
    const draft = { ...newDraft(providers, []), name: "Invoice checker", color: "#854FB2", glyph: "hex" as const, role: "Finance" };
    const state = quickDraftState(draft);
    expect(state).toEqual({ newBotDraft: { name: "Invoice checker", color: "#854FB2", glyph: "hex" } });
    expect(readQuickDraft({ ...state, key: "k", __TSR_index: 1 })).toEqual({ name: "Invoice checker", color: "#854FB2", glyph: "hex" });
  });

  it("ignores missing or unexpected state field by field", () => {
    for (const nothing of [undefined, null, "x", {}, { key: "k", __TSR_index: 0 }, { newBotDraft: "x" }, { newBotDraft: { color: "#000000", glyph: "star", name: 4 } }]) {
      expect(readQuickDraft(nothing)).toBeUndefined();
    }
    expect(readQuickDraft({ newBotDraft: { name: "x".repeat(60), color: "#854fb2", glyph: "star", role: "kept out" } })).toEqual({ name: "x".repeat(40), color: "#854FB2" });
  });
});
