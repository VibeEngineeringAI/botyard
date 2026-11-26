import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChoiceCard, ChoiceContext, choiceAnswers, choicesIn, matchChoice, SetupLine, type ChoiceState } from "./choices.tsx";
import { Composer } from "./Composer.tsx";
import { classifyTool, toToolView } from "./tools.ts";
import type { ChatMessage, ChatPart } from "./types.ts";

const options = [{ label: "Top stories each morning" }, { label: "Alerts on a topic", detail: "Only when something matches" }, { label: "A weekly summary" }];
const part = (toolCallId = "t1", extra: object = {}) =>
  ({ type: "tool-offer_choices", toolCallId, state: "output-available", input: { question: "What should I send you?", options }, output: { shown: true }, ...extra }) as unknown as ChatPart;
const message = (id: string, role: ChatMessage["role"], parts: ChatPart[]) => ({ id, role, parts }) as ChatMessage;
const text = (value: string) => ({ type: "text", text: value }) as ChatPart;

describe("matching a typed answer to an option", () => {
  it("takes a letter or a number, with the punctuation people add", () => {
    expect(matchChoice("a", options)).toBe(0);
    expect(matchChoice(" B ", options)).toBe(1);
    expect(matchChoice("c)", options)).toBe(2);
    expect(matchChoice("(b)", options)).toBe(1);
    expect(matchChoice("2.", options)).toBe(1);
    // There is no fourth option here.
    expect(matchChoice("d", options)).toBeNull();
    expect(matchChoice("4", options)).toBeNull();
  });

  it("takes the option's text, or the start of exactly one option", () => {
    expect(matchChoice("alerts on a topic", options)).toBe(1);
    expect(matchChoice("top st", options)).toBe(0);
    expect(matchChoice("a w", options)).toBe(2);
    // "A" alone is the letter; "al" starts one option only.
    expect(matchChoice("al", options)).toBe(1);
  });

  it("leaves anything else as the person's own answer", () => {
    expect(matchChoice("", options)).toBeNull();
    expect(matchChoice("Actually, send me nothing on weekends", options)).toBeNull();
    expect(matchChoice("morning", options)).toBeNull();
    expect(matchChoice("t", options)).toBeNull();
    const twins = [{ label: "Daily digest" }, { label: "Daily alerts" }];
    expect(matchChoice("daily", twins)).toBeNull();
    expect(matchChoice("daily a", twins)).toBe(1);
  });
});

describe("reading choices from a thread", () => {
  it("finds what a bot offered and what was answered", () => {
    expect(classifyTool("offer_choices", false)).toBe("choices");
    expect(classifyTool("finish_setup", false)).toBe("setup");
    const offered = message("m1", "assistant", [text("Hi!"), part("t1")]);
    expect(choicesIn(offered)).toEqual({ toolCallId: "t1", question: "What should I send you?", options });
    expect(choicesIn(message("m0", "user", [text("hello")]))).toBeNull();
    // Fewer than two usable options is not a choice; more than five are cut.
    expect(choicesIn(message("m2", "assistant", [part("t2", { input: { question: "?", options: [{ label: "Only one" }, { label: " " }] } })]))).toBeNull();
    const many = part("t3", { input: { question: "?", options: Array.from({ length: 8 }, (_, i) => ({ label: `Option ${i}` })) } });
    expect(choicesIn(message("m3", "assistant", [many]))!.options).toHaveLength(5);

    const thread = [offered, message("m4", "user", [text("Alerts on a topic")]), message("m5", "assistant", [part("t9")])];
    expect([...choiceAnswers(thread)]).toEqual([["t1", "Alerts on a topic"]]);
  });
});

function renderCard(state: Partial<ChoiceState>, toolCallId = "t1") {
  const choose = vi.fn();
  const value: ChoiceState = { highlighted: null, answers: new Map(), choose, ...state };
  render(
    <ChoiceContext.Provider value={value}>
      <ChoiceCard view={toToolView(part(toolCallId))!} />
    </ChoiceContext.Provider>,
  );
  return choose;
}

describe("ChoiceCard", () => {
  it("offers lettered answers to click while the question is open", async () => {
    const choose = renderCard({ activeToolCallId: "t1", highlighted: 2 });
    const group = screen.getByRole("group", { name: "What should I send you?" });
    expect(group.textContent).toContain("Only when something matches");
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent!.slice(0, 1))).toEqual(["A", "B", "C"]);
    expect(buttons.every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
    // The option the composer's text would pick is lit.
    expect(buttons[2]!.className).toContain("outline-accent");
    expect(buttons[0]!.className).not.toContain("outline-accent");
    await userEvent.click(buttons[1]!);
    expect(choose).toHaveBeenCalledWith("Alerts on a topic");
    expect(screen.getByText(/type its letter, or write your own answer/)).toBeTruthy();
  });

  it("is a record once answered: nothing to click, the pick marked", () => {
    const choose = renderCard({ answers: new Map([["t1", "alerts on a topic"]]) });
    const buttons = screen.getAllByRole("button") as HTMLButtonElement[];
    expect(buttons.every((b) => b.disabled)).toBe(true);
    expect(buttons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(buttons[0]!.getAttribute("aria-pressed")).toBeNull();
    expect(screen.queryByText(/write your own answer/)).toBeNull();
    expect(choose).not.toHaveBeenCalled();
  });

  it("shows nothing for a call whose options have not arrived yet", () => {
    const { container } = render(<ChoiceCard view={toToolView({ type: "tool-offer_choices", toolCallId: "t1", state: "input-streaming", input: {} } as unknown as ChatPart)!} />);
    expect(container.textContent).toBe("");
  });
});

describe("the composer while choices are offered", () => {
  const setup = () => {
    const onSend = vi.fn();
    const onChoiceMatch = vi.fn();
    render(<Composer targetName="Hacker News Bot" mentionable={[]} busy={false} onSend={onSend} onStop={() => {}} choices={options} onChoiceMatch={onChoiceMatch} />);
    return { onSend, onChoiceMatch, box: screen.getByRole("textbox", { name: "Message Hacker News Bot" }) };
  };

  it("sends the whole option when its letter is typed", async () => {
    const { onSend, onChoiceMatch, box } = setup();
    expect(screen.getByText("Type A to C to pick an answer, or write your own.")).toBeTruthy();
    await userEvent.type(box, "b");
    expect(screen.getByText("Alerts on a topic")).toBeTruthy();
    expect(onChoiceMatch).toHaveBeenLastCalledWith(1);
    await userEvent.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: "Alerts on a topic" }));
  });

  it("sends what was typed when it is the person's own answer", async () => {
    const { onSend, onChoiceMatch, box } = setup();
    await userEvent.type(box, "Both, but only on weekdays");
    expect(onChoiceMatch).toHaveBeenLastCalledWith(null);
    await userEvent.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: "Both, but only on weekdays" }));
  });
});

describe("SetupLine", () => {
  it("says what the bot is now set up to do", () => {
    const view = toToolView({ type: "tool-finish_setup", toolCallId: "s1", state: "output-available", input: { purpose: "x", brief: "y" }, output: { saved: true, purpose: "Sends a morning digest of Hacker News." } } as unknown as ChatPart)!;
    render(<SetupLine view={view} />);
    expect(screen.getByRole("note").textContent).toBe("Set up. Sends a morning digest of Hacker News.");
  });
});
