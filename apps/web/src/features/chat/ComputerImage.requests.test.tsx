import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { clearComputerImages } from "./ComputerImage.tsx";
import { ToolCall } from "./ToolCall.tsx";
import { toToolView } from "./tools.ts";

/**
 * Counts real fetches for a chat with 12 inline images where only the first two
 * are on screen, then leaves the chat and comes straight back.
 */
const ids = Array.from({ length: 12 }, (_, i) => `img_01k0000000000000000000000${"0123456789ab"[i]}`);
const views = ids.map((imageId, i) => toToolView({
  type: "dynamic-tool", toolCallId: `call${i}`, toolName: "computer_show_image", state: "output-available",
  input: { path: `p${i}.png` }, output: { imageId, alt: `Plot ${i}` },
})!);
const ctx = { conversationId: "c_many", bots: new Map() };
const ONSCREEN = 2;

/** On screen: the first two images, picked by their text so the order of observe() calls does not matter. */
const onScreen = (el: Element) => ["Plot 0: ", "Plot 1: "].some((t) => el.textContent?.includes(t));

class FakeObserver {
  readonly cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
  observe(el: Element) {
    if (onScreen(el))
      queueMicrotask(() => this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as never));
  }
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${Math.random()}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  clearComputerImages();
  resetFetch();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const chat = () => <>{views.map((v, i) => <ToolCall key={i} view={v} ctx={ctx} />)}</>;

it("fetches only on-screen images, and none again on an immediate return to the chat", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new Blob([new Uint8Array(1000)]), { headers: { "content-type": "image/png" } }));
  setFetch(fetch);
  const first = renderWithProviders(chat());
  await waitFor(() => expect(screen.getAllByRole("img").length).toBeGreaterThanOrEqual(ONSCREEN));
  await act(async () => {});
  const onOpen = fetch.mock.calls.length;
  first.unmount();
  renderWithProviders(chat());
  await waitFor(() => expect(screen.getAllByRole("img").length).toBeGreaterThanOrEqual(ONSCREEN));
  await act(async () => {});
  const onReturn = fetch.mock.calls.length - onOpen;
  console.info(`[requests] open: ${onOpen}/${ids.length}, immediate return: ${onReturn}`);
  expect(onOpen).toBe(ONSCREEN);
  expect(onReturn).toBe(0);
});
