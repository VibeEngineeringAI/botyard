import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UsageChart } from "../features/usage/UsageChart.tsx";
import { handleBack } from "../lib/native.ts";
import { Button } from "./controls.tsx";
import { MediaViewer } from "./MediaViewer.tsx";
import { Dialog, Drawer } from "./overlay.tsx";

/** Android Back as the shell wires it, with a history that records what it was asked to do. */
function back() {
  const history = { canGoBack: () => true, back: vi.fn() };
  act(() => {
    void handleBack(history, vi.fn());
  });
  return history.back;
}

function Chart() {
  return <UsageChart label="Spend per day" periods={["2026-11-01", "2026-11-02"]} series={[{ key: "a", label: "Ada", slot: 0 }]}
    value={() => 1} format={String} />;
}

describe("Android Back with overlays", () => {
  it("navigates on a page with an inline chart, and closes the chart once it is enlarged", async () => {
    render(<Chart />);
    expect(document.querySelector("dialog[open]")).toBeTruthy();
    expect(back()).toHaveBeenCalledOnce();

    await userEvent.click(screen.getByRole("button", { name: "Enlarge Spend per day" }));
    expect(screen.getByRole("dialog", { name: "Spend per day" })).toBeTruthy();
    expect(back()).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Back in the page, the inline chart is no longer a modal.
    expect(back()).toHaveBeenCalledOnce();
  });

  it("closes a Dialog opened over a Drawer first, then the Drawer, then navigates", async () => {
    function Nested() {
      const [drawer, setDrawer] = useState(true);
      const [dialog, setDialog] = useState(false);
      return (
        <>
          <Drawer open={drawer} onClose={() => setDrawer(false)} title="Details">
            <Button onClick={() => setDialog(true)}>Rename</Button>
          </Drawer>
          {/* Rendered before the drawer would be; open order, not document order, decides. */}
          <Dialog open={dialog} onClose={() => setDialog(false)} title="Rename bot">body</Dialog>
        </>
      );
    }
    const { container } = render(<Nested />);
    container.prepend(container.lastElementChild!);
    await userEvent.click(screen.getByRole("button", { name: "Rename" }));
    expect(back()).not.toHaveBeenCalled();
    expect(screen.queryByText("body")).toBeNull();
    expect(screen.getByText("Details")).toBeTruthy();
    expect(back()).not.toHaveBeenCalled();
    expect(screen.queryByText("Details")).toBeNull();
    expect(back()).toHaveBeenCalledOnce();
  });

  it("closes a full-screen image viewer", () => {
    const onClose = vi.fn();
    render(<MediaViewer title="Photo" onClose={onClose}><img alt="" /></MediaViewer>);
    expect(back()).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("Android Back with browser-timed close events", () => {
  // happy-dom fires `close` inside close(); browsers queue it as a task, after React has re-rendered.
  const original = HTMLDialogElement.prototype.close;
  beforeEach(() => {
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.removeAttribute("open");
      setTimeout(() => this.dispatchEvent(new Event("close")), 0);
    };
  });
  afterEach(() => {
    HTMLDialogElement.prototype.close = original;
  });

  it("navigates again once an enlarged chart is collapsed back into the page", async () => {
    render(<Chart />);
    await userEvent.click(screen.getByRole("button", { name: "Enlarge Spend per day" }));
    expect(back()).not.toHaveBeenCalled();
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(document.querySelector("dialog[open]")).toBeTruthy();
    expect(back()).toHaveBeenCalledOnce();

    await userEvent.click(screen.getByRole("button", { name: "Enlarge Spend per day" }));
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(back()).toHaveBeenCalledOnce();
  });
});

it("forgets a Dialog that unmounts while open", () => {
  const { unmount } = render(<Dialog open onClose={vi.fn()} title="Gone">body</Dialog>);
  const dialog = document.querySelector("dialog")!;
  unmount();
  expect(dialog.open).toBe(false);
  expect(back()).toHaveBeenCalledOnce();
});
