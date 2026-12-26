import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { fixtureBots } from "../../dev/fixtures.ts";
import { setHideBotActivity } from "../../lib/botActivity.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { MessageView } from "./MessageView.tsx";
import { splitSteered } from "./steer.ts";
import { resolveAuthor, type ChatMessage, type ChatPart } from "./types.ts";

const bots = new Map<string, Bot>(fixtureBots.map((b) => [b.id, b]));

// The preference is kept in memory once read; clearing localStorage between tests does not reset it.
afterEach(() => setHideBotActivity(true));

function botMessage(parts: Record<string, unknown>[], extra: Partial<ChatMessage["metadata"]> = {}): ChatMessage {
  return { id: "m", role: "assistant", parts: parts as unknown as ChatPart[], metadata: { botId: "b_atlas", createdAt: Date.UTC(2026, 10, 25, 10, 42), model: "anthropic/claude-sonnet-5.5", ...extra } };
}

function show(message: ChatMessage, props: Partial<Parameters<typeof MessageView>[0]> = {}) {
  return renderWithProviders(
    <MessageView message={message} author={resolveAuthor(message, bots, "b_atlas")} bots={bots} computerName="atlas-01" {...props} />,
  );
}

describe("MessageView", () => {
  it("shows a picked bot's reply as a card that links to the bots' conversation", async () => {
    const note = (data: Record<string, unknown>, text: string): ChatMessage => ({
      id: "n", role: "system", parts: [{ type: "text", text }, { type: "data-botyard-handoff-result", data }] as unknown as ChatPart[],
      metadata: { author: { type: "system" }, createdAt: Date.UTC(2026, 10, 25, 10, 42) },
    });
    show(note({ for: "m1", botId: "b_juno", ok: true, conversationId: "dm_1" }, "The person picked Juno for their message above, so Botyard passed it on. Juno replied:\n\nStaging is **green**."));
    const card = await screen.findByRole("region", { name: "Juno replied" });
    // The reply, not the sentence written for the chat's bot.
    expect(within(card).getByText("green").getAttribute("data-streamdown")).toBe("strong");
    expect(card.textContent).not.toContain("Botyard passed it on");
    expect(within(card).getByRole("link", { name: "Open the bots’ conversation" }).getAttribute("href")).toBe("/chats/dm_1");
  });

  it("shows a bot being asked while it works on the reply", async () => {
    show({ id: "n", role: "system", parts: [{ type: "text", text: "Asking Juno…" }, { type: "data-botyard-handoff-result", data: { for: "m1", botId: "b_juno", state: "asking", ok: false } }] as unknown as ChatPart[], metadata: { author: { type: "system" } } });
    expect((await screen.findByRole("status")).textContent).toContain("Asking Juno…");
  });

  it("says when a picked bot could not answer", async () => {
    const text = "Juno could not answer the person's message: Juno is busy answering another message from Atlas. Try again shortly.";
    show({ id: "n", role: "system", parts: [{ type: "text", text }, { type: "data-botyard-handoff-result", data: { for: "m1", botId: "b_juno", ok: false } }] as unknown as ChatPart[], metadata: { author: { type: "system" } } });
    const card = await screen.findByRole("region", { name: "Juno could not answer" });
    expect(card.textContent).toContain("Try again shortly.");
    expect(within(card).queryByRole("link")).toBeNull();
  });

  it("links a webhook report to its run inside the app", async () => {
    const user = userEvent.setup();
    const { router } = show(botMessage([{ type: "text", text: "Deploy\n\nDone" }, { type: "data-webhook-run", data: { conversationId: "run_1", messageId: "m1" } }]));
    const link = await screen.findByRole("link", { name: "Open webhook run" });
    expect(link.getAttribute("href")).toBe("/chats/run_1");
    await user.click(link);
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/run_1"));
  });

  it("shows the bot's name, model slug and markdown text", async () => {
    show(botMessage([{ type: "text", text: "All **three** runs pass." }]));
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByText("anthropic/claude-sonnet-5.5")).toBeTruthy();
    expect(within(article).getByText("three").getAttribute("data-streamdown")).toBe("strong");
  });

  it("opens mobile group metadata in the message actions and keeps pinning available", async () => {
    const match = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((q) => Object.defineProperty(match(q), "matches", { value: false }));
    try {
      const pin = vi.fn();
      show(botMessage([{ type: "text", text: "Done." }], { inputTokens: 2000, outputTokens: 252 }), {
        showRole: true, turnLabel: "bot turn 1 of 3", onTogglePin: pin,
      });
      const actions = await screen.findByRole("button", { name: "Actions for Atlas's message" });
      expect(screen.queryByText(/2,252 tokens/)).toBeNull();
      await userEvent.click(actions);
      const sheet = within(screen.getByRole("dialog", { name: "Message details" }));
      expect(sheet.getByText("anthropic/claude-sonnet-5.5 · 2,252 tokens")).toBeTruthy();
      expect(sheet.getByText("Research · bot turn 1 of 3")).toBeTruthy();
      await userEvent.click(sheet.getByRole("button", { name: "Always keep in the bot's memory" }));
      expect(pin).toHaveBeenCalledWith({ messageId: "m", pinned: true });
    } finally {
      media.mockRestore();
    }
  });

  it("links bot-created items to their management pages", async () => {
    const resources = [
      { kind: "skill", path: "/marketplace/skill-id" },
      { kind: "routine", path: "/routines/routine-id" },
      { kind: "webhook", path: "/webhooks/webhook-id" },
    ];
    show(botMessage(resources.map(({ kind }) => ({
      type: `tool-create_${kind}`, toolCallId: kind, state: "output-available",
      input: { name: kind }, output: { id: `${kind}-id`, name: `My ${kind}`, created: true },
    }))));
    for (const { kind, path } of resources) {
      expect((await screen.findByRole("link", { name: `My ${kind}` })).getAttribute("href")).toBe(path);
    }
  });

  it("shows the full skill instructions and workspace audience before approval", async () => {
    const instructions = "A".repeat(200) + "END";
    show(botMessage([{
      type: "tool-create_skill", toolCallId: "skill", state: "approval-requested",
      input: { name: "Weekly digest", instructions }, approval: { id: "approval" },
    }]));
    expect(await screen.findByText(/everyone in this workspace can read/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Skill instructions" }).textContent).toBe(instructions);
    expect(screen.getByText(/installs the skill on Atlas/)).toBeTruthy();
  });

  it("shows the prompt, schedule, timezone and first run before a routine starts", async () => {
    show(botMessage([{
      type: "tool-create_routine", toolCallId: "schedule", state: "approval-requested",
      input: { name: "Daily digest", cron: "0 9 * * *", prompt: "Summarize yesterday's tickets." },
      approval: { id: "approval", requestReason: "If approved now, the first scheduled run is Wednesday at 9:00 AM (UTC)." },
    }]));
    expect(await screen.findByText("Atlas wants to start a scheduled routine")).toBeTruthy();
    expect(screen.getByText("UTC")).toBeTruthy();
    expect(screen.getByText("0 9 * * *")).toBeTruthy();
    expect(screen.getByText("Summarize yesterday's tickets.")).toBeTruthy();
    expect(screen.getByText(/first scheduled run is Wednesday/)).toBeTruthy();
  });

  it("renders user text with @mentions highlighted", async () => {
    const m: ChatMessage = { id: "u", role: "user", parts: [{ type: "text", text: "@Wren draft it, @atlas help" }], metadata: { author: { type: "user" } } };
    show(m, { mentionNames: ["Wren", "Atlas"] });
    expect((await screen.findByText("@Wren")).className).toMatch(/text-accent/);
    expect(screen.getByText("@atlas").className).toMatch(/text-accent/);
  });

  it("keeps reasoning collapsed", async () => {
    setHideBotActivity(false);
    show(botMessage([{ type: "reasoning", text: "Thinking about retries", state: "done" }]));
    const details = (await screen.findByText("Reasoning")).closest("details")!;
    expect(details.open).toBe(false);
  });

  it("restores manual disclosure choices after remounting the same message", async () => {
    setHideBotActivity(false);
    const message = { ...botMessage([
      { type: "reasoning", text: "Checking assumptions", state: "done" },
      { type: "tool-computer_exec", toolCallId: "exec", state: "output-available", input: { command: "pwd" }, output: { stdout: "/tmp" } },
      { type: "tool-show_html", toolCallId: "page", state: "output-available", input: { html: "<p>Result</p>" }, output: {} },
    ]), id: "remember-details" };
    const first = show(message);
    // Finish lazy-loading the frame before toggling other disclosures in the same answer.
    const source = await screen.findByRole("button", { name: "Source" }, { timeout: 4000 });
    await userEvent.click(await screen.findByText("Reasoning"));
    await userEvent.click(screen.getByRole("button", { name: "Collapse" }));
    await userEvent.click(source);
    first.unmount();

    const restored = show(message);
    const summary = await screen.findByText("Reasoning");
    expect(summary.closest("details")!.open).toBe(true);
    expect(await screen.findByRole("button", { name: "Hide source" })).toBeTruthy();
    expect(screen.queryByText(/\$ pwd/)).toBeNull();
    await userEvent.click(summary);
    restored.unmount();

    const closed = show(message);
    expect((await screen.findByText("Reasoning")).closest("details")!.open).toBe(false);
    closed.unmount();
    show({ ...message, id: "another-message" });
    expect(await screen.findByText(/\$ pwd/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Source" })).toBeTruthy();
  });

  it("keeps the disclosures from a streamed stretch when history gives it a new id", async () => {
    setHideBotActivity(false);
    const stream = botMessage([
      { type: "text", text: "Starting." },
      { type: "steering-message", id: "wait", parts: [{ type: "text", text: "Check this too" }] },
      { type: "reasoning", text: "Inspect the file" },
      { type: "tool-computer_read_file", toolCallId: "call_0", state: "output-available", input: { path: "a" }, output: { content: "contents" } },
    ]);
    const stretch = splitSteered([stream]).at(-1)!;
    const live = show(stretch);
    const detail = (await screen.findByText("Reasoning")).closest("details")!;
    detail.open = true;
    fireEvent(detail, new Event("toggle"));
    await userEvent.click(screen.getByRole("button", { name: "Expand" }));
    live.unmount();
    show({ ...stretch, id: "stored-id", parts: [...stretch.parts, { type: "data-botyard-stream-row", data: stretch.id }] });
    expect((await screen.findByText("Reasoning")).closest("details")!.open).toBe(true);
    expect(screen.getByText("contents")).toBeTruthy();
  });

  // What a model that keeps its reasoning to itself stores: the part and the provider's signature, no text.
  const sealed = { type: "reasoning", text: "", state: "done", providerMetadata: { anthropic: { signature: "c2VhbGVk" } } };

  it("shows no reasoning disclosure for reasoning that has no text", async () => {
    show(
      botMessage([
        { type: "step-start" },
        { type: "custom", kind: "anthropic.usage" },
        sealed,
        { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "ls" }, output: { stdout: "a", stderr: "", exitCode: 0, timedOut: false, truncated: false } },
        { type: "step-start" },
        { ...sealed, text: " \n" },
        { type: "text", text: "Here are the stories." },
      ]),
    );
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByText("Here are the stories.")).toBeTruthy();
    expect(within(article).queryByText("Reasoning")).toBeNull();
    expect(article.querySelector("details")).toBeNull();
    expect(within(article).queryByRole("status")).toBeNull();
  });

  it("shows that the bot is thinking, not an empty disclosure, while reasoning streams without text", async () => {
    show(botMessage([{ type: "step-start" }, { type: "reasoning", text: "", state: "streaming" }]), { streaming: true });
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByRole("status").textContent).toBe("Thinking…");
    expect(article.querySelector("details")).toBeNull();
  });

  it("keeps showing that the bot is thinking between a tool result and the next step's first text", async () => {
    const ran = { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "ls" }, output: { stdout: "a", stderr: "", exitCode: 0, timedOut: false, truncated: false } };
    const first = show(botMessage([{ type: "step-start" }, ran, { type: "step-start" }, sealed]), { streaming: true });
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByRole("status").textContent).toBe("Thinking…");
    expect(article.querySelector("details")).toBeNull();
    first.unmount();
    // Once text arrives the status goes away.
    show(botMessage([{ type: "step-start" }, ran, { type: "step-start" }, sealed, { type: "text", text: "Found it.", state: "streaming" }]), { streaming: true });
    const next = await screen.findByRole("article", { name: "Atlas said" });
    expect(await within(next).findByText("Found it.")).toBeTruthy();
    expect(within(next).queryByRole("status")).toBeNull();
  });

  it("opens streamed reasoning onto its text", async () => {
    setHideBotActivity(false);
    show(botMessage([{ type: "reasoning", text: "Checking the retry code first.", state: "streaming" }]), { streaming: true });
    const details = (await screen.findByText("Thinking…")).closest("details")!;
    expect(details.open).toBe(false);
    expect(within(details).getByText("Checking the retry code first.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows successful command output without an exit code", async () => {
    setHideBotActivity(false);
    show(
      botMessage([
        { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "pnpm test" }, output: { stdout: "77 passed", stderr: "", exitCode: 0, timedOut: false, truncated: false } },
      ]),
    );
    const block = await screen.findByRole("region", { name: "Tool call: run command on atlas-01" });
    expect(within(block).getByText(/Ran command on/)).toBeTruthy();
    expect(within(block).queryByText("exit 0")).toBeNull();
    expect(within(block).getByText(/\$ pnpm test\s+77 passed/)).toBeTruthy();
    await userEvent.click(within(block).getByRole("button", { name: "Collapse" }));
    expect(within(block).queryByText(/77 passed/)).toBeNull();
  });

  it("shows a running command and a failed one", async () => {
    setHideBotActivity(false);
    show(
      botMessage([
        { type: "tool-computer_exec", toolCallId: "t1", state: "input-available", input: { command: "sleep 5" } },
        { type: "tool-computer_exec", toolCallId: "t2", state: "output-error", input: { command: "rm x" }, errorText: "The computer is not running." },
        { type: "tool-computer_exec", toolCallId: "t3", state: "output-available", input: { command: "false" }, output: { stdout: "", stderr: "", exitCode: 1, timedOut: false } },
      ]),
    );
    expect(await screen.findByText("Running")).toBeTruthy();
    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("exit 1")).toBeTruthy();
    expect(screen.getByText(/The computer is not running\./)).toBeTruthy();
  });

  it("renders message_bot as a hand-off link to the bots' conversation", async () => {
    setHideBotActivity(false);
    show(
      botMessage([
        { type: "tool-message_bot", toolCallId: "t3", state: "output-available", input: { bot: "Juno", message: "Check staging" }, output: { botId: "b_juno", botName: "Juno", conversationId: "dm_1", reply: "ok" } },
      ]),
    );
    const link = await screen.findByRole("link", { name: /Hand-off: Atlas to Juno/ });
    expect(link.getAttribute("href")).toBe("/chats/dm_1");
    expect(link.textContent).toMatch(/Check staging/);
  });

  it("renders skill loads, file reads and MCP tools", async () => {
    setHideBotActivity(false);
    show(
      botMessage([
        { type: "tool-load_skill", toolCallId: "a", state: "output-available", input: { name: "Gmail" }, output: {} },
        { type: "tool-computer_read_file", toolCallId: "b", state: "output-available", input: { path: "src/retry.ts" }, output: { path: "src/retry.ts", content: "x", bytes: 2048, truncated: false } },
        { type: "tool-mcp_github__create_issue", toolCallId: "c", state: "output-available", input: { title: "Bug" }, output: { number: 7 } },
      ]),
    );
    expect(await screen.findByText(/Loaded skill/)).toBeTruthy();
    expect(screen.getByText("Gmail")).toBeTruthy();
    expect(screen.getByRole("region", { name: /read file on atlas-01/ }).textContent).toMatch(/Read src\/retry\.ts on atlas-01.*2\.0 KiB/);
    const mcp = screen.getByRole("region", { name: "Tool call: create_issue" });
    expect(mcp.textContent).toMatch(/Used create_issue · github/);
    await userEvent.click(within(mcp).getByRole("button", { name: "Expand" }));
    expect(within(mcp).getByText(/"number": 7/)).toBeTruthy();
  });

  it("renders an approval request as an approval card and sends the answer", async () => {
    const onApproval = vi.fn(async () => {});
    show(
      botMessage([
        { type: "tool-computer_exec", toolCallId: "t9", state: "approval-requested", input: { command: "rm -rf build" }, approval: { id: "ap1" } },
      ]),
      { onApproval },
    );
    const card = await screen.findByRole("region", { name: "Approval request" });
    expect(card.textContent).toMatch(/Atlas wants to run a command on atlas-01/);
    expect(card.textContent).toMatch(/\$ rm -rf build/);
    await userEvent.click(within(card).getByRole("button", { name: "Deny" }));
    expect(onApproval).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "t9" }), false);
  });

  it("shows Botyard data parts and hides unknown ones", async () => {
    show(
      botMessage([
        { type: "text", text: "Partial answer" },
        { type: "data-botyard-note", data: { text: "The GitHub MCP server could not be reached." } },
        { type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } },
        { type: "data-something-else", data: { x: 1 } },
      ]),
    );
    expect(await screen.findByText("The GitHub MCP server could not be reached.")).toBeTruthy();
    expect(screen.getByText("Stopped before finishing")).toBeTruthy();
  });

  it("marks an answer stored with meta.incomplete, once", async () => {
    show(botMessage([{ type: "text", text: "Half an answer" }], { incomplete: true }));
    expect(await screen.findByText("Didn't finish")).toBeTruthy();
  });

  it("prefers the status part's reason over meta.incomplete", async () => {
    show(botMessage([{ type: "text", text: "Half" }, { type: "data-botyard-status", data: { incomplete: true, reason: "aborted" } }], { incomplete: true }));
    expect(await screen.findByText("Stopped before finishing")).toBeTruthy();
    expect(screen.queryByText("Didn't finish")).toBeNull();
  });

  it("renders system messages as notes, and the turn-limit notice as a status", async () => {
    const sys = (t: string): ChatMessage => ({ id: t, role: "system", parts: [{ type: "text", text: t }], metadata: { author: { type: "system" } } });
    show(sys("The bots are waiting for you before they continue."));
    expect((await screen.findByRole("status")).textContent).toMatch(/Bot turn limit reached — waiting for you/);
  });

  it("shows the group turn label and the bot's role", async () => {
    show(botMessage([{ type: "text", text: "hi" }]), { turnLabel: "bot turn 2 of 3", showRole: true });
    expect(await screen.findByText("bot turn 2 of 3")).toBeTruthy();
    expect(screen.getByText("Research")).toBeTruthy();
  });
});

