import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { ReviewSettings } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch } from "../bots/testApi.ts";
import { NewPolicyDialog } from "./NewPolicyDialog.tsx";
import { balanced, policy } from "./testkit.ts";

afterEach(resetFetch);

describe("NewPolicyDialog", () => {
  it("copies the source policy's review settings along with its models and other settings", async () => {
    const review = { ...ReviewSettings.parse({}), everyMessages: 20, instructionsThreshold: 0.9 };
    const source = { ...balanced, review };
    const api = mockApi({
      "GET /api/models/policies": () => ({ items: [source] }),
      "POST /api/models/policies": (body) => policy("pol_new", "Copy", body as object),
    });
    renderWithProviders(<NewPolicyDialog open onClose={() => {}} onCreated={() => {}} />);
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Copy");
    const from = screen.getByRole("combobox", { name: "Start from" });
    await waitFor(() => expect(from.querySelector(`option[value="${source.id}"]`)).toBeTruthy());
    await userEvent.selectOptions(from, source.id);
    await userEvent.click(screen.getByRole("button", { name: /Create/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toEqual({ name: "Copy", description: "", tasks: source.tasks, complexity: source.complexity, compaction: source.compaction, review });
  });
});
