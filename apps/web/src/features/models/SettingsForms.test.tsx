import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ReviewSettings, type CompactionSettings, type ComplexitySettings } from "@botyard/core";
import { setThreshold, ThresholdSlider, type Thresholds } from "./ScoreTrack.tsx";
import { CompactionForm, ComplexityForm, ReviewForm } from "./SettingsForms.tsx";

const review = ReviewSettings.parse({});
import { balanced, compaction, complexity, haiku, sonnet, tiny } from "./testkit.ts";

function SliderHarness({ onValue, initial = { standard: 0.35, complex: 0.7 } }: { onValue: (t: Thresholds) => void; initial?: Thresholds }) {
  const [t, setT] = useState<Thresholds>(initial);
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
  it("is two sliders on one track, moved with the keyboard, that may meet but never cross", () => {
    const seen = vi.fn();
    render(<SliderHarness onValue={seen} />);
    const standard = screen.getByRole("slider", { name: "Standard starts at" });
    const complex = screen.getByRole("slider", { name: "Complex starts at" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.35");
    expect(complex.getAttribute("aria-valuemin")).toBe("0.35");

    fireEvent.keyDown(standard, { key: "ArrowRight" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.36");
    fireEvent.keyDown(standard, { key: "PageUp" });
    expect(standard.getAttribute("aria-valuenow")).toBe("0.46");
    fireEvent.keyDown(standard, { key: "End" });
    // Stops at the complex threshold.
    expect(standard.getAttribute("aria-valuenow")).toBe("0.7");
    fireEvent.keyDown(complex, { key: "Home" });
    expect(complex.getAttribute("aria-valuenow")).toBe("0.7");
    fireEvent.keyDown(complex, { key: "End" });
    fireEvent.keyDown(complex, { key: "ArrowLeft" });
    expect(complex.getAttribute("aria-valuenow")).toBe("0.99");
    fireEvent.keyDown(standard, { key: "Home" });
    // The whole 0 to 1 range the API allows.
    expect(standard.getAttribute("aria-valuenow")).toBe("0");
    expect(seen).toHaveBeenLastCalledWith({ standard: 0, complex: 0.99 });
    expect(screen.getByText(/Standard from/).textContent).toBe("Standard from 0.00 · Complex from 0.99");
  });

  it("keeps the order whatever value it is given", () => {
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "complex", 0.1)).toEqual({ standard: 0.3, complex: 0.3 });
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "standard", 2)).toEqual({ standard: 0.6, complex: 0.6 });
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "complex", 1.4)).toEqual({ standard: 0.3, complex: 1 });
    expect(setThreshold({ standard: 0.3, complex: 0.6 }, "standard", -0.4)).toEqual({ standard: 0, complex: 0.6 });
  });

  it("never leaves 0 to 1 at the edges the API accepts, and a key that cannot move changes nothing", () => {
    const seen = vi.fn();
    render(<SliderHarness onValue={seen} initial={{ standard: 0, complex: 0 }} />);
    const standard = screen.getByRole("slider", { name: "Standard starts at" });
    const complex = screen.getByRole("slider", { name: "Complex starts at" });
    for (const key of ["ArrowRight", "ArrowUp", "PageUp", "End", "ArrowLeft", "Home"]) fireEvent.keyDown(standard, { key });
    expect(seen).not.toHaveBeenCalled();
    expect(standard.getAttribute("aria-valuenow")).toBe("0");
    fireEvent.keyDown(complex, { key: "ArrowLeft" });
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyDown(complex, { key: "ArrowRight" });
    fireEvent.keyDown(standard, { key: "ArrowRight" });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0.01, complex: 0.01 });
  });

  it("moves down from thresholds that both sit at 1", () => {
    const seen = vi.fn();
    render(<SliderHarness onValue={seen} initial={{ standard: 1, complex: 1 }} />);
    const standard = screen.getByRole("slider", { name: "Standard starts at" });
    const complex = screen.getByRole("slider", { name: "Complex starts at" });
    fireEvent.keyDown(complex, { key: "ArrowRight" });
    fireEvent.keyDown(complex, { key: "ArrowLeft" });
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyDown(standard, { key: "PageDown" });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0.9, complex: 1 });
  });

  it("keeps every result within 0 to 1 and in order, whatever the keys and starting point", () => {
    const starts: Thresholds[] = [
      { standard: 0, complex: 0 },
      { standard: 1, complex: 1 },
      { standard: 0, complex: 1 },
      { standard: 0.5, complex: 0.5 },
      { standard: 0.005, complex: 0.995 },
    ];
    for (const start of starts) {
      for (const which of ["standard", "complex"] as const) {
        for (const v of [-1, -0.01, 0, 0.004, 0.5, 0.996, 1, 1.01, 2]) {
          const t = setThreshold(start, which, v);
          expect(t.standard).toBeGreaterThanOrEqual(0);
          expect(t.complex).toBeLessThanOrEqual(1);
          expect(t.standard).toBeLessThanOrEqual(t.complex);
          // The other threshold is never touched.
          const other = which === "standard" ? "complex" : "standard";
          expect(t[other]).toBe(start[other]);
        }
      }
    }
  });

  it("does not jump a handle when stored thresholds are crossed, and keeps aria ranges ordered", () => {
    const seen = vi.fn();
    render(<SliderHarness onValue={seen} initial={{ standard: 0.8, complex: 0.5 }} />);
    const standard = screen.getByRole("slider", { name: "Standard starts at" });
    const complex = screen.getByRole("slider", { name: "Complex starts at" });
    for (const s of [standard, complex]) expect(Number(s.getAttribute("aria-valuemin"))).toBeLessThanOrEqual(Number(s.getAttribute("aria-valuemax")));
    fireEvent.keyDown(standard, { key: "ArrowRight" });
    expect(seen).not.toHaveBeenCalled();
    fireEvent.keyDown(standard, { key: "ArrowLeft" });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0.79, complex: 0.5 });
  });
});

