import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { setApiBaseUrl } from "../../lib/connection.ts";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { fixtureBots } from "../../dev/fixtures.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { Composer, findMentions } from "./Composer.tsx";
import { ATTACHMENT_ACCEPT } from "./attachments.ts";

const [atlas, juno, , wren] = fixtureBots as [(typeof fixtureBots)[0], (typeof fixtureBots)[0], (typeof fixtureBots)[0], (typeof fixtureBots)[0]];

describe("Prompt starters", () => {
  const props = { targetName: "Atlas", mentionable: [], bot: atlas, busy: false, onStop: vi.fn(), onSend: vi.fn() };
  const starters = () => screen.queryByRole("group", { name: "Prompt starters" });

  it("puts an editable draft under the caret without sending", async () => {
    const onSend = vi.fn();
    render(<Composer {...props} showStarters onSend={onSend} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
    await userEvent.click(screen.getByRole("button", { name: "Make a plan" }));
    expect(document.activeElement).toBe(box);
    expect(box.value).toMatch(/My goal is $/);
    expect(starters()).toBeNull();
    await userEvent.keyboard("a garden");
    expect(box.value).toMatch(/My goal is a garden$/);
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.clear(box);
    expect(starters()).toBeTruthy();
  });

  it("only offers starters to an idle, writable direct chat that opts in", () => {
    const view = render(<Composer {...props} />);
    expect(starters()).toBeNull();
    for (const state of [{ disabled: true }, { busy: true }, { answering: [atlas] }, { group: true }, { choices: [{ label: "Yes" }, { label: "No" }] }]) {
      view.rerender(<Composer {...props} showStarters {...state} />);
      expect(starters()).toBeNull();
    }
  });

  it("hides starters during attachment errors and while a file is attached", async () => {
    render(<Composer {...props} showStarters />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(input, new File(["x"], "song.mp3", { type: "audio/mpeg" }), { applyAccept: false });
    await screen.findByRole("alert");
    expect(starters()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(starters()).toBeTruthy();
    await userEvent.upload(input, new File(["hello"], "notes.txt", { type: "text/plain" }));
    await screen.findByText("notes.txt");
    expect(starters()).toBeNull();
  });
});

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

  it("shows the model as plain text without management access and leaves the computer to the bot's settings", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} computerName="atlas-01" busy={false} onSend={onSend} onStop={vi.fn()} />);
    expect(screen.getByText("anthropic/claude-sonnet-5.5")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(/Use computer/)).toBeNull();
    await userEvent.type(screen.getByLabelText("Message Atlas"), "hi{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "hi", mentions: [], useComputer: true });
  });

  it("opens the file picker straight from the + button on a desktop", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} computerName="atlas-01" busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const plus = screen.getByRole("button", { name: "Attach files" });
    expect(plus.getAttribute("title")).toBe("Attach images, PDFs or text files");
    expect(plus.getAttribute("aria-haspopup")).toBeNull();
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe(ATTACHMENT_ACCEPT);
    const pick = vi.spyOn(input, "click");
    await userEvent.click(plus);
    expect(pick).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("links the desktop model to the manageable bot", async () => {
    renderWithProviders(<Composer targetName="Atlas" mentionable={[]} bot={atlas} mayManageBot busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    expect((await screen.findByRole("link", { name: atlas.routing!.primary.model })).getAttribute("href")).toBe("/chats/bots/b_atlas/advanced");
  });

  it("on a phone, opens the file picker from + and keeps the queue switch inline, with no computer switch", async () => {
    const match = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((q) => Object.defineProperty(match(q), "matches", { value: false }));
    try {
      const onSend = vi.fn();
      render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} computerName="atlas-01" mayManageBot busy answering={[atlas]} onSend={onSend} onStop={vi.fn()} />);
      expect(screen.queryByText(atlas.routing!.primary.model)).toBeNull();
      expect(screen.queryByRole("switch", { name: /Use computer/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Message options" })).toBeNull();
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      expect(input.accept).toBe(ATTACHMENT_ACCEPT);
      const pick = vi.spyOn(input, "click");
      await userEvent.click(screen.getByRole("button", { name: "Attach files" }));
      expect(pick).toHaveBeenCalledOnce();
      expect(screen.queryByRole("dialog")).toBeNull();
      const png = new File([new Uint8Array([137, 80, 78, 71])], "phone.png", { type: "image/png" });
      await userEvent.upload(input, png);
      expect(await screen.findByText("phone.png")).toBeTruthy();
      await userEvent.click(screen.getByRole("switch", { name: "After this answer" }));
      await userEvent.type(screen.getByLabelText("Message Atlas"), "later{Enter}");
      expect(onSend).toHaveBeenCalledWith({
        text: "later",
        mentions: [],
        useComputer: true,
        whenBusy: "queue",
        files: [{ type: "file", mediaType: "image/png", filename: "phone.png", url: expect.stringMatching(/^data:image\/png;base64,/) }],
      });
    } finally {
      media.mockRestore();
    }
  });

  it("picks a bot from the @mention list with the keyboard and sends mentions in order", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Launch room" group mentionable={[atlas, juno, wren]} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Launch room");
    expect(screen.queryByRole("button", { name: "Mention a bot" })).toBeNull();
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

  it("picks a bot with the mouse, keeps the caret in the box, and sends with the Send button", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Launch room" group mentionable={[atlas, juno, wren]} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message Launch room");
    await userEvent.type(box, "ask @j");
    await userEvent.click(screen.getByRole("option", { name: /Juno/ }));
    expect(box.value).toBe("ask @Juno ");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(box);
    await userEvent.type(box, "now");
    expect(box.value).toBe("ask @Juno now");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ text: "ask @Juno now", mentions: [juno.id], useComputer: undefined });
  });

  it("leaves the caret right after a name picked in the middle of the text", async () => {
    render(<Composer targetName="Launch room" group mentionable={[atlas, juno, wren]} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message Launch room");
    await userEvent.type(box, "ask  please");
    await userEvent.type(box, "@j", { initialSelectionStart: 4, initialSelectionEnd: 4 });
    // Checked in the same task as the click: nothing may be typed at the end before the caret moves.
    const option = screen.getByRole("option", { name: /Juno/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    expect(document.activeElement).toBe(box);
    expect(box.selectionStart).toBe("ask @Juno ".length);
    await userEvent.keyboard("now");
    expect(box.value).toBe("ask @Juno now please");
  });

  it.each(["Ops $&", "Ops $1", "Ops $$", "Ops $`", "Ops $'", "Équipe $<x>"])("inserts the picked name %s exactly as written", async (name) => {
    const odd = { ...juno, id: "b_odd", name };
    const onSend = vi.fn();
    render(<Composer targetName="Launch room" group mentionable={[atlas, odd]} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message Launch room");
    const prefix = name.slice(0, 2).toLowerCase();
    await userEvent.type(box, "hi  there");
    await userEvent.type(box, `@${prefix}`, { initialSelectionStart: 3, initialSelectionEnd: 3 });
    const option = screen.getByRole("option", { name: new RegExp(name.slice(0, 3)) });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    expect(box.value).toBe(`hi @${name}  there`);
    expect(box.selectionStart).toBe(`hi @${name} `.length);
    await userEvent.keyboard("go{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: `hi @${name} go there`, mentions: [odd.id], useComputer: undefined });
  });

  it("picks a bot on a click that comes without a mousedown, as from a screen reader or voice control", async () => {
    render(<Composer targetName="Atlas" mentionable={[juno, wren]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
    await userEvent.type(box, "@j");
    fireEvent.click(screen.getByRole("option", { name: /Juno/ }));
    expect(box.value).toBe("@Juno ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("leaves Enter, Tab, arrows and Escape to an input method while it composes", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[juno, wren]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
    await userEvent.type(box, "@j");
    fireEvent.compositionStart(box);
    for (const key of ["ArrowDown", "Tab", "Enter", "Escape"]) {
      expect(fireEvent.keyDown(box, { key, isComposing: true })).toBe(true);
    }
    // Safari sends the confirming Enter after compositionend, marked only by keyCode 229.
    fireEvent.compositionEnd(box);
    expect(fireEvent.keyDown(box, { key: "Enter", keyCode: 229 })).toBe(true);
    expect(box.value).toBe("@j");
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();

    // Once the text is confirmed, the keys work the list again.
    await userEvent.keyboard("{Enter}");
    expect(box.value).toBe("@Juno ");
    await userEvent.type(box, "日本");
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "@Juno 日本", mentions: [juno.id], useComputer: true });
  });

  describe("names outside ASCII", () => {
    const equipe = { ...juno, id: "b_equipe", name: "Équipe" };
    const kana = { ...wren, id: "b_kana", name: "ジュノ" };
    const setup = () => {
      const onSend = vi.fn();
      render(<Composer targetName="Launch room" group mentionable={[atlas, equipe, kana]} busy={false} onSend={onSend} onStop={vi.fn()} />);
      return { onSend, box: screen.getByLabelText<HTMLTextAreaElement>("Message Launch room") };
    };
    // What an input method does: the text arrives while composing, and the Enter that confirms it is the IME's.
    const compose = (box: HTMLTextAreaElement, value: string) => {
      fireEvent.compositionStart(box);
      fireEvent.change(box, { target: { value } });
      box.setSelectionRange(value.length, value.length);
      fireEvent.select(box);
      fireEvent.keyDown(box, { key: "Enter", isComposing: true });
      fireEvent.compositionEnd(box);
    };

    it.each([
      ["precomposed", "@\u00c9"],
      ["decomposed", "@E\u0301"],
    ])("keeps offering Équipe at @É typed %s through an input method, and picks it after", async (_, typed) => {
      const { box, onSend } = setup();
      await userEvent.type(box, "@");
      expect(screen.getByRole("option", { name: /Équipe/ })).toBeTruthy();
      compose(box, typed);
      expect(box.value).toBe(typed);
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["ÉquipeOps"]);
      await userEvent.keyboard("{Enter}");
      expect(box.value).toBe("@Équipe ");
      await userEvent.type(box, "go{Enter}");
      expect(onSend).toHaveBeenCalledWith({ text: "@Équipe go", mentions: [equipe.id], useComputer: undefined });
    });

    it("matches a lowercase accented prefix and replaces the whole prefix when picked by mouse", async () => {
      const { box } = setup();
      await userEvent.type(box, "ask @équ");
      await userEvent.click(screen.getByRole("option", { name: /Équipe/ }));
      expect(box.value).toBe("ask @Équipe ");
    });

    it("offers a name in kana from its first character", async () => {
      const { box } = setup();
      compose(box, "@ジ");
      await userEvent.keyboard("{Tab}");
      expect(box.value).toBe("@ジュノ ");
    });
  });

  it("offers the other bots in a direct chat and sends only the ones picked from the list", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[juno, wren]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    expect((box as HTMLTextAreaElement).placeholder).toBe("Message Atlas — type @ to bring in another bot");
    // Not a group: nobody else "replies from" here.
    expect(screen.queryByText(/Replies from/)).toBeNull();
    await userEvent.type(box, "@j");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["JunoOps"]);
    await userEvent.keyboard("{Enter}");
    // Wren is typed, not picked: a quote or a reference, left to Atlas to judge.
    await userEvent.type(box, "is staging green? @Wren said so{Escape}{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "@Juno is staging green? @Wren said so", mentions: [juno.id], useComputer: true });

    // Picks are forgotten after sending, and one whose @Name was deleted is not sent.
    await userEvent.type(box, "@w");
    await userEvent.keyboard("{Enter}");
    await userEvent.clear(box);
    await userEvent.type(box, "never mind{Enter}");
    expect(onSend).toHaveBeenLastCalledWith({ text: "never mind", mentions: [], useComputer: true });
  });

  it("queues a picked bot without a steering hint", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[juno, wren]} bot={atlas} busy answering={[atlas]} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "@j");
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.type(box, "check staging{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "@Juno check staging", mentions: [juno.id], useComputer: true, whenBusy: "queue" });
  });

  it("shows Stop while a reply is streaming", async () => {
    const onStop = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy onSend={vi.fn()} onStop={onStop} />);
    await userEvent.click(screen.getAllByRole("button", { name: "Stop" })[0]!);
    expect(onStop).toHaveBeenCalled();
  });

  it("stays usable while the bot answers: Enter sends to the running turn, Stop still stops", async () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy answering={[atlas]} onSend={onSend} onStop={onStop} />);
    expect(screen.getByRole("status").textContent).toBe("Guide Atlas’s current answer.");
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "I meant Paris, Texas{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "I meant Paris, Texas", mentions: [], useComputer: true });
    expect((box as HTMLTextAreaElement).value).toBe("");
    await userEvent.click(screen.getAllByRole("button", { name: "Stop" })[0]!);
    expect(onStop).toHaveBeenCalled();
  });

  it("can hold a message until the bot has finished its answer, for one message", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy answering={[atlas]} onSend={onSend} onStop={vi.fn()} />);
    await userEvent.click(screen.getByRole("switch", { name: "After this answer" }));
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.type(screen.getByLabelText("Message Atlas"), "then add tests{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "then add tests", mentions: [], useComputer: true, whenBusy: "queue" });
    await userEvent.type(screen.getByLabelText("Message Atlas"), "and docs{Enter}");
    expect(onSend).toHaveBeenLastCalledWith({ text: "and docs", mentions: [], useComputer: true });
  });

  it("offers neither the hint nor the switch when no bot is answering", () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("switch", { name: "After this answer" })).toBeNull();
  });

  it("in a group, says who reads the message and when", async () => {
    render(<Composer targetName="Launch room" group mentionable={[atlas, juno, wren]} busy={false} answering={[atlas]} onSend={vi.fn()} onStop={vi.fn()} />);
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.type(screen.getByLabelText("Message Launch room"), "@Atlas use the EU numbers");
    expect(screen.getByRole("status").textContent).toBe("Guide Atlas’s current answer.");
  });
});

