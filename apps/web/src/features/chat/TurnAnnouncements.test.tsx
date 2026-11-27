import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { fixtureBots } from "../../dev/fixtures.ts";
import { TurnAnnouncements } from "./TurnAnnouncements.tsx";
import type { ChatMessage } from "./types.ts";

const bots = new Map(fixtureBots.map((bot) => [bot.id, bot]));
const reply = (id: string, text: string, botId = "b_atlas"): ChatMessage => ({
  role: "assistant", id, parts: [{ type: "text", text }], metadata: { botId },
});
const view = (history: ChatMessage[], live?: ChatMessage, finished = false) =>
  <TurnAnnouncements history={history} live={live} finished={finished} bots={bots} />;

it("keeps tokens silent and announces each finished turn once, including consecutive replies from the same bot", () => {
  const history = [reply("old", "Opened on this reply")];
  const { container, rerender } = render(view(history));
  const region = container.querySelector('[aria-live="polite"]')!;
  const initial = region.firstChild;
  const answer = reply("new", "Hi");
  rerender(view(history, answer));
  rerender(view(history, reply("new", "Hi there")));
  expect(region.firstChild).toBe(initial);
  expect(region.textContent).toBe("");
  rerender(view(history, answer, true));
  expect(region.textContent).toBe("Atlas replied");
  const announcement = region.firstChild;
  rerender(view([reply("older", "Paged in"), ...history, answer]));
  expect(region.firstChild).toBe(announcement);
  rerender(view([...history, answer, reply("another", "Second reply")]));
  expect(region.textContent).toBe("Atlas replied");
  expect(region.firstChild).not.toBe(announcement);
});

it("announces a pending approval once across the live-to-stored handoff and announces the continuation", () => {
  const history: ChatMessage[] = [];
  const m = reply("answer", "May I?", "b_juno");
  const pending: ChatMessage = { ...m, parts: [{ type: "tool-command", toolCallId: "t", state: "approval-requested", input: {}, approval: { id: "a" } }] };
  const { container, rerender } = render(view(history));
  const region = container.querySelector('[aria-live="polite"]')!;
  rerender(view(history, pending));
  expect(region.textContent).toBe("Juno needs your approval");
  const announcement = region.firstChild;
  rerender(view(history, pending, true));
  rerender(view([pending]));
  expect(region.firstChild).toBe(announcement);
  rerender(view([{ ...m, parts: [{ type: "tool-command", toolCallId: "t", state: "approval-responded", input: {}, approval: { id: "a", approved: true } }] }]));
  expect(region.firstChild).toBe(announcement);
  rerender(view([m]));
  expect(region.textContent).toBe("Juno replied");
});
