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

  it("stays usable while the bot answers: Enter sends to the running turn, Stop still stops", async () => {
    const onSend = vi.fn();
    const onStop = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy answering={[atlas]} onSend={onSend} onStop={onStop} />);
    expect(screen.getByRole("status").textContent).toBe("Atlas is working. It reads your message at its next step.");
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
    expect(screen.getByRole("status").textContent).toBe("Atlas is working. It reads your message after its current answer.");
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
    render(<Composer targetName="Launch room" mentionable={[atlas, juno, wren]} busy={false} answering={[atlas]} onSend={vi.fn()} onStop={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toBe("The bots read your message when they have finished answering. Mention only @Atlas to reach it now.");
    await userEvent.type(screen.getByLabelText("Message Launch room"), "@Atlas use the EU numbers");
    expect(screen.getByRole("status").textContent).toBe("Atlas reads this at its next step.");
  });
});

describe("findMentions", () => {
  it("matches whole names case-insensitively, in text order", () => {
    expect(findMentions("@juno then @Atlas, not @Wrenly or email@wren", [atlas, juno, wren])).toEqual([juno.id, atlas.id]);
  });
});

describe("Composer attachments", () => {
  const textFile = (name: string, body: string, type = "text/plain") => new File([body], name, { type });

  it("attaches a file from the + button and sends it with the text", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(screen.getByRole("button", { name: "Attach files" })).toBeTruthy();
    await userEvent.upload(input, textFile("notes.md", "# Plan", ""));
    expect(await screen.findByText("notes.md")).toBeTruthy();
    expect((screen.getByLabelText("Message Atlas") as HTMLTextAreaElement).placeholder).toBe("Add a message to send with it");
    // Words are required: the server refuses a message with only a file.
    await userEvent.type(screen.getByLabelText("Message Atlas"), "{Enter}");
    expect(onSend).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText("Message Atlas"), "read this{Enter}");
    expect(onSend).toHaveBeenCalledWith({
      text: "read this",
      mentions: [],
      useComputer: true,
      files: [{ type: "file", mediaType: "text/plain", filename: "notes.md", url: `data:text/plain;base64,${btoa("# Plan")}` }],
    });
    expect(screen.queryByText("notes.md")).toBeNull();
  });

  it("removes an attachment before sending", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, textFile("a.txt", "hello"));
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
    await userEvent.upload(input, new File(["%PDF-" + "x".repeat(200_000)], "big.pdf", { type: "application/pdf" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/^big\.pdf is too big to attach \(\d+ KB\)\. Messages can carry about \d+ KB more\.$/);
  });

  it("measures files added at the same time against one budget", async () => {
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={vi.fn()} onStop={vi.fn()} />);
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    // Two picks before either file is read: 90 KB each fits alone, not together.
    await Promise.all([userEvent.upload(input, textFile("a.txt", "a".repeat(90_000))), userEvent.upload(input, textFile("b.txt", "b".repeat(90_000)))]);
    expect((await screen.findByRole("alert")).textContent).toMatch(/^b\.txt is too big to attach/);
    expect(screen.getByText("a.txt")).toBeTruthy();
    expect(screen.queryByText("b.txt")).toBeNull();
  });

  it("keeps a message the server would refuse as too large, and says why", async () => {
    const onSend = vi.fn();
    render(<Composer targetName="Atlas" mentionable={[]} bot={atlas} busy={false} onSend={onSend} onStop={vi.fn()} />);
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, textFile("a.txt", "a".repeat(110_000)));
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
