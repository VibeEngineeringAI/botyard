import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { CompactionSettings, ComplexitySettings } from "@botyard/core";
import { setThreshold, ThresholdSlider, type Thresholds } from "./ScoreTrack.tsx";
import { CompactionForm, ComplexityForm } from "./SettingsForms.tsx";
import { balanced, compaction, complexity, haiku, sonnet, tiny } from "./testkit.ts";

function SliderHarness({ onValue }: { onValue: (t: Thresholds) => void }) {
  const [t, setT] = useState<Thresholds>({ standard: 0.35, complex: 0.7 });
  return (
    <ThresholdSlider
      value={t}
      onChange={(v) => {
        onValue(v);
        setT(v);
      }}
    />
  );
}

describe("ThresholdSlider", () => {
  it("is two sliders on one track, moved with the keyboard, that never cross", () => {
    const seen = vi.fn();
    render(<SliderHarness onValue={seen} />);
    const standard = screen.getByRole("slider", { name: "Standard starts at" });
    const complex = screen.getByRole("slider", { name: "Complex starts at" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.35");
    expect(complex.getAttribute("aria-valuemin")).toBe("0.36");

    fireEvent.keyDown(standard, { key: "ArrowRight" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.36");
    fireEvent.keyDown(standard, { key: "PageUp" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.46");
    fireEvent.keyDown(standard, { key: "End" });
    // Stops just below the complex threshold.
    expect(standard.getAttribute("aria-valuenow")).toBe("0.69");
    fireEvent.keyDown(complex, { key: "Home" });
    expect(complex.getAttribute("aria-valuenow")).toBe("0.7");
    fireEvent.keyDown(complex, { key: "End" });
    fireEvent.keyDown(complex, { key: "ArrowLeft" });
    expect(complex.getAttribute("aria-valuenow")).toBe("0.99");
    fireEvent.keyDown(standard, { key: "Home" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.01");
    expect(seen).toHaveBeenLastCalledWith({ standard: 0.01, complex: 0.99 });
    expect(screen.getByText(/Standard from/).textContent).toBe("Standard from 0.01 · Complex from 0.99");
  });

  it("keeps the order whatever value it is given", () => {
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "complex", 0.1)).toEqual({ standard: 0.3, complex: 0.31 });
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "standard", 2)).toEqual({ standard: 0.59, complex: 0.6 });
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "complex", 1.4)).toEqual({ standard: 0.3, complex: 1 });
  });
});

describe("ComplexityForm", () => {
  function Harness({ onValue, onInvalid }: { onValue: (v: ComplexitySettings) => void; onInvalid: (k: string, bad: boolean) => void }) {
    const [v, setV] = useState(complexity);
    return (
      <ComplexityForm
        value={v}
        onInvalid={onInvalid}
        onChange={(x) => {
          onValue(x);
          setV(x);
        }}
      />
    );
  }

  it("edits each setting with a plain explanation, and flags values out of range", async () => {
    const onValue = vi.fn();
    const onInvalid = vi.fn();
    render(<Harness onValue={onValue} onInvalid={onInvalid} />);
    expect(screen.getByText("Off: every turn is treated as standard.")).toBeTruthy();
    expect(screen.getByText(/Stepping up is immediate/)).toBeTruthy();

    await userEvent.click(screen.getByRole("switch", { name: "Pick models by complexity" }));
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));

    const steps = screen.getByRole("textbox", { name: "Step down after" });
    await userEvent.clear(steps);
    await userEvent.type(steps, "5");
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ stepDownAfter: 5 }));
    await userEvent.clear(steps);
    await userEvent.type(steps, "50");
    expect(screen.getByText("Use a whole number from 1 to 10.")).toBeTruthy();
    expect(onInvalid).toHaveBeenLastCalledWith("stepDownAfter", true);
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ stepDownAfter: 5 }));

    // The band only applies to "only when unsure".
    expect(screen.getByRole("textbox", { name: "Uncertainty band" })).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: /Every turn/ }));
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ judge: "always" }));
    expect(screen.queryByRole("textbox", { name: "Uncertainty band" })).toBeNull();
  });
});

describe("CompactionForm", () => {
  it("shows the trigger as a percentage of the smallest window and says messages are never deleted", async () => {
    const onChange = vi.fn<(v: CompactionSettings) => void>();
    const profiles = new Map([haiku, sonnet, tiny].map((p) => [p.id, p]));
    render(<CompactionForm value={compaction} onChange={onChange} onInvalid={() => {}} tasks={balanced.tasks} profiles={profiles} />);
    expect(screen.getByText(/Compaction never changes or deletes a message/)).toBeTruthy();
    const at = screen.getByRole("textbox", { name: "Compact at" }) as HTMLInputElement;
    expect(at.value).toBe("70");
    // Balanced's chat models: Haiku 128k and Sonnet 200k; 70% of the smallest.
    expect(screen.getByText(/For Chat here that is about 89\.6k of 128k tokens\./)).toBeTruthy();
    await userEvent.clear(at);
    await userEvent.type(at, "85");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ triggerRatio: 0.85 }));
    await userEvent.clear(at);
    await userEvent.type(at, "99");
    expect(screen.getByText("Use a whole number from 20 to 95.")).toBeTruthy();
  });
});
