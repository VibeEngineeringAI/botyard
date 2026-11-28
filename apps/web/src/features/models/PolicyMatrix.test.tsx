import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import type { ModelPolicy } from "@botyard/core";
import { renderWithProviders } from "../../test/render.tsx";
import { PolicyMatrix } from "./PolicyMatrix.tsx";
import { haiku, profile, sonnet, tiny } from "./testkit.ts";

const profiles = [haiku, sonnet, tiny];
let latest: ModelPolicy["tasks"] = {};

function Harness({ initial }: { initial: ModelPolicy["tasks"] }) {
  const [tasks, setTasks] = useState(initial);
  latest = tasks;
  return (
    <PolicyMatrix
      tasks={tasks}
      onChange={(t) => {
        latest = t;
        setTasks(t);
      }}
      profiles={profiles}
    />
  );
}

const cell = (name: string) => within(screen.getByRole("region", { name }));
const order = (name: string) =>
  within(screen.getByRole("list", { name: `${name} models` }))
    .getAllByRole("listitem")
    .map((li) => li.querySelector(".font-medium")!.textContent);

describe("PolicyMatrix", () => {
  it("shows one row per task, three cells for tiered tasks and one for the rest, with plain explanations", async () => {
    renderWithProviders(<Harness initial={{}} />);
    expect(await screen.findByText("Answering a person in a direct or group chat.")).toBeTruthy();
    for (const name of ["Chat · Simple", "Chat · Standard", "Chat · Complex", "Tool use · Simple", "Unattended · Complex", "Summarize", "Title", "Classify", "Route"]) {
      expect(screen.getByRole("region", { name })).toBeTruthy();
    }
    expect(screen.queryByRole("region", { name: "Title · Simple" })).toBeNull();
    expect(screen.getByText(/the first model answers and the rest are the fallback chain/)).toBeTruthy();
  });

  it("adds from the picker, reorders with buttons and the keyboard, and removes", async () => {
    renderWithProviders(<Harness initial={{}} />);
    const picker = await screen.findByRole("combobox", { name: "Add a model to Chat · Standard" });
    await userEvent.selectOptions(picker, "pf_haiku");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Add a model to Chat · Standard" }), "pf_sonnet");
    expect(order("Chat · Standard")).toEqual(["Haiku", "Sonnet"]);
    expect(latest.chat).toEqual({ simple: [], standard: ["pf_haiku", "pf_sonnet"], complex: [] });
    // Already-listed profiles are not offered again.
    expect(within(screen.getByRole("combobox", { name: "Add a model to Chat · Standard" })).queryByRole("option", { name: "Haiku" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Move Sonnet up in Chat · Standard" }));
    expect(order("Chat · Standard")).toEqual(["Sonnet", "Haiku"]);
    // Focus follows the moved row (its up arrow is now disabled, so the down arrow).
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Sonnet down in Chat · Standard");
    expect(screen.getByText("Sonnet moved to position 1 of 2 in Chat · Standard.")).toBeTruthy();

    fireEvent.keyDown(screen.getByRole("button", { name: "Move Sonnet down in Chat · Standard" }), { key: "ArrowDown", altKey: true });
    expect(order("Chat · Standard")).toEqual(["Haiku", "Sonnet"]);

    await userEvent.click(screen.getByRole("button", { name: "Remove Haiku from Chat · Standard" }));
    expect(order("Chat · Standard")).toEqual(["Sonnet"]);
    await userEvent.click(screen.getByRole("button", { name: "Remove Sonnet from Chat · Standard" }));
    // An entry with nothing in it is dropped, so the task falls back as the server would.
    expect(latest).toEqual({});
  });

  it("keeps keyboard focus when the last model is removed and when the last available one is added", async () => {
    renderWithProviders(<Harness initial={{ title: { simple: [], standard: ["pf_haiku"], complex: [] } }} />);
    // Removing the only model: the list goes away, focus lands on the picker.
    await userEvent.click(await screen.findByRole("button", { name: "Remove Haiku from Title" }));
    expect(screen.queryByRole("list", { name: "Title models" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add a model to Title" }));

    const picker = () => screen.getByRole("combobox", { name: "Add a model to Title" });
    await userEvent.selectOptions(picker(), "pf_haiku");
    expect(document.activeElement).toBe(picker());
    await userEvent.selectOptions(picker(), "pf_sonnet");
    // Adding the last profile not listed removes the picker: focus goes to the row just added.
    await userEvent.selectOptions(picker(), "pf_tiny");
    expect(screen.queryByRole("combobox", { name: "Add a model to Title" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove Tiny from Title" }));
    expect(latest.title?.standard).toEqual(["pf_haiku", "pf_sonnet", "pf_tiny"]);

    // Removing one brings the picker back; focus stays on a row's remove button.
    await userEvent.click(screen.getByRole("button", { name: "Remove Tiny from Title" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove Sonnet from Title" }));
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove Haiku from Title" }));
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(picker());
    expect(latest).toEqual({});
  });

  it("keeps focus in the cell when its last entry is a deleted profile and there is nothing to add", async () => {
    let tasks: ModelPolicy["tasks"] = { title: { simple: [], standard: ["pf_gone"], complex: [] } };
    function Empty() {
      const [t, setT] = useState(tasks);
      return <PolicyMatrix tasks={t} onChange={(next) => { tasks = next; setT(next); }} profiles={[]} />;
    }
    renderWithProviders(<Empty />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove pf_gone from Title" }));
    expect(tasks).toEqual({});
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Title" }));
  });

  it("says what an empty cell actually uses", async () => {
    renderWithProviders(<Harness initial={{ chat: { simple: [], standard: ["pf_haiku"], complex: ["pf_sonnet"] }, title: { simple: [], standard: ["pf_tiny"], complex: [] } }} />);
    // Nearest tier with profiles, higher first.
    expect((await screen.findByTestId("effective-chat-simple")).textContent).toBe("Empty. Uses Standard: Haiku.");
    expect(screen.queryByTestId("effective-chat-standard")).toBeNull();
    // A task with no entry uses Chat's.
    expect(screen.getByTestId("effective-tool-use-standard").textContent).toBe("Empty. Uses Chat · Standard: Haiku.");
    expect(screen.getByTestId("effective-tool-use-complex").textContent).toBe("Empty. Uses Chat · Complex: Sonnet.");
    expect(screen.getByTestId("effective-summarize-standard").textContent).toBe("Empty. Uses Chat · Standard: Haiku.");
    expect(screen.queryByTestId("effective-title-standard")).toBeNull();
  });

  it("says when nothing covers a cell and when a cell's models are all off", async () => {
    const off = profile("pf_off", "Old", { enabled: false });
    renderWithProviders(<PolicyMatrix tasks={{ chat: { simple: ["pf_off"], standard: [], complex: [] } }} onChange={() => {}} profiles={[off]} />);
    expect((await screen.findByTestId("effective-chat-simple")).textContent).toBe("Every model here is off. Nothing in this policy covers it: the bot's pinned model is used. Without one it fails, unless the workspace has no provider of its own yet (then the built-in demo model answers).");
    expect(cell("Chat · Simple").getByText("Off: skipped")).toBeTruthy();
  });

  it("warns about tasks with no model, tool use without tools and context windows far apart", async () => {
    renderWithProviders(
      <PolicyMatrix
        tasks={{ chat: { simple: [], standard: ["pf_sonnet", "pf_tiny"], complex: [] }, unattended: { simple: [], standard: [], complex: ["pf_off"] }, "tool-use": { simple: ["pf_tiny"], standard: [], complex: [] } }}
        onChange={() => {}}
        profiles={[...profiles, profile("pf_off", "Old", { enabled: false })]}
      />,
    );
    const warnings = within(await screen.findByRole("list", { name: "Warnings" }))
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(warnings).toEqual(["Unattended has no enabled model at any tier. Bots fall back to their pinned model; without one they fail, unless the workspace has no provider of its own yet (then the built-in demo model answers).", "Tiny is listed for tool use but does not support tools."]);
    expect(cell("Tool use · Simple").getByText("No tools")).toBeTruthy();
    expect(cell("Chat · Standard").getByText(/Context windows differ a lot \(32k to 200k\)\. Compaction is planned against the smallest\./)).toBeTruthy();
  });
});
