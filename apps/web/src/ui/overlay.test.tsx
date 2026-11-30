import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "./controls.tsx";
import { Dialog, Menu, fitWithin, placePopover } from "./overlay.tsx";

it("submits a dialog form with Enter in a field, and not from other buttons", async () => {
  const onSubmit = vi.fn();
  const other = vi.fn();
  render(
    <Dialog open onClose={vi.fn()} title="Name it" onSubmit={onSubmit} footer={<Button type="submit">Create</Button>}>
      <label>
        Name <input />
      </label>
      <Button onClick={other}>Pick</Button>
    </Dialog>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Pick" }));
  expect(other).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Launch{Enter}");
  expect(onSubmit).toHaveBeenCalledOnce();
});

describe("keeping a menu on screen", () => {
  const phone = { left: 0, top: 0, right: 390, bottom: 844 };
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height });

  it("moves a menu that would run off the left edge back in", () => {
    // A trigger 100px from the left, with a 230px menu aligned to its right edge: it would start at -98.
    const trigger = box(100, 140, 32, 32);
    const menu = box(132 - 230, 176, 230, 44);
    expect(fitWithin(menu, trigger, phone)).toEqual({ shiftX: 106, above: false });
  });

  it("moves a menu that would run off the right edge back in, and leaves one that fits alone", () => {
    const trigger = box(340, 140, 32, 32);
    expect(fitWithin(box(340, 176, 200, 44), trigger, phone)).toEqual({ shiftX: -158, above: false });
    expect(fitWithin(box(172, 176, 200, 44), trigger, phone)).toEqual({ shiftX: 0, above: false });
  });

  it("starts at the left edge when the menu is wider than the screen", () => {
    expect(fitWithin(box(-40, 176, 420, 44), box(100, 140, 32, 32), phone).shiftX).toBe(48);
  });

  it("opens above the trigger when there is no room below but there is above", () => {
    const low = box(300, 790, 32, 32);
    expect(fitWithin(box(132, 826, 200, 90), low, phone).above).toBe(true);
    // Not when it would not fit above either.
    const cramped = { left: 0, top: 760, right: 390, bottom: 844 };
    expect(fitWithin(box(132, 826, 200, 90), low, cramped).above).toBe(false);
  });

  it("respects the edges of a scrolling area, not just the screen", () => {
    // A thread column that starts 344px in (beside a chat list): the menu must not slide under the list.
    const column = { left: 344, top: 56, right: 1120, bottom: 720 };
    expect(fitWithin(box(300, 176, 230, 44), box(498, 140, 32, 32), column).shiftX).toBe(52);
  });
});

describe("placing a menu in the viewport", () => {
  const laptop = { left: 0, top: 0, right: 1440, bottom: 900 };
  const phone = { left: 0, top: 0, right: 390, bottom: 844 };
  const size = { width: 200, height: 180 };
  const trigger = (left: number, top: number) => ({ left, top, right: left + 32, bottom: top + 32 });

  it("opens below the trigger, aligned to the chosen edge", () => {
    expect(placePopover(size, trigger(1000, 300), laptop, "end")).toEqual({ left: 832, top: 336 });
    expect(placePopover(size, trigger(1000, 300), laptop, "start")).toEqual({ left: 1000, top: 336 });
  });

  it("stays on a phone screen sideways", () => {
    expect(placePopover(size, trigger(40, 300), phone, "end").left).toBe(8);
    expect(placePopover(size, trigger(360, 300), phone, "start").left).toBe(390 - 8 - 200);
  });

  it("opens above a trigger near the bottom", () => {
    expect(placePopover(size, trigger(300, 780), phone, "end")).toEqual({ left: 132, top: 780 - 4 - 180 });
  });

  it("scrolls on the roomier side when it fits neither above nor below", () => {
    const tall = { width: 200, height: 700 };
    expect(placePopover(tall, trigger(300, 200), phone, "end")).toEqual({ left: 132, top: 236, maxHeight: 844 - 8 - 236 });
    expect(placePopover(tall, trigger(300, 560), phone, "end")).toEqual({ left: 132, top: 8, maxHeight: 560 - 4 - 8 });
  });
});

