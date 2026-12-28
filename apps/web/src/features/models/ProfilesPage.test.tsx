import { QueryClient } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProfile, ProviderModel } from "@botyard/core";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, mockApi, resetFetch } from "../bots/testApi.ts";
import { ProfilesPage } from "./ProfilesPage.tsx";
import { balanced, haiku, profile, providers, sonnet, tiny } from "./testkit.ts";

afterEach(resetFetch);

function server(extra: Record<string, (body: unknown) => unknown> = {}) {
  let profiles: ModelProfile[] = [haiku, sonnet, tiny];
  return mockApi({
    "GET /api/models/profiles": () => ({ items: profiles }),
    "GET /api/models/policies": () => ({ items: [balanced] }),
    "GET /api/providers": () => ({ items: providers }),
    "POST /api/models/profiles": (body) => {
      const p = { ...haiku, ...(body as object), id: "pf_new" } as ModelProfile;
      profiles = [...profiles, p];
      return p;
    },
    ...extra,
  });
}

const table = async () => within(await screen.findByRole("table", { name: "Model profiles" }));

describe("ProfilesPage", () => {
  it("lists profiles with their facts and the policies that use them", async () => {
    server();
    renderWithProviders(<ProfilesPage />);
    const t = await table();
    const rows = t.getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0]!.textContent)).toEqual(["HaikuOpenRouter", "TinyOpenRouter", "SonnetOpenRouter"]);
    const sonnetRow = rows[2]!;
    expect(sonnetRow.textContent).toContain("anthropic/claude-sonnet-5.5");
    expect(sonnetRow.textContent).toContain("200k");
    expect(sonnetRow.textContent).toContain("$3 / $15");
    expect(within(sonnetRow).getByRole("link", { name: "Balanced" }).getAttribute("href")).toBe("/models/policies/pol_balanced");
    expect(rows[1]!.textContent).toContain("Text only");
    expect(rows[1]!.textContent).toContain("No policy");
  });

  it("creates a profile from the dialog and validates it first", async () => {
    const api = server();
    renderWithProviders(<ProfilesPage />);
    await table();
    await userEvent.click(screen.getByRole("button", { name: /New/ }));
    const dialog = await screen.findByRole("dialog", { name: "New model profile" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Add profile" }));
    expect(within(dialog).getByText("Give the profile a name admins will recognise.")).toBeTruthy();
    expect(within(dialog).getByText("Enter the model slug.")).toBeTruthy();
    expect(api.writes()).toEqual([]);

    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Opus");
    await userEvent.type(within(dialog).getByRole("combobox", { name: "Model" }), "anthropic/claude-opus-5.5");
    await userEvent.selectOptions(within(dialog).getByRole("combobox", { name: "Tier" }), "large");
    await userEvent.clear(within(dialog).getByRole("textbox", { name: "Context window" }));
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Context window" }), "200000");
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Reasoning" }));
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Input price" }), "15");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add profile" }));
    expect(within(dialog).getByText("Enter both prices, or neither.")).toBeTruthy();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Output price" }), "75");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add profile" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]).toEqual({
      method: "POST",
      path: "/api/models/profiles",
      body: {
        label: "Opus",
        provider: "prv_or",
        model: "anthropic/claude-opus-5.5",
        tier: "large",
        contextTokens: 200000,
        supports: { tools: true, images: false, reasoning: true },
        price: { inputPerMTok: 15, outputPerMTok: 75 },
        enabled: true,
        notes: "",
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New model profile" })).toBeNull());
  });

  it("edits a profile and switches one off from the table", async () => {
    const api = server({
      "PATCH /api/models/profiles/pf_haiku": (body) => ({ ...haiku, ...(body as object) }),
    });
    renderWithProviders(<ProfilesPage />);
    const t = await table();
    await userEvent.click(t.getByRole("switch", { name: "Haiku enabled" }));
    await waitFor(() => expect(api.writes()[0]).toEqual({ method: "PATCH", path: "/api/models/profiles/pf_haiku", body: { enabled: false } }));

    await userEvent.click(t.getByRole("button", { name: "Actions for Haiku" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Haiku" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.type(name, "Haiku fast");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes()[1]!.body).toMatchObject({ label: "Haiku fast", model: "anthropic/claude-haiku-5.5", price: { inputPerMTok: 1, outputPerMTok: 5 } });
  });

  it("prices a model at the provider's published price unless the profile sets its own, which can be taken away again", async () => {
    const openai = { ...providers[0]!, id: "prv_oai", name: "OpenAI", kind: "openai" as const };
    const mini = profile("pf_mini", "Mini", { provider: "prv_oai", model: "gpt-5.4-mini" });
    const astra = profile("pf_astra", "Astra", { provider: "prv_oai", model: "gpt-6.2-astra", price: { inputPerMTok: 6, outputPerMTok: 30, cacheWritePerMTok: 7 } });
    const api = server({
      "GET /api/models/profiles": () => ({ items: [mini, astra, tiny] }),
      "GET /api/providers": () => ({ items: [...providers, openai] }),
      "PATCH /api/models/profiles/pf_mini": (body) => ({ ...mini, ...(body as object) }),
      "PATCH /api/models/profiles/pf_astra": (body) => ({ ...astra, ...(body as object) }),
    });
    renderWithProviders(<ProfilesPage />);
    const t = await table();
    const price = (name: string) => within(t.getByRole("row", { name: new RegExp(`^${name}`) })).getAllByRole("cell")[5]!.textContent;
    expect(price("Mini")).toBe("$0.75 / $4.5Published");
    expect(price("Astra")).toBe("$6 / $30Your price");
    // A model nobody publishes a price for, at a provider that reports its own costs.
    expect(price("Tiny")).toBe("Unknown");

    // Without a price of its own the editor says what will be charged, and takes an override.
    await userEvent.click(t.getByRole("button", { name: "Actions for Mini" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    let dialog = within(await screen.findByRole("dialog", { name: "Edit Mini" }));
    expect(dialog.getByLabelText("How calls to this model are priced").textContent).toBe(
      "Leave these empty to use OpenAI's published price: $0.75 in, $0.075 cached, $4.5 out, as checked on 24 Dec 2026. Enter your own if you pay something else.",
    );
    expect(dialog.getByRole("textbox", { name: "Input price" }).getAttribute("placeholder")).toBe("0.75");
    expect(dialog.getByRole("textbox", { name: "Cached input price" }).getAttribute("placeholder")).toBe("0.075");
    // With a price of your own, an empty cached price means your input price, not the published cached one.
    await userEvent.type(dialog.getByRole("textbox", { name: "Input price" }), "0.5");
    expect(dialog.getByRole("textbox", { name: "Cached input price" }).getAttribute("placeholder")).toBe("Same as input");
    await userEvent.clear(dialog.getByRole("textbox", { name: "Input price" }));
    expect(dialog.getByRole("textbox", { name: "Cached input price" }).getAttribute("placeholder")).toBe("0.075");
    await userEvent.type(dialog.getByRole("textbox", { name: "Cached input price" }), "0.05");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(dialog.getByText("Enter the input and output prices too, or leave all three empty.")).toBeTruthy();
    await userEvent.type(dialog.getByRole("textbox", { name: "Input price" }), "0.5");
    await userEvent.type(dialog.getByRole("textbox", { name: "Output price" }), "3");
    expect(dialog.getByLabelText("How calls to this model are priced").textContent).toContain("Your price is used instead of OpenAI's published one ($0.75 in, $0.075 cached, $4.5 out).");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ price: { inputPerMTok: 0.5, outputPerMTok: 3, cacheReadPerMTok: 0.05 } });

    // Emptying the fields of a profile with its own price sends price: null, which goes back to the published one.
    await userEvent.click(t.getByRole("button", { name: "Actions for Astra" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    dialog = within(await screen.findByRole("dialog", { name: "Edit Astra" }));
    expect(dialog.getByLabelText("How calls to this model are priced").textContent).toContain("published one ($8 in, $0.4 cached, $40 out (more for prompts over 272k tokens))");
    // Its own price has no cached rate, so cached input is charged at its $6, not the published $0.40.
    expect(dialog.getByRole("textbox", { name: "Cached input price" }).getAttribute("placeholder")).toBe("Same as input");
    // A price field the editor does not show is kept when the others change.
    await userEvent.clear(dialog.getByRole("textbox", { name: "Output price" }));
    await userEvent.type(dialog.getByRole("textbox", { name: "Output price" }), "31");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect((api.writes()[1]!.body as { price: unknown }).price).toEqual({ inputPerMTok: 6, outputPerMTok: 31, cacheWritePerMTok: 7 });

    await userEvent.click(t.getByRole("button", { name: "Actions for Astra" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    dialog = within(await screen.findByRole("dialog", { name: "Edit Astra" }));
    await userEvent.clear(dialog.getByRole("textbox", { name: "Input price" }));
    await userEvent.clear(dialog.getByRole("textbox", { name: "Output price" }));
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(3));
    expect((api.writes()[2]!.body as { price: unknown }).price).toBeNull();
  });

  it("shows the server's refusal plainly when a policy still uses the profile", async () => {
    server({ "DELETE /api/models/profiles/pf_sonnet": () => apiError(409, "conflict", "Profile is used by Balanced.") });
    renderWithProviders(<ProfilesPage />);
    const t = await table();
    await userEvent.click(t.getByRole("button", { name: "Actions for Sonnet" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Sonnet?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete profile" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Profile is used by Balanced.");
  });

  it("auto-fills from a listed model without overwriting hand-edited fields, shows OpenRouter price hint and retirement notice", async () => {
    const listed: ProviderModel[] = [
      {
        id: "anthropic/claude-sonnet-5.6",
        name: "Claude Sonnet 5.6",
        contextLength: 1_000_000,
        workingTokens: 200_000,
        maxOutputTokens: 64_000,
        supports: { tools: true, images: true, reasoning: true },
        price: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
        retiresAt: Date.UTC(2027, 0, 28),
      },
      {
        id: "openai/gpt-6-luna",
        name: "GPT-6 Luna",
        contextLength: 500_000,
        workingTokens: 150_000,
        maxOutputTokens: 32_000,
        supports: { tools: false, images: false, reasoning: false },
      },
    ];
    const api = server({ "GET /api/providers/prv_or/models": () => ({ items: listed }) });
    renderWithProviders(<ProfilesPage />);
    await table();
    // Loading ProfilesPage must not fetch provider model lists.
    expect(api.calls.some((c) => c.path.includes("/models"))).toBe(true);
    expect(api.calls.some((c) => c.path === "/api/providers/prv_or/models")).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: /New/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "New model profile" }));
    // Reasoning effort is hidden while Reasoning is unticked.
    expect(dialog.queryByRole("combobox", { name: "Reasoning effort" })).toBeNull();

    // Open combobox and pick Claude Sonnet 5.6.
    await userEvent.click(dialog.getByRole("combobox", { name: "Model" }));
    await userEvent.click(await dialog.findByRole("option", { name: /anthropic\/claude-sonnet-5\.6/ }));

    expect((dialog.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Claude Sonnet 5.6");
    expect((dialog.getByRole("textbox", { name: "Context window" }) as HTMLInputElement).value).toBe("1000000");
    expect((dialog.getByRole("textbox", { name: "Summarize above" }) as HTMLInputElement).value).toBe("200000");
    expect((dialog.getByRole("textbox", { name: "Max output" }) as HTMLInputElement).value).toBe("");
    expect(dialog.getByText("Tokens. Optional, up to 64,000.")).toBeTruthy();
    expect((dialog.getByRole("checkbox", { name: "Images" }) as HTMLInputElement).checked).toBe(true);
    expect((dialog.getByRole("checkbox", { name: "Reasoning" }) as HTMLInputElement).checked).toBe(true);
    expect(dialog.getByRole("combobox", { name: "Reasoning effort" })).toBeTruthy();
    expect(dialog.getByText("The provider stops serving this model on 28 Jan 2027.")).toBeTruthy();
    // OpenRouter stated price shows as placeholders and hint, never saved as own price.
    expect(dialog.getByRole("textbox", { name: "Input price" }).getAttribute("placeholder")).toBe("2");
    expect(dialog.getByRole("textbox", { name: "Output price" }).getAttribute("placeholder")).toBe("10");
    expect(dialog.getByLabelText("How calls to this model are priced").textContent).toContain("$2 in, $0.1 cached, $10 out");

    // Edit Name and Summarize above by hand, then pick another listed model: edited fields survive, untouched fields update.
    const nameField = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.clear(nameField);
    await userEvent.type(nameField, "My custom name");
    const workingField = dialog.getByRole("textbox", { name: "Summarize above" });
    await userEvent.clear(workingField);
    await userEvent.type(workingField, "120000");
    await userEvent.click(dialog.getByRole("combobox", { name: "Model" }));
    await userEvent.click(await dialog.findByRole("option", { name: /openai\/gpt-6-luna/ }));
    expect((nameField as HTMLInputElement).value).toBe("My custom name");
    expect((workingField as HTMLInputElement).value).toBe("120000");
    expect((dialog.getByRole("textbox", { name: "Context window" }) as HTMLInputElement).value).toBe("500000");
    expect((dialog.getByRole("textbox", { name: "Max output" }) as HTMLInputElement).value).toBe("");
    expect((dialog.getByRole("checkbox", { name: "Tools" }) as HTMLInputElement).checked).toBe(false);
    expect((dialog.getByRole("checkbox", { name: "Reasoning" }) as HTMLInputElement).checked).toBe(false);

    // Validation: Summarize above cannot exceed context window.
    await userEvent.clear(workingField);
    await userEvent.type(workingField, "600000");
    await userEvent.click(dialog.getByRole("button", { name: "Add profile" }));
    expect(dialog.getByText("Can't be larger than the context window.")).toBeTruthy();
    expect(api.writes()).toEqual([]);

    // Fix Summarize above, tick Reasoning + effort, save: price is NOT sent.
    await userEvent.clear(workingField);
    await userEvent.type(workingField, "120000");
    await userEvent.click(dialog.getByRole("checkbox", { name: "Reasoning" }));
    await userEvent.selectOptions(dialog.getByRole("combobox", { name: "Reasoning effort" }), "high");
    await userEvent.click(dialog.getByRole("button", { name: "Add profile" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toEqual({
      label: "My custom name",
      provider: "prv_or",
      model: "openai/gpt-6-luna",
      tier: "medium",
      contextTokens: 500000,
      workingTokens: 120000,
      supports: { tools: false, images: false, reasoning: true },
      effort: "high",
      enabled: true,
      notes: "",
    });
  });

  it("sends null when optional fields are emptied on an existing profile, and shows working tokens and cached retirements in the table", async () => {
    const detailed = profile("pf_det", "Detailed", {
      provider: "prv_or",
      model: "anthropic/claude-sonnet-4.6",
      contextTokens: 1_000_000,
      workingTokens: 200_000,
      maxOutputTokens: 16_384,
      supports: { tools: true, images: true, reasoning: true },
      effort: "medium",
    });
    const api = server({
      "GET /api/models/profiles": () => ({ items: [detailed, tiny] }),
      "PATCH /api/models/profiles/pf_det": (body) => ({ ...detailed, ...(body as object) }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Pre-seed provider models in cache: ProfilesPage flags retiring models from cache without fetching.
    client.setQueryData(qk.providers.models("prv_or"), {
      items: [{ id: "anthropic/claude-sonnet-4.6", retiresAt: Date.UTC(2027, 0, 28) }],
    });
    renderWithProviders(<ProfilesPage />, client);
    const t = await table();
    const row = t.getByRole("row", { name: /Detailed/ });
    expect(row.textContent).toContain("1M");
    expect(row.textContent).toContain("200k working");
    expect(row.textContent).toContain("Retires 28 Jan 2027");
    expect(t.getByRole("row", { name: /Tiny/ }).textContent).not.toContain("working");
    expect(api.calls.some((c) => c.path === "/api/providers/prv_or/models")).toBe(false);

    await userEvent.click(t.getByRole("button", { name: "Actions for Detailed" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit Detailed" }));
    await userEvent.clear(dialog.getByRole("textbox", { name: "Summarize above" }));
    await userEvent.clear(dialog.getByRole("textbox", { name: "Max output" }));
    await userEvent.selectOptions(dialog.getByRole("combobox", { name: "Reasoning effort" }), "");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({
      workingTokens: null,
      maxOutputTokens: null,
      effort: null,
    });
  });
});