const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("bot activity", () => {
  const ran = { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "pnpm test" }, output: { stdout: "77 passed", stderr: "", exitCode: 0, timedOut: false, truncated: false } };
  const mcp = { type: "dynamic-tool", toolName: "mcp_github__create_issue", toolCallId: "t2", state: "output-error", input: { title: "x" }, errorText: "No access." };
  const reasoning = { type: "reasoning", text: "Checking the retry code first.", state: "done" };

  it("leaves commands, tool calls and reasoning out of an answer unless this device asked to see them", async () => {
    show(botMessage([reasoning, ran, mcp, { type: "text", text: "All tests pass." }]));
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(await within(article).findByText("All tests pass.")).toBeTruthy();
    expect(within(article).queryByRole("region")).toBeNull();
    expect(article.querySelector("details")).toBeNull();
    expect(article.textContent).not.toMatch(/pnpm test|create_issue|retry code|without writing/);

    // The setting applies to an answer already on screen.
    act(() => setHideBotActivity(false));
    expect(within(article).getByRole("region", { name: "Tool call: run command on atlas-01" })).toBeTruthy();
    expect(within(article).getByRole("region", { name: "Tool call: create_issue" })).toBeTruthy();
    expect(within(article).getByText("Reasoning")).toBeTruthy();
    act(() => setHideBotActivity(true));
    expect(within(article).queryByRole("region")).toBeNull();
  });

  it("still shows what a bot asks, shares and makes", async () => {
    show(
      botMessage([
        ran,
        { type: "tool-computer_exec", toolCallId: "t9", state: "approval-requested", input: { command: "rm -rf build" }, approval: { id: "ap1" } },
        { type: "tool-computer_exec", toolCallId: "t8", state: "output-denied", input: { command: "rm -rf dist" }, approval: { id: "ap0", approved: false } },
        { type: "tool-offer_choices", toolCallId: "t3", state: "output-available", input: { question: "Which one?", options: [{ label: "Staging" }, { label: "Production" }] }, output: {} },
        { type: "tool-create_routine", toolCallId: "t4", state: "output-available", input: { name: "Daily digest" }, output: { id: "rt_1", name: "Daily digest", created: true } },
      ]),
    );
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByRole("region", { name: "Approval request" }).textContent).toMatch(/\$ rm -rf build/);
    // A call the person was asked about stays, however it ended.
    expect(within(article).getAllByRole("group", { name: "Approval for computer_exec" })).toHaveLength(2);
    expect(article.textContent).toMatch(/Didn't run command/);
    expect(within(article).getByText("Which one?")).toBeTruthy();
    expect(within(article).getByRole("link", { name: "Daily digest" }).getAttribute("href")).toBe("/routines/rt_1");
    expect(article.textContent).not.toMatch(/pnpm test/);
  });

  it("says the bot is working while a hidden call runs, where its next message will be", async () => {
    const said = { type: "text", text: "Let me check." };
    const first = show(botMessage([said, { type: "tool-computer_exec", toolCallId: "t1", state: "input-available", input: { command: "sleep 5" } }]), { streaming: true });
    const [spoke, working] = await screen.findAllByRole("article", { name: "Atlas said" });
    expect(await within(spoke!).findByText("Let me check.")).toBeTruthy();
    expect(within(spoke!).queryByRole("status")).toBeNull();
    expect(working!.textContent).toBe("AtlasWorking…");
    expect(screen.queryByRole("region")).toBeNull();
    first.unmount();
    // Before it has said anything there is one message, and the status is in it.
    show(botMessage([{ type: "tool-computer_exec", toolCallId: "t1", state: "input-available", input: { command: "sleep 5" } }]), { streaming: true });
    expect((await screen.findByRole("article", { name: "Atlas said" })).textContent).toMatch(/Working…$/);
  });

  it("shows an answer as separate messages where the bot worked between speaking", async () => {
    const message = botMessage([
      { type: "step-start" },
      reasoning,
      { type: "text", text: "On it." },
      ran,
      { type: "step-start" },
      mcp,
      { type: "step-start" },
      { type: "text", text: "All tests pass." },
      { type: "text", text: "Anything else?" },
      ran,
    ]);
    show(message);
    const articles = await screen.findAllByRole("article", { name: "Atlas said" });
    expect(articles).toHaveLength(2);
    await within(articles[1]!).findByText("Anything else?");
    // The first message has the answer's time, model and menu; the next only says who is speaking.
    expect(articles[0]!.textContent).toMatch(/^Atlas\d{1,2}:42 [AP]Manthropic\/claude-sonnet-5\.5.*On it\.$/);
    expect(within(articles[0]!).getByRole("button", { name: "Actions for Atlas's message" })).toBeTruthy();
    expect(articles[1]!.textContent).toBe("AtlasAll tests pass.Anything else?");
    expect(within(articles[1]!).queryByRole("button")).toBeNull();

    // With the work shown it is one message again, the calls where they happened.
    act(() => setHideBotActivity(false));
    const whole = screen.getByRole("article", { name: "Atlas said" });
    expect(within(whole).getAllByRole("region", { name: "Tool call: run command on atlas-01" })).toHaveLength(2);
  });

  it("says the bot is thinking while hidden reasoning streams", async () => {
    show(botMessage([{ ...reasoning, state: "streaming" }]), { streaming: true });
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByRole("status").textContent).toBe("Thinking…");
    expect(article.textContent).not.toMatch(/retry code/);
  });

  it("says so when an answer was only work", async () => {
    show(botMessage([{ type: "step-start" }, reasoning, ran]));
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByText("Worked without writing a reply.")).toBeTruthy();
  });

  it("leaves an unfinished answer that was only work to its marker", async () => {
    show(botMessage([ran], { incomplete: true }));
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByText("Didn't finish")).toBeTruthy();
    expect(within(article).queryByText("Worked without writing a reply.")).toBeNull();
  });

  it("shows a browser takeover note instead of the worked-without-reply fallback", async () => {
    show(botMessage([
      { type: "step-start" },
      reasoning,
      ran,
      { type: "data-takeover", data: { by: "Admin", epoch: 1, message: "Admin took control of the browser." } },
    ] as ChatMessage["parts"]));
    const article = await screen.findByRole("article", { name: "Atlas said" });
    expect(within(article).getByText("Admin took control of the browser.")).toBeTruthy();
    expect(within(article).queryByText("Worked without writing a reply.")).toBeNull();
  });
});