describe("Menu", () => {
  function setup(onSelect = vi.fn()) {
    render(
      <div>
        <button type="button">Elsewhere</button>
        <div data-testid="clip" style={{ overflowX: "hidden", overflowY: "hidden" }}>
          <Menu
            trigger={<button type="button">Actions</button>}
            items={[
              { label: "Edit", onSelect },
              { label: "Archive", onSelect: vi.fn(), disabled: true },
              { label: "Copy", onSelect: vi.fn() },
              { label: "Remove", onSelect: vi.fn(), danger: true, separatorBefore: true },
            ]}
          />
        </div>
      </div>,
    );
    return screen.getByRole("button", { name: "Actions" });
  }

  it("opens as a fixed-position popover with focus on the first item, and Escape returns focus to the trigger", async () => {
    const trigger = setup();
    await userEvent.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu.getAttribute("popover")).toBe("manual");
    expect(menu.className).toContain("fixed");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(menu.id);
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Edit" }));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy" }));
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Remove" }));
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Edit" }));
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Remove" }));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps Escape from reaching anything around it", async () => {
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    try {
      await userEvent.click(setup());
      await userEvent.keyboard("{Escape}");
      expect(outer).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", outer);
    }
  });

  it("selects with Enter, closes and refocuses the trigger", async () => {
    const onSelect = vi.fn();
    const trigger = setup(onSelect);
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Edit" }));
    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("still closes with Escape when every item is disabled", async () => {
    render(<Menu trigger={<button type="button">Actions</button>} items={[{ label: "Stop", onSelect: vi.fn(), disabled: true }]} />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    await userEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole("menu"));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on a press outside without pulling focus back", async () => {
    await userEvent.click(setup());
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Elsewhere" }));
  });

  it("follows its trigger when something scrolls, and closes once the trigger is scrolled out of sight", async () => {
    const trigger = setup();
    const clip = screen.getByTestId("clip");
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    let triggerTop = 300;
    const spies = [
      vi.spyOn(clip, "getBoundingClientRect").mockImplementation(() => rect(0, 100, 800, 400)),
      vi.spyOn(trigger.parentElement!, "getBoundingClientRect").mockImplementation(() => rect(500, triggerTop, 32, 32)),
    ];
    try {
      await userEvent.click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe(`${300 + 32 + 4}px`);
      triggerTop = 250;
      clip.dispatchEvent(new Event("scroll"));
      expect(menu.style.top).toBe(`${250 + 32 + 4}px`);
      triggerTop = 40; // Above the clipping area's top edge (100).
      act(() => clip.dispatchEvent(new Event("scroll")));
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

it("gives focus back to the opener when a dialog that mounts per opening is removed", async () => {
  function Opener() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>Open</Button>
        {open && (
          <Dialog open onClose={() => setOpen(false)} title="Per opening" footer={<Button onClick={() => setOpen(false)}>Cancel</Button>}>
            <input aria-label="Field" autoFocus />
          </Dialog>
        )}
      </>
    );
  }
  render(<Opener />);
  const opener = screen.getByRole("button", { name: "Open" });
  await userEvent.click(opener);
  await userEvent.click(screen.getByRole("textbox", { name: "Field" }));
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it("#49 review: a dialog closed earlier does not take focus when it is later removed", async () => {
  function Page({ show }: { show: boolean }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>Open</Button>
        {show && (
          <Dialog open={open} onClose={() => setOpen(false)} title="Kept mounted" footer={<Button onClick={() => setOpen(false)}>Cancel</Button>}>
            <p>Body</p>
          </Dialog>
        )}
      </>
    );
  }
  const { rerender } = render(<Page show />);
  const opener = screen.getByRole("button", { name: "Open" });
  await userEvent.click(opener);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  (document.activeElement as HTMLElement | null)?.blur();
  expect(document.activeElement).toBe(document.body);
  rerender(<Page show={false} />);
  expect(document.activeElement).toBe(document.body);
});
