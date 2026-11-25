import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot } from "@botyard/core";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { atlas, balanced, policy, providers } from "../models/testkit.ts";
import { BotsPage } from "./BotsPage.tsx";
import { mockApi, resetFetch } from "./testApi.ts";

afterEach(resetFetch);

const pinned: Bot = { ...atlas, id: "bot_pike", name: "Pike", modelPolicyId: undefined, routing: { primary: { provider: "prv_or", model: "openai/gpt-6-mini" }, fallbacks: [{ provider: "prv_demo", model: "demo" }] } };
const onDefault: Bot = { ...atlas, id: "bot_wren", name: "Wren", modelPolicyId: undefined };
const fast = policy("pol_fast", "Fast");

describe("Bots roster", () => {
  it("shows admins each bot's policy or pinned model", async () => {
    mockApi({
      "GET /api/bots": () => ({ items: [{ ...atlas, modelPolicyId: "pol_fast" }, pinned, onDefault] }),
      "GET /api/providers": () => ({ items: providers }),
      "GET /api/models/policies": () => ({ items: [balanced, fast] }),
      "GET /api/computers": () => ({ items: [] }),
    });
    renderWithProviders(<BotsPage />);
    const list = await screen.findByRole("navigation", { name: "Bots" });
    await within(list).findByText("Fast");
    const rows = within(list).getAllByRole("link");
    expect(rows[0]!.textContent).toContain("PolicyFast");
    expect(rows[1]!.textContent).toContain("openai/gpt-6-mini");
    expect(rows[1]!.textContent).toContain("+1");
    expect(rows[2]!.textContent).toContain("Balanced (default)");
  });

  it("shows members no model text and never asks for providers or policies", async () => {
    const member = (b: Bot) => {
      const { routing: _r, modelPolicyId: _p, pinnedTier: _t, ...rest } = b;
      return rest;
    };
    const api = mockApi({ "GET /api/bots": () => ({ items: [member(atlas), member(pinned)] }), "GET /api/computers": () => ({ items: [] }) });
    renderWithProviders(<BotsPage />, undefined, { viewer: testMember });
    const list = await screen.findByRole("navigation", { name: "Bots" });
    await within(list).findByText("Pike");
    const text = list.textContent ?? "";
    for (const word of ["Policy", "gpt", "demo", "OpenRouter", "Balanced"]) expect(text).not.toContain(word);
    expect(api.calls.some((c) => c.path.startsWith("/api/providers") || c.path.startsWith("/api/models"))).toBe(false);
  });
});
