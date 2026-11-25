import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fixtureBots } from "../../dev/fixtures.ts";
import { Composer, findMentions } from "./Composer.tsx";

const [atlas, juno, , wren] = fixtureBots as [(typeof fixtureBots)[0], (typeof fixtureBots)[0], (typeof fixtureBots)[0], (typeof fixtureBots)[0]];

describe("Composer", () => {
  it("sends on Enter, keeps Shift+Enter as a newline, and clears", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} computerName="atlas-01" busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "line one{Shift>}{Enter}{/Shift}line two");
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "line one\nline two", mentions: [], useComputer: true });
    expect((box as HTMLTextAreaElement).value).toBe("");
  });

  it("does not send empty text", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Message Atlas"), "   {Enter}");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("shows the model and lets the user turn the computer off for a turn", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} computerName="atlas-01" busy={false} onSend={onSend} onStop={vi.fn()} />);
    expect(screen.getByText("anthropic/claude-sonnet-5.5")).toBeTruthy();
    await userEvent.click(screen.getByRole("switch"));
    await userEvent.type(screen.getByLabelText("Message Atlas"), "hi{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "hi", mentions: [], useComputer: false });
  });

  it("picks a bot from the @mention list with the keyboard and sends mentions in order", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Launch room" mentionable={[atlas, juno, wren]} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Launch room");
    await userEvent.type(box, "@");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["AtlasResearch", "JunoOps", "WrenRelease notes"]);
    await userEvent.type(box, "w");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await userEvent.keyboard("{Enter}");
    expect((box as HTMLTextAreaElement).value).toBe("@Wren ");
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.type(box, "ask @Atl");
    await userEvent.keyboard("{Tab}");
    await userEvent.type(box, "{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "@Wren ask @Atlas", mentions: [wren.id, atlas.id], useComputer: undefined });
  });

  it("shows Stop while a reply is streaming", async () => {
    const onStop = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy onSend={vi.fn()} onStop={onStop} />);
    await userEvent.click(screen.getAllByRole("button", { name: "Stop" })[0]!);
    expect(onStop).toHaveBeenCalled();
  });
});

describe("findMentions", () => {
  it("matches whole names case-insensitively, in text order", () => {
    expect(findMentions("@juno then @Atlas, not @Wrenly or email@wren", [atlas, juno, wren])).toEqual([juno.id, atlas.id]);
  });
});
