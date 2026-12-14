import { fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SwipeList, SwipeRow, type SwipeAction } from "./SwipeRow.tsx";

/** Phone width unless `wide`; never reduced motion. */
function stubMedia(wide = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width: 900px") ? wide : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

let clock = 0;
beforeEach(() => {
  stubMedia();
  clock = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  // A 390 px phone row: open at 168, snap past 67, full swipe past 234.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(390);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup({ manage = true } = {}) {
  const onArchive = vi.fn();
  const onDelete = vi.fn();
  const onOpenA = vi.fn();
  const onOpenB = vi.fn();
  const actions = (): SwipeAction[] =>
    manage
      ? [
          { key: "delete", label: "Delete", tone: "delete", onSelect: onDelete },
          { key: "archive", label: "Archive", tone: "archive", onSelect: onArchive },
        ]
      : [];
  render(
    <SwipeList>
      <SwipeRow id="a" actions={actions()}>
        <button type="button" onClick={onOpenA}>
          Atlas
        </button>
      </SwipeRow>
      <SwipeRow id="b" actions={actions()}>
        <button type="button" onClick={onOpenB}>
          Pike
        </button>
      </SwipeRow>
    </SwipeList>,
  );
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-swipe-row="${id}"]`)!;
  const fg = (name: string) => screen.getByRole("button", { name }).parentElement!;
  return { onArchive, onDelete, onOpenA, onOpenB, row, fg };
}

/** Drags from x=300 by each `dx` in turn, `ms` apart, then lifts. */
function swipe(el: HTMLElement, steps: number[], { ms = 50, startX = 300, dy = 0, lift = true } = {}) {
  fireEvent.pointerDown(el, { clientX: startX, clientY: 100, pointerId: 1, pointerType: "touch" });
  for (const dx of steps) {
    clock += ms;
    fireEvent.pointerMove(el, { clientX: startX + dx, clientY: 100 + dy, pointerId: 1, pointerType: "touch" });
  }
  if (lift) fireEvent.pointerUp(el, { clientX: startX + (steps.at(-1) ?? 0), clientY: 100, pointerId: 1, pointerType: "touch" });
}

const state = (el: HTMLElement) => el.getAttribute("data-swipe-state");
const translate = (fg: HTMLElement) => Number(/translateX\((-?[\d.]+)px\)/.exec(fg.style.transform)?.[1] ?? 0);

describe("SwipeRow", () => {
  it("springs back when let go before 40% of the open width", () => {
    const { row, fg } = setup();
    // 20 px per 200 ms is 0.1 px/ms: not a flick.
    swipe(fg("Atlas"), [-20, -40, -60], { ms: 200 });
    expect(state(row("a"))).toBe("closed");
  });

  it("snaps open past 40% of the open width, and its actions become reachable", () => {
    const { row, fg } = setup();
    const actions = row("a").querySelector("[data-swipe-actions]")!;
    expect(actions.getAttribute("aria-hidden")).toBe("true");
    // Slowly (0.1 px/ms) to 70 px: past the 67 px line.
    swipe(fg("Atlas"), [-20, -50, -70], { ms: 200 });
    expect(state(row("a"))).toBe("open");
    expect(translate(fg("Atlas"))).toBe(-168);
    expect(actions.getAttribute("aria-hidden")).toBe("false");
  });

  it("snaps open on a flick faster than 0.3 px/ms even when short", () => {
    const { row, fg } = setup();
    swipe(fg("Atlas"), [-10, -40], { ms: 5 });
    expect(state(row("a"))).toBe("open");
  });

  it("does not follow the finger until it has moved 8 px", () => {
    const { fg } = setup();
    swipe(fg("Atlas"), [-7], { lift: false });
    expect(translate(fg("Atlas"))).toBe(0);
    clock += 50;
    fireEvent.pointerMove(fg("Atlas"), { clientX: 280, clientY: 100, pointerId: 1, pointerType: "touch" });
    expect(translate(fg("Atlas"))).toBe(-20);
  });

  it("lets the list scroll when the movement is mostly vertical, and closes an open row", () => {
    const { row, fg } = setup();
    swipe(fg("Atlas"), [-30, -80]);
    expect(state(row("a"))).toBe("open");
    // 10 sideways, 20 down: not 1.5x as far sideways.
    swipe(fg("Atlas"), [-10], { dy: 20 });
    expect(state(row("a"))).toBe("closed");
  });

  it("leaves swipes that start within 24 px of the left edge to the system", () => {
    const { fg } = setup();
    swipe(fg("Atlas"), [-10, -60], { startX: 20, lift: false });
    expect(translate(fg("Atlas"))).toBe(0);
  });

  it("past 60% of the row the primary action fills it, ticks, and runs on release", () => {
    const vibrate = vi.fn();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
    const { row, fg, onArchive, onDelete } = setup();
    swipe(fg("Atlas"), [-40, -120, -240], { lift: false });
    expect(state(row("a"))).toBe("full");
    expect(vibrate).toHaveBeenCalledTimes(1);
    // Back under the line ticks again; over it once more.
    clock += 50;
    fireEvent.pointerMove(fg("Atlas"), { clientX: 100, clientY: 100, pointerId: 1, pointerType: "touch" });
    expect(vibrate).toHaveBeenCalledTimes(2);
    clock += 50;
    fireEvent.pointerMove(fg("Atlas"), { clientX: 40, clientY: 100, pointerId: 1, pointerType: "touch" });
    expect(vibrate).toHaveBeenCalledTimes(3);
    fireEvent.pointerUp(fg("Atlas"), { clientX: 40, clientY: 100, pointerId: 1, pointerType: "touch" });
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onDelete).not.toHaveBeenCalled();
    expect(state(row("a"))).toBe("closed");
    Reflect.deleteProperty(navigator, "vibrate");
  });

  it("rubber-bands a row without actions up to 28 px and never opens it", () => {
    const { row, fg } = setup({ manage: false });
    expect(row("a").querySelector("[data-swipe-actions]")).toBeNull();
    swipe(fg("Atlas"), [-40, -200, -300], { lift: false });
    const x = translate(fg("Atlas"));
    expect(x).toBeLessThan(0);
    expect(x).toBeGreaterThanOrEqual(-28);
    fireEvent.pointerUp(fg("Atlas"), { clientX: 0, clientY: 100, pointerId: 1, pointerType: "touch" });
    expect(state(row("a"))).toBe("closed");
  });

  it("keeps one row open at a time; a tap closes it instead of following the row", () => {
    const { row, fg, onOpenA, onOpenB } = setup();
    swipe(fg("Atlas"), [-30, -100]);
    expect(state(row("a"))).toBe("open");
    swipe(fg("Pike"), [-30, -100]);
    expect(state(row("a"))).toBe("closed");
    expect(state(row("b"))).toBe("open");

    // Tapping the open row closes it.
    fireEvent.pointerDown(fg("Pike"), { clientX: 200, clientY: 100, pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(fg("Pike"), { clientX: 200, clientY: 100, pointerId: 1, pointerType: "touch" });
    fireEvent.click(screen.getByRole("button", { name: "Pike" }));
    expect(onOpenB).not.toHaveBeenCalled();
    expect(state(row("b"))).toBe("closed");

    // Tapping another row while one is open only closes the open one.
    swipe(fg("Pike"), [-30, -100]);
    fireEvent.pointerDown(fg("Atlas"), { clientX: 200, clientY: 100, pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(fg("Atlas"), { clientX: 200, clientY: 100, pointerId: 1, pointerType: "touch" });
    fireEvent.click(screen.getByRole("button", { name: "Atlas" }));
    expect(onOpenA).not.toHaveBeenCalled();
    expect(state(row("b"))).toBe("closed");

    // And with nothing open, a tap goes through.
    fireEvent.pointerDown(fg("Atlas"), { clientX: 200, clientY: 100, pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(fg("Atlas"), { clientX: 200, clientY: 100, pointerId: 1, pointerType: "touch" });
    fireEvent.click(screen.getByRole("button", { name: "Atlas" }));
    expect(onOpenA).toHaveBeenCalledTimes(1);
  });

  it("an action button behind an open row runs it and closes the row", () => {
    const { row, fg, onDelete } = setup();
    swipe(fg("Atlas"), [-30, -100]);
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]!);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(state(row("a"))).toBe("closed");
  });

  it("stays open after a mouse drag, whose release also fires a click", () => {
    const { row, fg, onOpenA } = setup();
    const el = fg("Atlas");
    const mouse = (clientX: number) => ({ pointerId: 1, pointerType: "mouse", button: 0, clientX, clientY: 100 });
    fireEvent.pointerDown(el, mouse(300));
    for (const x of [280, 220, 200]) {
      clock += 200;
      fireEvent.pointerMove(el, mouse(x));
    }
    fireEvent.pointerUp(el, mouse(200));
    fireEvent.click(screen.getByRole("button", { name: "Atlas" }));
    expect(state(row("a"))).toBe("open");
    expect(onOpenA).not.toHaveBeenCalled();
  });

  it("ignores a second finger until the first lifts", () => {
    const { row, fg, onArchive } = setup();
    const el = fg("Atlas");
    const touch = (pointerId: number, clientX: number) => ({ pointerId, pointerType: "touch", clientX, clientY: 100 });
    fireEvent.pointerDown(el, touch(1, 300));
    clock += 200;
    fireEvent.pointerMove(el, touch(1, 280));
    // A second finger lands far to the left and moves further: neither its start nor its moves count.
    fireEvent.pointerDown(el, touch(2, 60));
    clock += 200;
    fireEvent.pointerMove(el, touch(2, 30));
    expect(translate(el)).toBe(-20);
    fireEvent.pointerUp(el, touch(2, 30));
    expect(state(row("a"))).toBe("dragging");
    // The first finger's lift decides: a short slow drag springs back, nothing is archived.
    fireEvent.pointerUp(el, touch(1, 280));
    expect(state(row("a"))).toBe("closed");
    expect(onArchive).not.toHaveBeenCalled();
    // And a new gesture is accepted afterwards.
    swipe(el, [-30, -100]);
    expect(state(row("a"))).toBe("open");
  });

  it("forgets a finger that lifted outside the row", () => {
    const { row, fg } = setup();
    const el = fg("Atlas");
    fireEvent.pointerDown(el, { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 100 });
    fireEvent.pointerUp(window, { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 400 });
    fireEvent.pointerDown(el, { pointerId: 8, pointerType: "touch", clientX: 300, clientY: 100 });
    for (const x of [270, 200]) {
      clock += 50;
      fireEvent.pointerMove(el, { pointerId: 8, pointerType: "touch", clientX: x, clientY: 100 });
    }
    fireEvent.pointerUp(el, { pointerId: 8, pointerType: "touch", clientX: 200, clientY: 100 });
    expect(state(row("a"))).toBe("open");
  });

  it("does nothing on wide screens", () => {
    stubMedia(true);
    const { fg } = setup();
    expect(document.querySelector("[data-swipe-row]")).toBeNull();
    swipe(fg("Atlas"), [-40, -200]);
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });

  it("follows the finger without re-rendering on every move, sliding its actions with transforms", () => {
    let commits = 0;
    render(
      <Profiler id="rows" onRender={() => void commits++}>
        <SwipeList>
          <SwipeRow id="a" actions={[
            { key: "delete", label: "Delete", tone: "delete", onSelect: () => {} },
            { key: "archive", label: "Archive", tone: "archive", onSelect: () => {} },
          ]}>
            <button type="button">Atlas</button>
          </SwipeRow>
        </SwipeList>
      </Profiler>,
    );
    const el = screen.getByRole("button", { name: "Atlas" }).parentElement!;
    fireEvent.pointerDown(el, { clientX: 300, clientY: 100, pointerId: 1, pointerType: "touch" });
    commits = 0;
    for (let dx = 10; dx <= 150; dx += 7) {
      clock += 16;
      fireEvent.pointerMove(el, { clientX: 300 - dx, clientY: 100, pointerId: 1, pointerType: "touch" });
    }
    // Once when the drag starts; never per move (21 of them), and no full swipe was crossed.
    expect(commits).toBe(1);
    expect(translate(el)).toBe(-150);
    const [del, archive] = [...document.querySelectorAll<HTMLElement>("[data-swipe-actions] > button")];
    // 150px revealed, shared by two actions: Delete from 150px in from the right edge, Archive from 75px.
    expect(del!.style.transform).toBe("translateX(calc(100% - 150px))");
    expect(archive!.style.transform).toBe("translateX(calc(100% - 75px))");
    expect(del!.style.width).toBe("");
  });

  it("adds one change listener per media query however many rows there are", () => {
    const listeners = new Map<string, number>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => listeners.set(query, (listeners.get(query) ?? 0) + 1),
      removeEventListener: () => listeners.set(query, (listeners.get(query) ?? 0) - 1),
    }));
    const view = render(
      <SwipeList>
        {Array.from({ length: 512 }, (_, i) => (
          <SwipeRow key={i} id={`r${i}`} actions={[]}>
            <span>Row {i}</span>
          </SwipeRow>
        ))}
      </SwipeList>,
    );
    expect([...listeners.values()].reduce((a, b) => a + b, 0)).toBe(2);
    view.unmount();
    expect([...listeners.values()].every((n) => n === 0)).toBe(true);
  });
});