describe("images in messages", () => {
  it("shows remote markdown and attachment images as links naming the host, without loading them", async () => {
    const view = show(
      botMessage([
        { type: "text", text: "![Chart](https://media.example/chart.png)" },
        { type: "file", mediaType: "image/png", filename: "Plot", url: "http://192.168.1.1/router.png" },
      ]),
    );
    const chart = await screen.findByRole("link", { name: /Chart — image on media\.example/ });
    expect(chart.getAttribute("href")).toBe("https://media.example/chart.png");
    expect(chart.getAttribute("rel")).toContain("noreferrer");
    expect(screen.getByRole("link", { name: /Plot — image on 192\.168\.1\.1/ })).toBeTruthy();
    expect(view.container.querySelector("img")).toBeNull();
  });

  it("shows images carried in the message, and ones from this app's own origin, inline", async () => {
    show(
      botMessage([
        { type: "file", mediaType: "image/png", filename: "Inline", url: PIXEL },
        { type: "file", mediaType: "image/png", filename: "Ours", url: `${location.origin}/files/ours.png` },
      ]),
    );
    for (const name of ["Inline", "Ours"]) {
      expect((await screen.findByRole("img", { name })).getAttribute("referrerpolicy")).toBe("no-referrer");
    }
  });

  it("keeps a linked markdown image inside its original link", async () => {
    show(botMessage([{ type: "text", text: `[![Graph](/files/graph.png)](https://example.com/report)` }]));
    const image = await screen.findByRole("img", { name: "Graph" });
    expect(image.parentElement?.getAttribute("data-streamdown")).toBe("link");
    expect(screen.queryByRole("button", { name: "Enlarge Graph" })).toBeNull();
  });

  it("enlarges an image attachment, zooms and fits it, and reopens at the fitted size", async () => {
    show(botMessage([{ type: "file", mediaType: "image/png", filename: "Plot", url: PIXEL }]));
    const trigger = await screen.findByRole("button", { name: "Enlarge Plot" });
    await userEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog", { name: "Plot" }));
    expect(dialog.getByAltText("Plot").getAttribute("src")).toBe(PIXEL);
    const plus = dialog.getByRole("button", { name: "Zoom in" });
    for (let step = 0; step < 4; step++) await userEvent.click(plus);
    expect(dialog.getByLabelText("Zoom level").textContent).toBe("400%");
    expect((plus as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(dialog.getByRole("button", { name: "Zoom out" }));
    expect(dialog.getByLabelText("Zoom level").textContent).toBe("300%");
    await userEvent.click(dialog.getByRole("button", { name: "Fit" }));
    expect(dialog.getByLabelText("Zoom level").textContent).toBe("100%");
    await userEvent.click(plus);
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    await userEvent.click(trigger);
    expect(screen.getByLabelText("Zoom level").textContent).toBe("100%");
  });

  it("applies the same rule to images in people's messages", async () => {
    const m: ChatMessage = {
      id: "u",
      role: "user",
      parts: [{ type: "file", mediaType: "image/gif", filename: "track.gif", url: "https://tracker.example/p.gif" }],
      metadata: { author: { type: "user", id: "u_other" } },
    } as ChatMessage;
    const view = show(m, { personName: "Pat" });
    expect(await screen.findByRole("link", { name: /track\.gif — image on tracker\.example/ })).toBeTruthy();
    expect(view.container.querySelector("img")).toBeNull();
  });

  it("never makes a javascript: attachment clickable", async () => {
    const view = show(botMessage([{ type: "file", mediaType: "text/plain", filename: "x.txt", url: "javascript:alert(1)" }, { type: "file", mediaType: "image/png", filename: "y", url: "javascript:alert(1)" }]));
    await screen.findByText("x.txt");
    expect(view.container.querySelector('a[href^="javascript:" i]')).toBeNull();
    expect(screen.getByText("y (not shown)")).toBeTruthy();
  });
});

it("renders inert markdown without script elements or javascript links", async () => {
  const view = show(botMessage([{ type: "text", text: 'Before [link](javascript:void(0)) <script type="application/json">{"fixture":true}</script> after' }]));
  await screen.findByText(/Before/);
  expect(view.container.querySelector("script")).toBeNull();
  expect(view.container.querySelector('a[href^="javascript:" i]')).toBeNull();
});

it("offers image actions for attachments and linked markdown images", async () => {
  show(botMessage([{ type: "file", mediaType: "image/png", filename: "Plot", url: PIXEL }, { type: "text", text: `[![Graph](/files/graph.png)](https://example.com/report)` }]));
  expect(await screen.findAllByRole("button", { name: "Copy image" })).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "Download" })).toHaveLength(2);
});

