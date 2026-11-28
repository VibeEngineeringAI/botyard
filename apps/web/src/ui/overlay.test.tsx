import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "./controls.tsx";
import { Dialog, fitWithin } from "./overlay.tsx";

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
