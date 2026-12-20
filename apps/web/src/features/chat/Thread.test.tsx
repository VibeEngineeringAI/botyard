import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ThreadScroller } from "./Thread.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A scroller whose rows sit at the given offsets, with a ResizeObserver the test fires by hand. */
function setup({ nativeAnchoring = false, hasOlder = false, onLoadOlder = () => {} } = {}) {
  vi.stubGlobal("CSS", { supports: () => nativeAnchoring });
  let resized!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: () => void) { resized = cb; }
    observe() {}
    disconnect() {}
  });
  const ui = (key: number, rows: string[]) => (
    <ThreadScroller contentKey={key} hasOlder={hasOlder} loadingOlder={false} onLoadOlder={onLoadOlder}>
      {rows.map((r) => <div key={r} data-row={r} />)}
    </ThreadScroller>
  );
  const view = render(ui(1, ["a", "b", "c"]));
  const scroller = view.container.querySelector(".overflow-y-auto") as HTMLDivElement;
  // Rows a, b, c are 400px tall; the reader has scrolled 500px down a 600px window, so b is the first row in view.
  const tops: Record<string, number> = { a: 0, b: 400, c: 800 };
  let scrollTop = 0;
  Object.defineProperty(scroller, "scrollTop", { get: () => scrollTop, set: (v: number) => { scrollTop = v; }, configurable: true });
  Object.defineProperty(scroller, "scrollHeight", { get: () => Math.max(...Object.values(tops)) + 400, configurable: true });
  Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600 }) as DOMRect;
  const place = () => {
    // The "Load earlier messages" row sits above everything, scrolled out of view.
    for (const other of scroller.firstElementChild!.children)
      if (!(other as HTMLElement).dataset.row) other.getBoundingClientRect = () => ({ top: -100 - scrollTop, bottom: -60 - scrollTop }) as DOMRect;
    for (const row of scroller.querySelectorAll<HTMLElement>("[data-row]")) {
      row.getBoundingClientRect = () => {
        const top = tops[row.dataset.row!]! - scrollTop;
        return { top, bottom: top + 400 } as DOMRect;
      };
    }
  };
  place();
  const rerender = (key: number, rows: string[]) => {
    view.rerender(ui(key, rows));
    place();
  };
  return { view, scroller, tops, rerender, place, resized: () => act(() => resized()), get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; } };
}

it("keeps the row being read in place when an image above it finishes loading", () => {
  const s = setup();
  s.scrollTop = 500;
  fireEvent.scroll(s.scroller);
  // An image in row a grew by 220px.
  s.tops.b! += 220;
  s.tops.c! += 220;
  s.resized();
  expect(s.scrollTop).toBe(720);
});

it("does nothing extra where the browser already kept the row in place", () => {
  const s = setup();
  s.scrollTop = 500;
  fireEvent.scroll(s.scroller);
  s.tops.b! += 220;
  s.tops.c! += 220;
  s.scrollTop = 720; // native scroll anchoring
  s.resized();
  expect(s.scrollTop).toBe(720);
});

it("still follows the bottom while the reader is there", () => {
  const s = setup();
  s.scrollTop = 600;
  fireEvent.scroll(s.scroller);
  s.tops.c! += 220;
  s.resized();
  expect(s.scrollTop).toBe(s.scroller.scrollHeight);
});

it("leaves the reader's place to browsers that anchor scrolling themselves", () => {
  const s = setup({ nativeAnchoring: true });
  s.scrollTop = 500;
  fireEvent.scroll(s.scroller);
  // An image in the visible part of row b grew. The browser anchors on the text above it and
  // does not scroll; moving row c back up as well would push that image and text out of view.
  s.tops.c! += 220;
  s.resized();
  expect(s.scrollTop).toBe(500);
});

it("anchors on the first row that starts in view, so growth in the row across the top edge is kept too", () => {
  const s = setup();
  s.scrollTop = 500;
  fireEvent.scroll(s.scroller);
  // Row b is across the top edge; an image in its hidden upper part grew, pushing c (and the text) down.
  s.tops.c! += 220;
  s.resized();
  expect(s.scrollTop).toBe(720);
});

it("does not count late growth twice when earlier messages arrive", async () => {
  const s = setup({ hasOlder: true });
  s.scrollTop = 500;
  fireEvent.scroll(s.scroller);
  fireEvent.click(s.view.getByRole("button", { name: "Load earlier messages" }));
  s.tops.b! += 220;
  s.tops.c! += 220;
  s.resized();
  expect(s.scrollTop).toBe(720);
  // 1000px of older messages arrive above.
  for (const r of ["a", "b", "c"]) s.tops[r]! += 1000;
  s.tops.z = 0;
  act(() => s.rerender(2, ["z", "a", "b", "c"]));
  expect(s.scrollTop).toBe(1720);
});
