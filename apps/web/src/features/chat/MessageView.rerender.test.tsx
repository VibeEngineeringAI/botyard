/**
 * A streaming answer redraws only the part that grows: finished tool calls are not formatted again
 * for every chunk, and finishing does not parse the whole text again.
 */
import { act, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { fixtureBots } from "../../dev/fixtures.ts";
import { setHideBotActivity } from "../../lib/botActivity.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { MessageView } from "./MessageView.tsx";
import { resolveAuthor, type ChatMessage, type ChatPart } from "./types.ts";

const counts = vi.hoisted(() => ({ toolCalls: 0, markdown: [] as { mode?: string; isAnimating?: boolean; parseIncompleteMarkdown?: boolean }[] }));

vi.mock("./ToolCall.tsx", async (importOriginal) => {
  const real = await importOriginal<typeof import("./ToolCall.tsx")>();
  return {
    ...real,
    ToolCall: (props: Parameters<typeof real.ToolCall>[0]) => {
      counts.toolCalls++;
      return <real.ToolCall {...props} />;
    },
  };
});

vi.mock("streamdown", async (importOriginal) => {
  const real = await importOriginal<typeof import("streamdown")>();
  return {
    ...real,
    Streamdown: (props: Parameters<typeof real.Streamdown>[0]) => {
      counts.markdown.push({ mode: props.mode, isAnimating: props.isAnimating, parseIncompleteMarkdown: props.parseIncompleteMarkdown });
      return <real.Streamdown {...props} />;
    },
  };
});

const bots = new Map<string, Bot>(fixtureBots.map((b) => [b.id, b]));
afterEach(() => {
  setHideBotActivity(true);
  counts.toolCalls = 0;
  counts.markdown = [];
});

/** The chat stream's snapshot: a new message object with a shallow copy of every part, as @ai-sdk/react makes on each chunk. */
function snapshot(parts: Record<string, unknown>[]): ChatMessage {
  return {
    id: "live", role: "assistant",
    parts: parts.map((p) => ({ ...p })) as unknown as ChatPart[],
    metadata: { botId: "b_atlas", createdAt: Date.UTC(2026, 10, 25, 10, 42) },
  };
}

const ran = { type: "tool-computer_exec", toolCallId: "t1", state: "output-available", input: { command: "ls" }, output: { stdout: "a.txt", stderr: "", exitCode: 0, timedOut: false, truncated: false } };

/** Renders what `show` is given, inside the app's providers; `show` swaps it like a parent re-rendering. */
async function host(first: { message: ChatMessage; streaming?: boolean }) {
  let show: (next: { message: ChatMessage; streaming?: boolean }) => void = () => {};
  function Host() {
    const [props, set] = useState(first);
    show = set;
    return <MessageView message={props.message} author={resolveAuthor(props.message, bots, "b_atlas")} bots={bots} conversationId="c1" streaming={props.streaming} />;
  }
  const view = renderWithProviders(<Host />);
  await screen.findByRole("article");
  return { ...view, show: (next: { message: ChatMessage; streaming?: boolean }) => act(() => show(next)) };
}

describe("a streaming answer", () => {
  it("keeps the same companion through streaming and stops its animation when the answer ends", async () => {
    const message = snapshot([{ type: "text", text: "Hello" }]);
    const { show, container } = await host({ message, streaming: true });
    const buddy = container.querySelector('[data-mood="working"]');
    expect(buddy?.getAttribute("aria-hidden")).toBe("true");
    show({ message, streaming: false });
    expect(container.querySelector('[data-mood="idle"]')).toBe(buddy);
  });

  it("does not redraw a finished tool call for each chunk of the text after it", async () => {
    setHideBotActivity(false);
    const intro = { type: "text", text: "Let me look." };
    const chunk = (text: string) => ({ message: snapshot([intro, ran, { type: "text", text }]), streaming: true });
    const { show } = await host(chunk("There"));
    expect(counts.toolCalls).toBeGreaterThan(0);
    counts.toolCalls = 0;
    let text = "There";
    for (let i = 0; i < 20; i++) {
      text += ` is file ${i}`;
      show(chunk(text));
    }
    expect(screen.getByText(/is file 19/)).toBeTruthy();
    expect(counts.toolCalls).toBe(0);
  });

  it("still redraws a part the stream changed in place before handing over a copy", async () => {
    setHideBotActivity(false);
    // The stream's first message is its own working object, whose parts it then changes in place.
    const working = [{ type: "text", text: "Checking" }, { type: "tool-computer_exec", toolCallId: "t2", state: "input-available", input: { command: "ls" } }] as Record<string, unknown>[];
    const first: ChatMessage = { id: "live", role: "assistant", parts: working as unknown as ChatPart[], metadata: { botId: "b_atlas" } };
    const { show } = await host({ message: first, streaming: true });
    counts.toolCalls = 0;
    working[0]!.text = "Checking the files";
    Object.assign(working[1]!, { state: "output-available", output: { stdout: "notes.md", stderr: "", exitCode: 0, timedOut: false, truncated: false } });
    show({ message: snapshot(working), streaming: true });
    expect(screen.getByText("Checking the files")).toBeTruthy();
    // The finished call is drawn again with its result.
    expect(counts.toolCalls).toBeGreaterThan(0);
  });

  it("finishes in the mode it streamed in, drawing the same thing as a stored answer", async () => {
    const markdown = "# Plan\n\n- one **bold**\n- two\n\n```ts\nconst x = 1;\n```\n\nSee [the docs][1].\n\n[1]: https://example.com\n\n| a | b |\n|---|---|\n| 1 | 2 |";
    const message = (streaming: boolean) => snapshot([{ type: "text", text: markdown, state: streaming ? "streaming" : "done" }]);
    const live = await host({ message: message(true), streaming: true });
    live.show({ message: message(false), streaming: false });
    expect(counts.markdown.at(-1)).toEqual({ mode: "streaming", isAnimating: false, parseIncompleteMarkdown: false });
    const finished = normalized(live.container);
    live.unmount();

    counts.markdown = [];
    const stored = await host({ message: message(false) });
    expect(counts.markdown.at(-1)).toMatchObject({ mode: "static" });
    expect(finished).toBe(normalized(stored.container));
    expect(screen.getByText("the docs")).toBeTruthy();
  });
});

/**
 * The markup with whitespace-only text between elements removed: a static parse puts a newline
 * between top-level blocks, a block-by-block one does not, and in the markdown container
 * (`white-space: normal`) such whitespace draws nothing.
 */
function normalized(el: Element): string {
  const copy = el.cloneNode(true) as Element;
  const walk = (node: Node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE && !child.textContent!.trim() && child.parentElement?.closest("pre, code") == null) child.remove();
      else walk(child);
    }
  };
  walk(copy);
  return copy.innerHTML;
}