describe("Phone mention button", () => {
  beforeEach(() => {
    const match = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      Object.defineProperty(match(query), "matches", { value: query === "(hover: none) and (pointer: coarse)" }),
    );
    return () => media.mockRestore();
  });
  const props = { targetName: "Atlas", bot: atlas, mentionable: [juno, wren], busy: false, onStop: vi.fn(), onSend: vi.fn() };
  const button = () => screen.getByRole("button", { name: "Mention a bot" });
  const input = () => screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");

  it("keeps long group names in the label and shows a short prompt between the controls", () => {
    const targetName = "Release planning for the mobile app";
    render(<Composer {...props} group targetName={targetName} />);
    expect(screen.getByLabelText<HTMLTextAreaElement>(`Message ${targetName}`).placeholder).toBe("Message group");
  });

  it("opens and dismisses the picker without editing a draft or leaving a stray @", async () => {
    render(<Composer {...props} showStarters />);
    await userEvent.click(button());
    expect(button().getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    expect(screen.queryByRole("group", { name: "Prompt starters" })).toBeNull();
    expect(document.activeElement).toBe(input());
    expect(input().value).toBe("");
    await userEvent.click(button());
    expect(button().getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("group", { name: "Prompt starters" })).toBeTruthy();
    await userEvent.type(input(), "draft");
    await userEvent.click(button());
    fireEvent.pointerDown(document.body, { pointerType: "touch" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input().value).toBe("draft");
  });

  it("inserts a picked bot at the caret, preserves surrounding words and sends the direct handoff", async () => {
    const onSend = vi.fn();
    render(<Composer {...props} onSend={onSend} />);
    await userEvent.type(input(), "Ask tomorrow");
    input().setSelectionRange(3, 3);
    await userEvent.click(button());
    await userEvent.click(screen.getByRole("option", { name: /Juno/ }));
    expect(input().value).toBe("Ask @Juno tomorrow");
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe("Ask @Juno ".length);
    await userEvent.keyboard("about ");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ text: "Ask @Juno about tomorrow", mentions: [juno.id], useComputer: true });
  });

  it("forgets a pick replaced via the button even when its name is typed again", async () => {
    const onSend = vi.fn();
    render(<Composer {...props} onSend={onSend} />);
    await userEvent.type(input(), "@j");
    await userEvent.click(screen.getByRole("option", { name: /Juno/ }));
    input().select();
    await userEvent.click(button());
    await userEvent.click(screen.getByRole("option", { name: /Wren/ }));
    await userEvent.keyboard("ask @Juno");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledWith({ text: "@Wren ask @Juno", mentions: [wren.id], useComputer: true });
  });

  it("reopens a dismissed typed mention without duplicating the @", async () => {
    render(<Composer {...props} />);
    await userEvent.type(input(), "Ask @j");
    await userEvent.click(button());
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.click(button());
    await userEvent.click(screen.getByRole("option", { name: /Juno/ }));
    expect(input().value).toBe("Ask @Juno ");
  });

  it("respects disabled chats and only appears when another bot is available", () => {
    const view = render(<Composer {...props} disabled />);
    expect(button().hasAttribute("disabled")).toBe(true);
    view.rerender(<Composer {...props} mentionable={[]} />);
    expect(screen.queryByRole("button", { name: "Mention a bot" })).toBeNull();
  });
});

