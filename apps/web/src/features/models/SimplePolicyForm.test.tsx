import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelPolicy } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { mockApi, resetFetch } from "../bots/testApi.ts";
import { PolicyEditor } from "./PolicyPage.tsx";
import { hasPerTaskChoices, SimplePolicyForm, tasksFromSlots } from "./SimplePolicyForm.tsx";
import { atlas, balanced, haiku, policy, profile, sonnet, tiny } from "./testkit.ts";

afterEach(resetFetch);

const opus = profile("pf_opus", "Opus", { tier: "large" });
const profiles = [haiku, sonnet, opus, tiny];
const tiered = policy("pol_tiers", "Tiers", { tasks: tasksFromSlots({ fast: ["pf_haiku"], standard: ["pf_sonnet"], complex: ["pf_opus"] }) });

function Harness({ initial }: { initial: ModelPolicy["tasks"] }) {
  const [tasks, setTasks] = useState(initial);
  return (
    <>
      <SimplePolicyForm tasks={tasks} onChange={setTasks} profiles={profiles} />
      <output data-testid="tasks">{JSON.stringify(tasks)}</output>
    </>
  );
}
const shown = () => JSON.parse(screen.getByTestId("tasks").textContent!) as ModelPolicy["tasks"];
const models = (slot: string) => within(screen.getByRole("list", { name: `${slot} models` })).getAllByRole("listitem").map((li) => li.querySelector(".font-medium")!.textContent);
const note = (slot: string) => screen.getByTestId(`slot-note-${slot}`).textContent;

