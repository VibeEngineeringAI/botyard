import { Fragment } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadScroller } from "./Thread.tsx";
import type { ChatMessage } from "./types.ts";

// happy-dom does no layout, so these tests give the column a simple one: rows are stacked
// at the height in their data-h attribute and the scroller shows VIEWPORT pixels of them.
const VIEWPORT = 300;
const scrollTops = new WeakMap<Element, number>();

function columnOf(scroller: Element) {
  return scroller.firstElementChild as HTMLElement;
}
/** A `display: contents` wrapper, as ThreadPage puts around each message: no box of its own. */
function isContents(el: Element) {
  return el.classList.contains("contents");
}
function heightOf(el: Element): number {
  if (el.tagName === "DIALOG" && !(el as HTMLDialogElement).open) return 0;
  if (isContents(el)) return [...el.children].reduce((sum, child) => sum + heightOf(child), 0);
  // The scroller's own wrappers (around the header or a notice) take their content's height.
  return Number((el as HTMLElement).dataset.h ?? (el.firstElementChild as HTMLElement | null)?.dataset.h ?? 40);
}
function contentHeight(scroller: Element) {
  return [...columnOf(scroller).children].reduce((sum, row) => sum + heightOf(row), 0);
}
function isScroller(el: Element) {
  return el.classList.contains("overflow-y-auto");
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return isScroller(this) ? contentHeight(this) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return isScroller(this) ? VIEWPORT : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (this: HTMLElement) {
    // Browsers clamp the position when content shrinks under it.
    const stored = scrollTops.get(this) ?? 0;
    return isScroller(this) ? Math.max(0, Math.min(stored, contentHeight(this) - VIEWPORT)) : stored;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (this: HTMLElement, v: number) {
    if (isScroller(this)) scrollTops.set(this, Math.max(0, Math.min(v, contentHeight(this) - VIEWPORT)));
  });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, opts?: ScrollToOptions | number) {
    if (typeof opts === "object" && opts.top !== undefined) this.scrollTop = opts.top;
  });
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    const hidden = (this.tagName === "DIALOG" && !(this as HTMLDialogElement).open) || isContents(this);
    return (hidden ? [] : [this.getBoundingClientRect()]) as unknown as DOMRectList;
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    // A row of the column, or the content of a `display: contents` row.
    const wrapper = this.parentElement && isContents(this.parentElement) ? this.parentElement : null;
    const row = wrapper ?? this;
    const scroller = row.parentElement?.parentElement;
    // A closed dialog or a contents wrapper has no box at all, so it reports an all-zero rect wherever it sits.
    if (!scroller || !isScroller(scroller) || isContents(this) || heightOf(this) === 0) return new DOMRect(0, 0, 0, 0);
    let top = -(scrollTops.get(scroller) ?? 0);
    for (const other of columnOf(scroller).children) {
      if (other === row) break;
      top += heightOf(other);
    }
    for (const sibling of wrapper?.children ?? []) {
      if (sibling === this) break;
      top += heightOf(sibling);
    }
    return new DOMRect(0, top, 800, heightOf(this));
  });
});
afterEach(() => vi.restoreAllMocks());

type Props = {
  older?: number; rows?: number; tail?: number; live?: ChatMessage; loading?: boolean; hasOlder?: boolean; onLoadOlder?: () => void;
  /** Row heights to override, by id. */
  heights?: Record<number, number>;
  /** A closed checkpoint drawer (a <dialog>) after this row, as ThreadPage renders one. */
  dialogAfter?: number;
  /** Rows whose key changes, as a pending message does when it is stored. */
  rekey?: number[];
  /** Wrap each reply in a `display: contents` marker, as ThreadPage does for focus handoff. */
  wrap?: boolean;
  /** The 220px "Couldn't load earlier messages" notice ThreadPage shows when a page failed. */
  notice?: boolean;
};
function view({ older = 0, rows = 20, tail = 100, live, loading = false, hasOlder = true, onLoadOlder = () => {}, heights = {}, dialogAfter, rekey = [], wrap = false, notice = false }: Props) {
  const ids = [...Array.from({ length: older }, (_, i) => i - older), ...Array.from({ length: rows }, (_, i) => i)];
  const failed = notice ? (
    <div role="alert" data-h={220}>
      Couldn't load earlier messages <button type="button">Try again</button>
    </div>
  ) : undefined;
  return (
    <ThreadScroller contentKey={ids.length} liveMessage={live} hasOlder={hasOlder} loadingOlder={loading} onLoadOlder={onLoadOlder} notice={failed}>
      {ids.map((id, i) => {
        const reply = (
          <article aria-label={`Reply ${id}`} data-h={heights[id] ?? (i === ids.length - 1 ? tail : 100)}>
            Reply {id}
          </article>
        );
        return (
          <Fragment key={rekey.includes(id) ? `stored-${id}` : id}>
            {wrap ? <div className="contents" data-message-id={id}>{reply}</div> : reply}
            {id === dialogAfter && <dialog aria-label="Checkpoints" />}
          </Fragment>
        );
      })}
    </ThreadScroller>
  );
}
const live = (text: string): ChatMessage => ({ id: "live", role: "assistant", parts: [{ type: "text", text }] });
const scroller = () => document.querySelector(".overflow-y-auto") as HTMLElement;
const topOf = (name: string) => screen.getByRole("article", { name }).getBoundingClientRect().top;
/** The user scrolls; the scroll event is delivered only when `deliver` is set, as browsers do a frame later. */
function userScroll(to: number, deliver = true) {
  scroller().scrollTop = to;
  if (deliver) fireEvent.scroll(scroller());
}

