import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProfile } from "@botyard/core";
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
      "Leave these empty to use OpenAI's published price: $0.75 in, $0.075 cached, $4.5 out, as checked on 26 Nov 2026. Enter your own if you pay something else.",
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
});