describe("ThresholdSlider with a pointer", () => {
  /** Gives the track a 100px width at x=0, so clientX is the value in hundredths. */
  function renderWithTrack(initial: Thresholds) {
    const seen = vi.fn();
    render(<SliderHarness onValue={seen} initial={initial} />);
    const track = screen.getByRole("slider", { name: "Standard starts at" }).closest(".touch-none") as HTMLElement;
    track.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 24, right: 100, bottom: 24, x: 0, y: 0, toJSON: () => ({}) });
    return { seen, track };
  }

  it("drags apart handles that sit together at 0, in the direction of the drag", () => {
    const { seen, track } = renderWithTrack({ standard: 0, complex: 0 });
    fireEvent.pointerDown(screen.getByRole("slider", { name: "Standard starts at" }), { clientX: 0, pointerId: 1 });
    expect(seen).not.toHaveBeenCalled();
    fireEvent.pointerMove(track, { clientX: 30, pointerId: 1 });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0, complex: 0.3 });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Complex starts at");
    fireEvent.pointerMove(track, { clientX: 140, pointerId: 1 });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0, complex: 1 });
    fireEvent.pointerUp(track, { pointerId: 1 });
  });

  it("drags apart handles that sit together at 1", () => {
    const { seen, track } = renderWithTrack({ standard: 1, complex: 1 });
    fireEvent.pointerDown(screen.getByRole("slider", { name: "Complex starts at" }), { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(track, { clientX: 60, pointerId: 1 });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0.6, complex: 1 });
    fireEvent.pointerMove(track, { clientX: -20, pointerId: 1 });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0, complex: 1 });
  });

  it("does not change a value when its handle is only pressed, and moves it once dragged", () => {
    const { seen, track } = renderWithTrack({ standard: 0.355, complex: 0.7 });
    const standard = screen.getByRole("slider", { name: "Standard starts at" });
    fireEvent.pointerDown(standard, { clientX: 36, pointerId: 1 });
    fireEvent.pointerUp(track, { pointerId: 1 });
    expect(seen).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(standard);
    fireEvent.pointerDown(standard, { clientX: 36, pointerId: 1 });
    fireEvent.pointerMove(track, { clientX: 50, pointerId: 1 });
    expect(seen).toHaveBeenLastCalledWith({ standard: 0.5, complex: 0.7 });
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

  it("follows every later change of the stored value after passing one up itself", async () => {
    let setStored: (v: ComplexitySettings) => void = () => {};
    function Controlled() {
      const [v, setV] = useState(complexity);
      setStored = (next) => act(() => setV(next));
      return <ComplexityForm value={v} onInvalid={() => {}} onChange={setV} />;
    }
    render(<Controlled />);
    const recent = screen.getByRole("textbox", { name: "Recent messages looked at" }) as HTMLInputElement;
    await userEvent.clear(recent);
    await userEvent.type(recent, "10");
    // Someone else's 15, then their 10 again: the field shows each, though 10 is what it once passed up.
    setStored({ ...complexity, recentTurns: 15 });
    expect(recent.value).toBe("15");
    setStored({ ...complexity, recentTurns: 10 });
    expect(recent.value).toBe("10");
  });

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

    // Typing past the maximum and leaving the field keeps the text and the error;
    // it is never swapped for the last valid value on the way ("4" of "40").
    const recent = screen.getByRole("textbox", { name: "Recent messages looked at" }) as HTMLInputElement;
    await userEvent.clear(recent);
    await userEvent.type(recent, "40");
    await userEvent.tab();
    expect(recent.value).toBe("40");
    expect(recent.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Use a whole number from 1 to 20.")).toBeTruthy();
    expect(onInvalid).toHaveBeenLastCalledWith("recentTurns", true);
    // A valid entry is tidied on blur.
    await userEvent.clear(recent);
    await userEvent.type(recent, "07");
    await userEvent.tab();
    expect(recent.value).toBe("7");
    expect(onInvalid).toHaveBeenLastCalledWith("recentTurns", false);
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ recentTurns: 7 }));
    // The ends of each range are accepted.
    await userEvent.clear(recent);
    await userEvent.type(recent, "20");
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ recentTurns: 20 }));
    const earlier = screen.getByRole("textbox", { name: "Earlier conversations looked at" });
    await userEvent.clear(earlier);
    await userEvent.type(earlier, "0");
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ recentConversations: 0 }));

    // The band cannot be hidden while it holds text that cannot be saved.
    const band = screen.getByRole("textbox", { name: "Uncertainty band" }) as HTMLInputElement;
    await userEvent.clear(band);
    await userEvent.type(band, "0.9");
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ uncertainBand: 0 }));
    await userEvent.click(screen.getByRole("radio", { name: /Every turn/ }));
    expect(document.activeElement).toBe(band);
    expect((screen.getByRole("radio", { name: /Only when unsure/ }) as HTMLInputElement).checked).toBe(true);
    await userEvent.clear(band);
    await userEvent.type(band, "0.15");
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ uncertainBand: 0.15 }));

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
    expect(screen.getByText("Use a number from 20 to 95.")).toBeTruthy();
    // Any fraction the API allows can be typed, without float noise.
    await userEvent.clear(at);
    await userEvent.type(at, "57.5");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ triggerRatio: 0.575 }));
    await userEvent.clear(at);
    await userEvent.type(at, "57");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ triggerRatio: 0.57 }));
  });

  it("shows a stored fraction as it is, as a valid value", () => {
    const onInvalid = vi.fn();
    const profiles = new Map([haiku].map((p) => [p.id, p]));
    render(<CompactionForm value={{ ...compaction, triggerRatio: 0.2 }} onChange={() => {}} onInvalid={onInvalid} tasks={{}} profiles={profiles} />);
    expect((screen.getByRole("textbox", { name: "Compact at" }) as HTMLInputElement).value).toBe("20");
    expect(onInvalid).not.toHaveBeenCalledWith("triggerRatio", true);
  });
});

describe("ReviewForm", () => {
  it("accepts any percentage the API allows, including fractions, and 0 and 100", async () => {
    const onChange = vi.fn<(v: ReviewSettings) => void>();
    const onInvalid = vi.fn();
    render(<ReviewForm value={{ ...review, instructionsThreshold: 0.755 }} onChange={onChange} onInvalid={onInvalid} />);
    const rewrite = screen.getByRole("textbox", { name: "Rewrite instructions when" }) as HTMLInputElement;
    // A stored fraction that is not a whole percentage loads as valid.
    expect(rewrite.value).toBe("75.5");
    expect(onInvalid).not.toHaveBeenCalledWith("instructionsThreshold", true);
    await userEvent.clear(rewrite);
    await userEvent.type(rewrite, "100");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ instructionsThreshold: 1 }));
    const compact = screen.getByRole("textbox", { name: "Compact when" });
    await userEvent.clear(compact);
    await userEvent.type(compact, "0");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ compactionThreshold: 0 }));
  });
});