describe("findMentions", () => {
  const ops = { ...juno, id: "b_ops", name: "Ops" };
  const lead = { ...juno, id: "b_ops_lead", name: "Ops Lead" };

  it("takes the longest name at a spot, so @Ops Lead is not also @Ops", () => {
    expect(findMentions("@Ops Lead, then @Ops", [ops, lead])).toEqual([lead.id, ops.id]);
    expect(findMentions("@Ops Lead only", [ops, lead])).toEqual([lead.id]);
  });

  it("does not send a pick edited into the name of a bot that cannot be mentioned here", async () => {
    const onSend = vi.fn();
    // Atlas may message Ops but not Ops Lead: only Ops is offered, yet "@Ops Lead" still means Ops Lead.
    render(<Composer targetName="Atlas" mentionable={[ops]} knownBots={[ops, lead]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "@Op");
    await userEvent.click(screen.getByRole("option", { name: /^Ops/ }));
    await userEvent.type(box, "Lead are we on call?{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "@Ops Lead are we on call?", mentions: [], useComputer: true });
  });

  it("does not send a picked bot whose mention was edited into another bot's name", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[ops, lead]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "@Ops");
    await userEvent.click(screen.getByRole("option", { name: /^Ops(?! Lead)/ }));
    // The person types on, turning "@Ops " into "@Ops Lead": that is a typed mention of Ops Lead, not a pick of Ops.
    await userEvent.type(box, "Lead are we on call?{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "@Ops Lead are we on call?", mentions: [], useComputer: true });
  });


  it("forgets a pick once its @Name is erased, so typing the name again later is not a pick", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[juno]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "@Ju");
    await userEvent.click(screen.getByRole("option", { name: /^Juno/ }));
    await userEvent.clear(box);
    await userEvent.type(box, "Juno said “thanks @Juno”{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "Juno said “thanks @Juno”", mentions: [], useComputer: true });
  });

  it("still queues a picked bot that stopped being offered while the bot was answering", async () => {
    const onSend = vi.fn();
    const { rerender } = render(<Composer targetName="Atlas" mentionable={[juno]} knownBots={[atlas, juno]} bot={atlas} busy answering={[atlas]} onSend={onSend} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    await userEvent.type(box, "@Ju");
    await userEvent.click(screen.getByRole("option", { name: /^Juno/ }));
    // Juno's creator disconnects the bots: Juno drops out of the list, the pick stays for the server to refuse plainly.
    rerender(<Composer targetName="Atlas" mentionable={[]} knownBots={[atlas, juno]} bot={atlas} busy answering={[atlas]} onSend={onSend} onStop={vi.fn()} />);
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.type(box, "check{Enter}");
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ mentions: [juno.id], whenBusy: "queue" }));
  });

  it("matches whole names case-insensitively, in text order", () => {
    expect(findMentions("@juno then @Atlas, not @Wrenly or email@wren", [atlas, juno, wren])).toEqual([juno.id, atlas.id]);
  });
});