it("keeps the reader's row in place when a stream update lands while an older page is loading", () => {
  const { rerender } = render(view({}));
  expect(scroller().scrollTop).toBe(contentHeight(scroller()) - VIEWPORT);
  userScroll(0);
  const before = topOf("Reply 0");
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  rerender(view({ loading: true }));
  rerender(view({ loading: true, live: live("streaming"), tail: 667 }));
  expect(topOf("Reply 0")).toBe(before);
  rerender(view({ older: 50, live: live("streaming"), tail: 667 }));
  expect(topOf("Reply 0")).toBe(before);
});

it("keeps a scroll the user made while the page was loading, even before its scroll event arrives", () => {
  const { rerender } = render(view({}));
  userScroll(0);
  const before = topOf("Reply 0");
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  rerender(view({ loading: true }));
  userScroll(160, false);
  rerender(view({ older: 50 }));
  expect(topOf("Reply 0")).toBe(before - 160);
});

it("follows a streaming answer at the bottom, and stops following once the user scrolls up", () => {
  const { rerender } = render(view({ hasOlder: false }));
  rerender(view({ hasOlder: false, live: live("a"), tail: 400 }));
  const max = () => contentHeight(scroller()) - VIEWPORT;
  expect(scroller().scrollTop).toBe(max());
  // The wheel moved the view up but the next chunk commits before the scroll event.
  userScroll(max() - 300, false);
  const reading = topOf("Reply 15");
  rerender(view({ hasOlder: false, live: live("ab"), tail: 900 }));
  expect(topOf("Reply 15")).toBe(reading);
  expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
});

it("stays at the bottom when the content under it shrinks", () => {
  const { rerender } = render(view({ hasOlder: false, tail: 900 }));
  rerender(view({ hasOlder: false, tail: 100, live: live("done") }));
  rerender(view({ hasOlder: false, tail: 500, live: live("more") }));
  expect(scroller().scrollTop).toBe(contentHeight(scroller()) - VIEWPORT);
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
});

it("keeps keyboard focus while loading and hands it to the reading position after the last page", () => {
  const onLoadOlder = vi.fn();
  const { rerender } = render(view({ onLoadOlder }));
  userScroll(0);
  const button = screen.getByRole("button", { name: "Load earlier messages" });
  act(() => button.focus());
  fireEvent.click(button);
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  rerender(view({ loading: true, onLoadOlder }));
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute("aria-busy")).toBe("true");
  // A second press while busy does not request the page twice.
  fireEvent.click(button);
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  const before = topOf("Reply 0");
  rerender(view({ older: 50, hasOlder: false, onLoadOlder }));
  expect(topOf("Reply 0")).toBe(before);
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "Reply 0" }));
});

it("ignores rows without a box, such as a closed drawer, when choosing the reading row", () => {
  // The drawer sits where the binary search probes first, below the row being read.
  const props = { hasOlder: false, dialogAfter: 4 } as const;
  const { rerender } = render(view(props));
  userScroll(250);
  const before = topOf("Reply 2");
  // A reply between the reader and the drawer grows.
  rerender(view({ ...props, live: live("grown"), heights: { 3: 600 } }));
  expect(topOf("Reply 2")).toBe(before);
});

it("holds the position when the row it was anchored to is replaced in the same commit", () => {
  const { rerender } = render(view({}));
  userScroll(0);
  const before = topOf("Reply 1");
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  rerender(view({ older: 50, rekey: [0] }));
  expect(topOf("Reply 1")).toBe(before);
});

