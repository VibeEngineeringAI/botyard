import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it } from "vitest";
import { Tabs } from "./feedback.tsx";

type Key = "models" | "complexity" | "compaction";

function Harness() {
  const [tab, setTab] = useState<Key>("models");
  return (
    <Tabs<Key>
      label="Policy"
      value={tab}
      onChange={setTab}
      items={[
        { key: "models", label: "Models per task", panel: <p>Models panel</p> },
        { key: "complexity", label: "Complexity", panel: <p>Complexity panel</p> },
        { key: "compaction", label: "Compaction", panel: <p>Compaction panel</p> },
      ]}
    />
  );
}

it("keeps tabs at their label width so a narrow strip scrolls instead of overlapping labels", () => {
  // `touch-target` sets min-width: 44px on coarse pointers, which replaces flex's min-width: auto;
  // without shrink-0 the nowrap labels spill over their neighbours and taps land on the wrong tab.
  render(<Harness />);
  expect(screen.getByRole("tablist", { name: "Policy" }).className).toContain("overflow-x-auto");
  for (const tab of screen.getAllByRole("tab")) {
    expect(tab.className).toContain("shrink-0");
    expect(tab.className).toContain("whitespace-nowrap");
  }
});

it("selects the tab that is clicked and shows its panel", async () => {
  render(<Harness />);
  await userEvent.click(screen.getByRole("tab", { name: "Complexity" }));
  expect(screen.getByRole("tab", { name: "Complexity" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("tab", { name: "Models per task" }).getAttribute("aria-selected")).toBe("false");
  expect(screen.getByRole("tabpanel").textContent).toBe("Complexity panel");
});

it("moves selection and focus with arrow keys, Home and End", async () => {
  render(<Harness />);
  screen.getByRole("tab", { name: "Models per task" }).focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Complexity" }));
  expect(screen.getByRole("tabpanel").textContent).toBe("Complexity panel");
  await userEvent.keyboard("{End}");
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Compaction" }));
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Models per task" }));
  await userEvent.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Compaction" }));
  await userEvent.keyboard("{Home}");
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Models per task" }));
  expect(screen.getAllByRole("tab").map((t) => t.tabIndex)).toEqual([0, -1, -1]);
});

function Guarded({ moveFocusToField }: { moveFocusToField: boolean }) {
  const [tab, setTab] = useState<Key>("complexity");
  const [text, setText] = useState("40");
  const invalid = Number(text) > 20;
  return (
    <Tabs<Key>
      label="Policy"
      value={tab}
      onChange={(next) => {
        if (invalid) {
          if (moveFocusToField) document.querySelector<HTMLElement>('[role="tabpanel"] [aria-invalid="true"]')?.focus();
          return;
        }
        setTab(next);
      }}
      items={[
        { key: "models", label: "Models per task", panel: <p>Models panel</p> },
        {
          key: "complexity",
          label: "Complexity",
          panel: <input aria-label="Recent messages looked at" aria-invalid={invalid || undefined} value={text} onChange={(e) => setText(e.target.value)} />,
        },
        { key: "compaction", label: "Compaction", panel: <p>Compaction panel</p> },
      ]}
    />
  );
}

it("leaves focus on the selected tab when the parent refuses an arrow-key change", async () => {
  render(<Guarded moveFocusToField={false} />);
  const complexity = screen.getByRole("tab", { name: "Complexity" });
  complexity.focus();
  for (const key of ["{ArrowRight}", "{ArrowLeft}", "{Home}", "{End}"]) {
    await userEvent.keyboard(key);
    expect(document.activeElement).toBe(complexity);
    expect(complexity.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Compaction" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(complexity.id);
  }
});

it("keeps focus where a refusing parent put it, then follows the selection once the field is fixed", async () => {
  render(<Guarded moveFocusToField />);
  screen.getByRole("tab", { name: "Complexity" }).focus();
  await userEvent.keyboard("{ArrowRight}");
  const field = screen.getByRole("textbox", { name: "Recent messages looked at" });
  expect(document.activeElement).toBe(field);
  expect(screen.getByRole("tab", { name: "Complexity" }).getAttribute("aria-selected")).toBe("true");

  await userEvent.clear(field);
  await userEvent.type(field, "10");
  screen.getByRole("tab", { name: "Complexity" }).focus();
  await userEvent.keyboard("{ArrowRight}");
  const compaction = screen.getByRole("tab", { name: "Compaction" });
  expect(compaction.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(compaction);
  expect(screen.getByRole("tabpanel").textContent).toBe("Compaction panel");
});

it("does not pull focus into the strip when the selection changes from outside", () => {
  const { rerender } = render(<Tabs<Key> label="Policy" value="models" onChange={() => {}} items={[{ key: "models", label: "A", panel: <button>Outside</button> }, { key: "complexity", label: "B", panel: <p>B</p> }]} />);
  screen.getByRole("button", { name: "Outside" }).focus();
  rerender(<Tabs<Key> label="Policy" value="complexity" onChange={() => {}} items={[{ key: "models", label: "A", panel: <button>Outside</button> }, { key: "complexity", label: "B", panel: <p>B</p> }]} />);
  expect(document.activeElement).toBe(document.body);
});

it("keeps focus off an unselected tab when the parent refuses a click", async () => {
  render(<Guarded moveFocusToField={false} />);
  await userEvent.click(screen.getByRole("tab", { name: "Compaction" }));
  const complexity = screen.getByRole("tab", { name: "Complexity" });
  expect(complexity.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(complexity);
});

it("focuses the clicked tab when the parent accepts", async () => {
  render(<Harness />);
  await userEvent.click(screen.getByRole("tab", { name: "Compaction" }));
  expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Compaction" }));
});