describe("Composer attachments", () => {
  const textFile = (name: string, body: string, type = "text/plain") => new File([body], name, { type });

  it("attaches a text file and sends it with the text", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(input, textFile("notes.md", "# Plan", ""));
    expect(await screen.findByText("notes.md")).toBeTruthy();
    expect((screen.getByLabelText("Message Atlas") as HTMLTextAreaElement).placeholder).toBe("Add a message, or send as is");
    await userEvent.type(screen.getByLabelText("Message Atlas"), "read this{Enter}");
    expect(onSend).toHaveBeenCalledWith({
      text: "read this",
      mentions: [],
      useComputer: true,
      files: [{ type: "file", mediaType: "text/plain", filename: "notes.md", url: `data:text/plain;base64,${btoa("# Plan")}` }],
    });
    expect(screen.queryByText("notes.md")).toBeNull();
  });

  it("attaches PDFs and text files picked with the + button, and does not offer what bots can't read", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, [textFile("notes.txt", "hi"), textFile("plan.pdf", "%PDF-1.7", "application/pdf"), textFile("old.zip", "PK", "application/zip")]);
    expect(await screen.findByText("notes.txt")).toBeTruthy();
    expect(await screen.findByText("plan.pdf")).toBeTruthy();
    expect(screen.queryByText("old.zip")).toBeNull();
  });

  it("sends an image without text via the Send button or Enter", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const sendButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
    expect(sendButton().disabled).toBe(true);

    const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    await userEvent.upload(input, png);
    expect(await screen.findByText("shot.png")).toBeTruthy();
    expect(sendButton().disabled).toBe(false);

    await userEvent.click(sendButton());
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenLastCalledWith({
      text: "",
      mentions: [],
      useComputer: true,
      files: [{ type: "file", mediaType: "image/png", filename: "shot.png", url: expect.stringMatching(/^data:image\/png;base64,/) }],
    });
    expect(screen.queryByText("shot.png")).toBeNull();
    expect(sendButton().disabled).toBe(true);

    // Pressing Enter in an empty textarea with an image attached also sends.
    await userEvent.upload(input, png);
    expect(await screen.findByText("shot.png")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Message Atlas"), "{Enter}");
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("shot.png")).toBeNull();
  });

  it("removes an attachment before sending", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, textFile("a.txt", "hello"), { applyAccept: false });
    await userEvent.click(await screen.findByRole("button", { name: "Remove a.txt" }));
    expect(screen.queryByText("a.txt")).toBeNull();
    await userEvent.type(screen.getByLabelText("Message Atlas"), "hi{Enter}");
    expect(onSend).toHaveBeenCalledWith({ text: "hi", mentions: [], useComputer: true });
  });

  it("says why a file cannot be attached", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(input, new File(["x"], "song.mp3", { type: "audio/mpeg" }), { applyAccept: false });
    expect((await screen.findByRole("alert")).textContent).toBe("song.mp3 can't be attached. Images, PDFs and text files can.");
    await userEvent.upload(input, new File(["%PDF-" + "x".repeat(200_000)], "big.pdf", { type: "application/pdf" }), { applyAccept: false });
    expect((await screen.findByRole("alert")).textContent).toMatch(/^big\.pdf is too big to attach \(\d+ KB\)\. Messages can carry about \d+ KB more\.$/);
  });

  it("attaches at most the files the server takes in one message", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(input, Array.from({ length: 11 }, (_, i) => textFile(`f${i}.txt`, "x")), { applyAccept: false });
    expect((await screen.findByRole("alert")).textContent).toBe("f10.txt wasn't attached. A message can carry at most 10 files.");
    expect(screen.getByText("f9.txt")).toBeTruthy();
    expect(screen.queryByText("f10.txt")).toBeNull();
  });

  it("measures files added at the same time against one budget", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    // Two picks before either file is read: 90 KB each fits alone, not together.
    await Promise.all([
      userEvent.upload(input, textFile("a.txt", "a".repeat(90_000)), { applyAccept: false }),
      userEvent.upload(input, textFile("b.txt", "b".repeat(90_000)), { applyAccept: false }),
    ]);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^b\.txt is too big to attach/);
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.queryByText("b.txt")).toBeNull();
  });

  it("keeps a message the server would refuse as too large, and says why", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, textFile("a.txt", "a".repeat(110_000)), { applyAccept: false });
    await screen.findByText("a.txt");
    const box = screen.getByLabelText("Message Atlas") as HTMLTextAreaElement;
    // 20,000 characters of three bytes each: under the attachment budget, over the server's byte limit.
    await userEvent.click(box);
    await userEvent.paste("界".repeat(20_000));
    await userEvent.keyboard("{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("This message is too long to send with these attachments. Shorten it or remove one.");
    expect(box.value).toHaveLength(20_000);
  });

  it("turns a pasted file into an attachment", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const box = screen.getByLabelText("Message Atlas");
    box.focus();
    await userEvent.paste({ files: [textFile("log.txt", "boom")], getData: () => "" } as unknown as DataTransfer);
    expect(await screen.findByText("log.txt")).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe("");
  });
});