it("corrects for media resizing above the reader without a new content key", () => {
  let observed: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  try {
    const { rerender } = render(view({ hasOlder: false }));
    userScroll(500);
    const before = topOf("Reply 8");
    // An image in an earlier reply finishes loading: React does not re-render, the layout grows.
    rerender(view({ hasOlder: false, heights: { 2: 420 } }));
    act(() => observed!());
    expect(topOf("Reply 8")).toBe(before);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("corrects an image that decodes above the reader when the scroll event arrives before the resize callback", () => {
  let observed: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  try {
    const { rerender } = render(view({ hasOlder: false }));
    userScroll(500);
    // The wheel moves the view; before its scroll event is delivered, an image above decodes 315px taller.
    userScroll(700, false);
    const reading = topOf("Reply 8");
    rerender(view({ hasOlder: false, heights: { 2: 415 } }));
    fireEvent.scroll(scroller());
    expect(topOf("Reply 8")).toBe(reading);
    act(() => observed!());
    expect(topOf("Reply 8")).toBe(reading);
    // A later wheel with no layout change still moves freely.
    userScroll(scroller().scrollTop + 200);
    expect(topOf("Reply 8")).toBe(reading - 200);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("anchors on the message inside a row marker that has no box of its own", () => {
  let observed: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  try {
    const { rerender } = render(view({ hasOlder: false, wrap: true }));
    userScroll(500);
    const before = topOf("Reply 8");
    rerender(view({ hasOlder: false, wrap: true, heights: { 2: 420 } }));
    act(() => observed!());
    expect(topOf("Reply 8")).toBe(before);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("hands focus after the last page to the message inside a row marker", () => {
  const { rerender } = render(view({ wrap: true }));
  userScroll(0);
  const button = screen.getByRole("button", { name: "Load earlier messages" });
  act(() => button.focus());
  fireEvent.click(button);
  rerender(view({ loading: true, wrap: true }));
  const before = topOf("Reply 0");
  rerender(view({ older: 50, hasOlder: false, wrap: true }));
  expect(topOf("Reply 0")).toBe(before);
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "Reply 0" }));
});

it("does not count an image's late growth twice when the older page then arrives", () => {
  let observed: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  try {
    const { rerender } = render(view({}));
    userScroll(500);
    const before = topOf("Reply 8");
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    rerender(view({ loading: true }));
    // An image above the reader decodes while the page is loading: no new content key.
    rerender(view({ loading: true, heights: { 2: 420 } }));
    act(() => observed!());
    expect(topOf("Reply 8")).toBe(before);
    rerender(view({ older: 50, heights: { 2: 420 } }));
    expect(topOf("Reply 8")).toBe(before);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("an older page that fails", () => {
  let observed: (() => void) | undefined;
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps its notice in view under the control, and moves keyboard focus to the notice's retry", () => {
    const { rerender } = render(view({}));
    userScroll(0);
    const button = screen.getByRole("button", { name: "Load earlier messages" });
    act(() => button.focus());
    fireEvent.click(button);
    rerender(view({ loading: true }));
    rerender(view({ notice: true }));
    // The notice's size change reaches the scroller after the commit, as in a browser.
    act(() => observed!());
    const notice = screen.getByRole("alert");
    const top = notice.parentElement!.getBoundingClientRect().top;
    expect(scroller().scrollTop).toBe(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top + 220).toBeLessThanOrEqual(VIEWPORT);
    expect(document.activeElement).toBe(within(notice).getByRole("button", { name: "Try again" }));
  });

  it("holds the reader's place when they moved on and the notice lands above the view", () => {
    const { rerender } = render(view({}));
    userScroll(0);
    fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    rerender(view({ loading: true }));
    userScroll(600);
    const reading = topOf("Reply 8");
    rerender(view({ notice: true }));
    act(() => observed!());
    expect(topOf("Reply 8")).toBe(reading);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("while following the bottom", () => {
  const measured = () => vi.mocked(Element.prototype.getBoundingClientRect).mock.calls.length;

  it("measures no rows for each streamed chunk, and anchors again as soon as the reader scrolls up", () => {
    let observed: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observed = cb; } observe() {} disconnect() {} });
    try {
      const { rerender } = render(view({ hasOlder: false, rows: 200 }));
      const before = measured();
      for (let i = 1; i <= 20; i++) {
        rerender(view({ hasOlder: false, rows: 200, live: live("x".repeat(i)), tail: 100 + i * 20 }));
        act(() => observed!());
        fireEvent.scroll(scroller());
      }
      expect(measured() - before).toBe(0);
      expect(scroller().scrollTop).toBe(contentHeight(scroller()) - VIEWPORT);

      // Scrolling up takes the anchor: an image decoding above the reader then leaves them in place.
      userScroll(scroller().scrollTop - 1000);
      const reading = topOf("Reply 150");
      rerender(view({ hasOlder: false, rows: 200, live: live("done"), tail: 500, heights: { 100: 600 } }));
      expect(topOf("Reply 150")).toBe(reading);
      expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
