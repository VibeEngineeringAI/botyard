/**
 * The composer saves its draft after a pause in typing rather than on every keystroke, and at
 * once when the chat is left, the text is sent, or the page is hidden or closed.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { getApiBaseUrl } from "../../lib/connection.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "../../lib/seeded.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { Composer, DRAFT_SAVE_DELAY_MS } from "./Composer.tsx";

const keyOf = (conversationId: string) => "botyard.chat.draft." + JSON.stringify([getApiBaseUrl(), testAdmin.id, conversationId]);
const box = () => screen.getByLabelText<HTMLTextAreaElement>("Message Atlas");

function chat(conversationId: string, onSend: (m: { text: string }) => void, extra: { mentionable?: Bot[] } = {}) {
  return (
    <ViewerProvider user={testAdmin}>
      <Composer conversationId={conversationId} targetName="Atlas" mentionable={extra.mentionable ?? []} busy={false} onSend={onSend} onStop={() => {}} />
    </ViewerProvider>
  );
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("composer drafts", () => {
  it("writes the draft once after typing pauses, not on every keystroke", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    render(chat("c1", () => {}));
    for (const value of ["h", "he", "hel", "hell", "hello"]) fireEvent.change(box(), { target: { value } });
    expect(setItem).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS));
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(keyOf("c1"))).toBe("hello");
  });

  it("saves at once when the page is hidden or closed", () => {
    render(chat("c1", () => {}));
    fireEvent.change(box(), { target: { value: "before closing" } });
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(sessionStorage.getItem(keyOf("c1"))).toBe("before closing");
    fireEvent.change(box(), { target: { value: "before hiding" } });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    visibility.mockRestore();
    expect(sessionStorage.getItem(keyOf("c1"))).toBe("before hiding");
  });

  it("random typing, sends, unmounts and pagehides never lose the latest draft", async () => {
    const params = simulationParams("BOTYARD_WEB_COMPOSER_DRAFT", { runs: 12, steps: 40 });
    await forEachSeed("BOTYARD_WEB_COMPOSER_DRAFT", params, (_seed, random) => {
      sessionStorage.clear();
      const sent: string[] = [];
      const onSend = (m: { text: string }) => void sent.push(m.text);
      const latest = new Map<string, string>([["c1", ""], ["c2", ""]]);
      let open = pickOne(random, ["c1", "c2"]);
      let view = render(chat(open, onSend));
      const stored = (id: string) => sessionStorage.getItem(keyOf(id)) ?? "";

      for (let step = 0; step < params.steps; step++) {
        const op = pickOne(random, ["type", "type", "type", "erase", "send", "switch", "remount", "pagehide", "wait"] as const);
        const text = latest.get(open)!;
        if (op === "type") {
          const next = text + pickOne(random, ["a", "b", " ", "é", "\n", "@"]).repeat(1 + pickInt(random, 3));
          fireEvent.change(box(), { target: { value: next } });
          latest.set(open, next);
        } else if (op === "erase") {
          const next = text.slice(0, Math.max(0, text.length - 1 - pickInt(random, 4)));
          fireEvent.change(box(), { target: { value: next } });
          latest.set(open, next);
          if (!next) expect(stored(open), "an emptied box forgets its draft at once").toBe("");
        } else if (op === "send") {
          if (!text.trim()) continue;
          fireEvent.click(screen.getByRole("button", { name: "Send" }));
          expect(sent.at(-1)).toBe(text.trim());
          latest.set(open, "");
          expect(stored(open), "a sent message is not kept as a draft").toBe("");
        } else if (op === "switch" || op === "remount") {
          const was = open;
          view.unmount();
          expect(stored(was), "leaving a chat saves its draft").toBe(latest.get(was));
          if (op === "switch") open = was === "c1" ? "c2" : "c1";
          view = render(chat(open, onSend));
          expect(box().value, "coming back restores the draft").toBe(latest.get(open));
        } else if (op === "pagehide") {
          act(() => void window.dispatchEvent(new Event("pagehide")));
          expect(stored(open), "closing the page saves the draft").toBe(latest.get(open));
        } else {
          act(() => vi.advanceTimersByTime(DRAFT_SAVE_DELAY_MS));
          expect(stored(open), "a pause in typing saves the draft").toBe(latest.get(open));
        }
        expect(box().value).toBe(latest.get(open));
      }
      view.unmount();
      for (const [id, text] of latest) expect(stored(id)).toBe(text);
    });
  });
});