describe("conversation drafts and input devices", () => {
  const onSend = vi.fn();
  const chatFor = (id: string, user = testAdmin) => (
    <ViewerProvider user={user}>
      <Composer conversationId={id} targetName="Atlas" mentionable={[]} busy={false} onSend={onSend} onStop={() => {}} />
    </ViewerProvider>
  );
  const open = (id: string) => render(chatFor(id));
  const box = () => screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");

  it("isolates drafts in the same group across viewers and API servers", async () => {
    const chat = open("shared");
    await userEvent.type(box(), "private draft");
    chat.rerender(chatFor("shared", testMember));
    expect(box().value).toBe("");
    setApiBaseUrl("https://other.example");
    chat.rerender(chatFor("shared", testAdmin));
    expect(box().value).toBe("");
    setApiBaseUrl(null);
    chat.rerender(chatFor("shared", testAdmin));
    expect(box().value).toBe("private draft");
  });

  it("restores each chat's text and removes its draft on send or deletion", async () => {
    let chat = open("first");
    await userEvent.type(box(), "first draft");
    const attachment = new File(["private file contents"], "draft.txt", { type: "text/plain" });
    await userEvent.upload(chat.container.querySelector<HTMLInputElement>('input[type="file"]')!, attachment, { applyAccept: false });
    await screen.findByText("draft.txt");
    chat.unmount();
    chat = open("second");
    expect(box().value).toBe("");
    await userEvent.type(box(), "second draft");
    chat.unmount();
    chat = open("first");
    expect(box().value).toBe("first draft");
    expect(screen.queryByText("draft.txt")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sessionStorage.length).toBe(1);
    chat.unmount();
    open("second");
    expect(box().value).toBe("second draft");
    await userEvent.clear(box());
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps typing and sending available when session storage is blocked", async () => {
    const denied = () => { throw new Error("Storage blocked"); };
    const storage = vi.spyOn(window, "sessionStorage", "get").mockImplementation(denied);
    try {
      open("first");
      await userEvent.type(box(), "hello{Enter}");
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ text: "hello" }));
    } finally {
      storage.mockRestore();
    }
  });

  it.each([true, false])("focuses only on fine pointers and preserves touch newlines (fine=%s)", async (fine) => {
    const touch = "(hover: none) and (pointer: coarse)";
    const matchMedia = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      Object.defineProperty(matchMedia(query), "matches", { value: query === (fine ? "(pointer: fine)" : touch) }),
    );
    try {
      onSend.mockClear();
      open("first");
      expect(document.activeElement === box()).toBe(fine);
      expect(box().getAttribute("enterkeyhint")).toBe(fine ? "send" : "enter");
      await userEvent.type(box(), "one{Enter}");
      if (fine) {
        expect(onSend).toHaveBeenCalledOnce();
      } else {
        expect(onSend).not.toHaveBeenCalled();
        await userEvent.type(box(), "two");
        await userEvent.click(screen.getByRole("button", { name: "Send" }));
        expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: "one\ntwo" }));
      }
    } finally {
      media.mockRestore();
    }
  });

  it("sends on Cmd/Ctrl+Enter even on touch devices, and does not send on Alt+Enter", async () => {
    const touch = "(hover: none) and (pointer: coarse)";
    const matchMedia = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      Object.defineProperty(matchMedia(query), "matches", { value: query === touch }),
    );
    try {
      onSend.mockClear();
      open("first");
      await userEvent.type(box(), "hello");
      fireEvent.keyDown(box(), { key: "Enter", altKey: true });
      expect(onSend).not.toHaveBeenCalled();
      fireEvent.keyDown(box(), { key: "Enter", metaKey: true });
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ text: "hello" }));
      await userEvent.type(box(), "again");
      fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
      expect(onSend).toHaveBeenCalledTimes(2);
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ text: "again" }));
    } finally {
      media.mockRestore();
    }
  });

  it("navigates mentions with Home/End, resets selection on query change, ignores Shift+Tab, and closes on blur", async () => {
    render(<Composer targetName="Launch room" group mentionable={[atlas, juno, wren]} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = screen.getByLabelText<HTMLTextAreaElement>("Message Launch room");
    await userEvent.type(input, "@");
    const selectedName = () => screen.getAllByRole("option").find((o) => o.getAttribute("aria-selected") === "true")?.textContent;
    expect(selectedName()).toBe("AtlasResearch");
    expect(fireEvent.keyDown(input, { key: "End", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "ArrowDown", ctrlKey: true })).toBe(true);
    expect(selectedName()).toBe("AtlasResearch");
    await userEvent.keyboard("{End}");
    expect(selectedName()).toBe("WrenRelease notes");
    await userEvent.keyboard("{Home}");
    expect(selectedName()).toBe("AtlasResearch");
    await userEvent.keyboard("{ArrowDown}");
    expect(selectedName()).toBe("JunoOps");
    // Changing the query resets the highlight back to the top match.
    await userEvent.type(input, "w");
    expect(selectedName()).toBe("WrenRelease notes");
    await userEvent.keyboard("{Backspace}");
    expect(selectedName()).toBe("AtlasResearch");
    // Shift+Tab must not trap focus by picking an option.
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(true);
    expect(input.value).toBe("@");
    // Blurring away from the composer closes the mention listbox.
    fireEvent.blur(input, { relatedTarget: document.body });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("keeps a tapped mention available across a touch blur, but closes on an outside tap", async () => {
    render(<Composer targetName="Launch room" group mentionable={[atlas, juno]} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = screen.getByLabelText<HTMLTextAreaElement>("Message Launch room");
    await userEvent.type(input, "@");
    const option = screen.getByRole("option", { name: /Juno/ });
    fireEvent.pointerDown(option, { pointerType: "touch" });
    fireEvent.blur(input, { relatedTarget: null });
    fireEvent.click(option);
    expect(input.value).toBe("@Juno ");
    await userEvent.type(input, "@");
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.keyboard("{Backspace}@");
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("focuses the textarea when clicking empty space inside the composer box", async () => {
    const { container } = render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
    input.blur();
    expect(document.activeElement).not.toBe(input);
    const modelText = screen.getByText("anthropic/claude-sonnet-5.5");
    await userEvent.click(modelText);
    expect(document.activeElement).toBe(input);
    expect(container.querySelector("form")).toBeTruthy();
  });

  it("keeps drag highlight across child boundaries and attaches dropped files", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
    const boxEl = input.closest("div")!;
    const file = new File(["hello"], "drop.txt", { type: "text/plain" });
    const dt = { types: ["Files"], files: [file], dropEffect: "" };
    fireEvent.dragEnter(boxEl, { dataTransfer: dt });
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    // Moving onto a child fires dragenter on the child before dragleave on the parent.
    fireEvent.dragEnter(input, { dataTransfer: dt });
    fireEvent.dragLeave(boxEl, { dataTransfer: dt });
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    // Leaving the composer clears the highlight.
    fireEvent.dragLeave(input, { dataTransfer: dt });
    expect(screen.queryByText("Drop files to attach")).toBeNull();
    // Dropping attaches the file and hides the overlay.
    fireEvent.dragOver(boxEl, { dataTransfer: dt });
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    fireEvent.drop(boxEl, { dataTransfer: dt });
    expect(screen.queryByText("Drop files to attach")).toBeNull();
    expect(await screen.findByText("drop.txt")).toBeTruthy();
  });

  it("dismisses attachment errors via the close button or Escape and clears length errors on edit", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(fileInput, new File(["x"], "song.mp3", { type: "audio/mpeg" }), { applyAccept: false });
    expect(await screen.findByRole("alert")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Message Atlas"));
    expect(screen.queryByRole("alert")).toBeNull();

    // Escape also clears an error when the mention list is closed.
    await userEvent.upload(fileInput, new File(["x"], "song.mp3", { type: "audio/mpeg" }), { applyAccept: false });
    expect(await screen.findByRole("alert")).toBeTruthy();
    await userEvent.click(screen.getByLabelText("Message Atlas"));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alert")).toBeNull();

    // Over-limit error displays the quiet KB counter and clears when the user edits the message.
    await userEvent.upload(fileInput, new File(["a".repeat(110_000)], "a.txt", { type: "text/plain" }), { applyAccept: false });
    await screen.findByText("a.txt");
    const input = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
    await userEvent.click(input);
    await userEvent.paste("界".repeat(20_000));
    expect(screen.getByTitle("Message size limit").textContent).toMatch(/^\d+ \/ 195 KB$/);
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("alert").textContent).toBe("This message is too long to send with these attachments. Shorten it or remove one.");
    await userEvent.keyboard("{Backspace}");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("adapts choice match copy and avoids focusing textarea on attachment removal for touch devices", async () => {
    const touch = "(hover: none) and (pointer: coarse)";
    const matchMedia = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      Object.defineProperty(matchMedia(query), "matches", { value: query === touch }),
    );
    try {
      render(
        <Composer
          targetName="Atlas"
          mentionable={[]}
          bot={atlas}
          busy={false}
          onSend={vi.fn()}
          onStop={vi.fn()}
          choices={[{ label: "Morning digest" }, { label: "Weekly summary" }]}
        />,
      );
      const input = screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");
      await userEvent.type(input, "a");
      expect(screen.getByText(/Tap Send for/)).toBeTruthy();
      await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(["hi"], "a.txt", { type: "text/plain" }), { applyAccept: false });
      const removeBtn = await screen.findByRole("button", { name: "Remove a.txt" });
      await userEvent.click(removeBtn);
      expect(document.activeElement).not.toBe(input);
    } finally {
      media.mockRestore();
    }
  });
});