it("renders an image-only user message without an empty text bubble", async () => {
  const imageOnly: ChatMessage = {
    id: "m_img",
    role: "user",
    parts: [{ type: "text", text: "" }, { type: "file", mediaType: "image/png", filename: "photo.png", url: PIXEL }],
    metadata: { author: { type: "user" }, createdAt: Date.UTC(2026, 10, 25, 10, 42) },
  };
  const mine = show(imageOnly, { author: { type: "user" } });
  expect(await screen.findByRole("img", { name: "photo.png" })).toBeTruthy();
  expect(mine.container.querySelector(".whitespace-pre-wrap")).toBeNull();
  expect(screen.queryByRole("button", { name: "Actions for your message" })).toBeNull();
  mine.unmount();

  const theirs = show(imageOnly, { author: { type: "user" }, personName: "Sam" });
  expect(await screen.findByRole("img", { name: "photo.png" })).toBeTruthy();
  expect(theirs.container.querySelector(".whitespace-pre-wrap")).toBeNull();
});

it("confirms external markdown links in bot replies and handoff notes before opening them", async () => {
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  try {
    const botUrl = "https://docs.example/guide?ref=bot";
    const first = show(botMessage([{ type: "text", text: `Read [the guide](${botUrl}).` }]));
    await userEvent.click(await screen.findByRole("button", { name: "the guide" }));
    expect(openSpy).not.toHaveBeenCalled();
    const botModal = document.querySelector('[data-streamdown="link-safety-modal"]') as HTMLElement | null;
    expect(botModal).toBeTruthy();
    expect(within(botModal!).getByText(botUrl)).toBeTruthy();
    first.unmount();

    const handoffUrl = "https://status.example/deploy/42";
    show({
      id: "n_link",
      role: "system",
      parts: [
        { type: "text", text: `Botyard passed it on. Juno replied:\n\nSee [deploy 42](${handoffUrl}).` },
        { type: "data-botyard-handoff-result", data: { for: "m1", botId: "b_juno", ok: true } },
      ] as unknown as ChatPart[],
      metadata: { author: { type: "system" }, createdAt: Date.UTC(2026, 10, 25, 10, 42) },
    });
    await userEvent.click(await screen.findByRole("button", { name: "deploy 42" }));
    expect(openSpy).not.toHaveBeenCalled();
    const handoffModal = document.querySelector('[data-streamdown="link-safety-modal"]') as HTMLElement | null;
    expect(handoffModal).toBeTruthy();
    expect(within(handoffModal!).getByText(handoffUrl)).toBeTruthy();
  } finally {
    openSpy.mockRestore();
  }
});

it.each([true, false])("copies only the text parts and reports the clipboard result (success=%s)", async (success) => {
  const write = vi.spyOn(navigator.clipboard, "writeText");
  if (success) write.mockResolvedValue(undefined);
  else write.mockRejectedValue(new Error("Permission denied"));
  try {
    show(botMessage([{ type: "text", text: "One" }, { type: "reasoning", text: "internal" }, { type: "text", text: "Two" }]), { onTogglePin: vi.fn() });
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Atlas's message" }));
    expect(screen.getByRole("menuitem", { name: "Always keep in the bot's memory" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy text" }));
    expect(write).toHaveBeenCalledWith("One\nTwo");
    await screen.findByText(success ? "Text copied." : "Couldn’t copy the text.");
  } finally {
    write.mockRestore();
  }
});