describe("SimplePolicyForm", () => {
  it("edits Fast, Everyday and Heavy as ordered lists and rebuilds every task from them", async () => {
    renderWithProviders(<Harness initial={tiered.tasks} />);
    await screen.findByRole("list", { name: "Fast models" });
    expect(models("Fast")).toEqual(["Haiku"]);
    expect(models("Everyday")).toEqual(["Sonnet"]);
    expect(models("Heavy")).toEqual(["Opus"]);
    expect(note("fast")).toBe("Tries Haiku. If they all fail, Everyday's models are tried next.");

    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Add a model to Everyday" }), "pf_haiku");
    await userEvent.click(screen.getByRole("button", { name: "Move Haiku up in Everyday" }));
    expect(models("Everyday")).toEqual(["Haiku", "Sonnet"]);
    expect(note("standard")).toBe("Tries Haiku → Sonnet. If they all fail, Heavy's models are tried next.");
    const tasks = shown();
    expect(tasks.chat).toEqual({ simple: ["pf_haiku"], standard: ["pf_haiku", "pf_sonnet"], complex: ["pf_opus"] });
    expect(tasks["tool-use"]).toEqual(tasks.chat);
    expect(tasks.unattended).toEqual(tasks.chat);
    for (const light of ["summarize", "title", "classify", "route", "review"] as const) expect(tasks[light]?.standard).toEqual(["pf_haiku"]);
    expect(tasks.instruct?.standard).toEqual(["pf_opus"]);
    expect(hasPerTaskChoices(tasks)).toBe(false);
  });

  it("shows which tier stands in for an emptied one, and keeps it empty", async () => {
    renderWithProviders(<Harness initial={tiered.tasks} />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove Haiku from Fast" }));
    expect(screen.queryByRole("list", { name: "Fast models" })).toBeNull();
    expect(note("fast")).toBe("Empty. Uses Everyday's models.");
    // Simple turns and light work fall back to Everyday's models.
    expect(shown().chat?.simple).toEqual(["pf_sonnet"]);
    expect(shown().title?.standard).toEqual(["pf_sonnet"]);
    await userEvent.click(screen.getByRole("button", { name: "Remove Opus from Heavy" }));
    expect(note("complex")).toBe("Empty. Uses Everyday's models.");
    await userEvent.click(screen.getByRole("button", { name: "Remove Sonnet from Everyday" }));
    expect(note("standard")).toMatch(/^Empty\. Nothing in this policy covers it/);
    expect(shown()).toEqual({});
  });

  it("sets an optional voice model without touching the tiers, and flags models that are off", async () => {
    const off = profile("pf_off", "Old", { enabled: false });
    function OffHarness() {
      const [tasks, setTasks] = useState(tasksFromSlots({ fast: ["pf_off"], standard: ["pf_sonnet"], complex: [] }));
      return <SimplePolicyForm tasks={tasks} onChange={setTasks} profiles={[...profiles, off]} />;
    }
    renderWithProviders(<OffHarness />);
    await screen.findByTestId("slot-note-fast");
    expect(note("fast")).toBe("Every model here is off, so this tier is skipped.");
    expect(within(screen.getByRole("list", { name: "Fast models" })).getByText("Off: skipped")).toBeTruthy();
    expect(screen.queryByTestId("slot-note-voice")).toBeNull();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Add a model to Voice" }), "pf_tiny");
    expect(models("Voice")).toEqual(["Tiny"]);
    expect(models("Fast")).toEqual(["Old"]);
  });

  it("shows tiers read only when disabled", async () => {
    renderWithProviders(<SimplePolicyForm tasks={tiered.tasks} onChange={() => {}} profiles={profiles} disabled />);
    await screen.findByRole("list", { name: "Fast models" });
    expect(models("Fast")).toEqual(["Haiku"]);
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});

describe("PolicyEditor models tab", () => {
  function server() {
    return mockApi({
      "GET /api/models/profiles": () => ({ items: profiles }),
      "GET /api/models/policies": () => ({ items: [balanced, tiered] }),
      "GET /api/bots": () => ({ items: [atlas] }),
      "PATCH /api/models/policies/pol_tiers": (body) => ({ ...tiered, ...(body as object), updatedAt: 2 }),
      "PATCH /api/models/policies/pol_balanced": (body) => ({ ...balanced, ...(body as object), updatedAt: 2 }),
    });
  }
  const mode = (name: RegExp) => screen.getByRole("radio", { name }) as HTMLElement;

  it("opens a policy without per-task choices in Simple, and saves tier edits as the whole task matrix", async () => {
    const api = server();
    renderWithProviders(<PolicyEditor policy={tiered} />);
    expect((await screen.findByRole("radio", { name: /Simple \(3 tiers\)/ })).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("note")).toBeNull();
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Add a model to Heavy" }), "pf_sonnet");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const body = api.writes()[0]!.body as { tasks: ModelPolicy["tasks"] };
    expect(body.tasks.chat).toEqual({ simple: ["pf_haiku"], standard: ["pf_sonnet"], complex: ["pf_opus", "pf_sonnet"] });
    expect(body.tasks.instruct?.standard).toEqual(["pf_opus", "pf_sonnet"]);
    // The same draft shows in the full matrix.
    await userEvent.click(mode(/Advanced/));
    expect(within(screen.getByRole("list", { name: "Write instructions models" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("opens a policy with per-task choices in Advanced, and asks before Simple replaces them", async () => {
    const api = server();
    renderWithProviders(<PolicyEditor policy={balanced} />);
    expect((await screen.findByRole("radio", { name: /Advanced/ })).getAttribute("aria-checked")).toBe("true");
    expect(await screen.findByRole("combobox", { name: "Add a model to Chat · Simple" })).toBeTruthy();
    await userEvent.click(mode(/Simple/));
    const warning = screen.getByRole("note");
    expect(warning.textContent).toContain("per-task choices the three tiers can't show");
    expect(screen.queryByRole("combobox", { name: "Add a model to Heavy" })).toBeNull();
    await userEvent.click(within(warning).getByRole("button", { name: "Keep per-task choices" }));
    expect(mode(/Advanced/).getAttribute("aria-checked")).toBe("true");

    await userEvent.click(mode(/Simple/));
    await userEvent.click(within(screen.getByRole("note")).getByRole("button", { name: "Edit tiers anyway" }));
    expect(api.writes()).toEqual([]);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Add a model to Heavy" }), "pf_opus");
    expect(screen.queryByRole("note")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const { tasks } = api.writes()[0]!.body as { tasks: ModelPolicy["tasks"] };
    expect(tasks.chat).toEqual({ simple: ["pf_haiku"], standard: ["pf_sonnet", "pf_haiku"], complex: ["pf_sonnet", "pf_opus"] });
    expect(hasPerTaskChoices(tasks)).toBe(false);
  });

  it("keeps the other policy tabs", async () => {
    server();
    renderWithProviders(<PolicyEditor policy={tiered} />);
    for (const name of ["Models per task", "Complexity", "Compaction", "Reviews", "Try it"]) expect(await screen.findByRole("tab", { name })).toBeTruthy();
  });
});
