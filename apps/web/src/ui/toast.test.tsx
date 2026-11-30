import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast, type ToastOptions, type ToastTone } from "./feedback.tsx";

afterEach(() => vi.useRealTimers());

function mountToasts() {
  let api!: ReturnType<typeof useToast>;
  function Capture() {
    api = useToast();
    return null;
  }
  const view = render(
    <ToastProvider>
      <Capture />
    </ToastProvider>,
  );
  return {
    show: (message: string, tone?: ToastTone, options?: ToastOptions) => {
      let id = 0;
      act(() => {
        id = api.show(message, tone, options);
      });
      return id;
    },
    success: (message: string) => {
      act(() => api.success(message));
    },
    error: (message: string) => {
      act(() => api.error(message));
    },
    dismiss: (id: number) => {
      act(() => api.dismiss(id));
    },
    unmount: view.unmount,
  };
}

describe("Toasts", () => {
  it("gives confirmations a ~2.5 s default, no Dismiss button, and fades them out before removal", () => {
    vi.useFakeTimers();
    const t = mountToasts();

    t.success("Image copied.");
    const toast = screen.getByRole("status");
    expect(toast.textContent).toBe("Image copied.");
    expect(toast.getAttribute("data-leaving")).toBeNull();
    expect(within(toast).queryByRole("button", { name: "Dismiss" })).toBeNull();
    expect(toast.className).toContain("rounded-[22px]");
    expect(toast.className).toContain("w-fit");

    // Still active right before 2.5 s.
    act(() => vi.advanceTimersByTime(2499));
    expect(toast.getAttribute("data-leaving")).toBeNull();

    // At 2.5 s it enters exit motion and stays mounted briefly before removal.
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText("Image copied.")).toBeTruthy();
    expect(toast.getAttribute("data-leaving")).toBe("true");

    act(() => vi.advanceTimersByTime(199));
    expect(screen.getByText("Image copied.")).toBeTruthy();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByText("Image copied.")).toBeNull();
  });

  it("treats plain info toasts as confirmations too and lets a click dismiss them early", () => {
    vi.useFakeTimers();
    const t = mountToasts();

    t.show("Opened image in a new tab.");
    const toast = screen.getByRole("status");
    expect(within(toast).queryByRole("button", { name: "Dismiss" })).toBeNull();

    fireEvent.click(screen.getByText("Opened image in a new tab."));
    expect(toast.getAttribute("data-leaving")).toBe("true");
    expect(screen.getByText("Opened image in a new tab.")).toBeTruthy();

    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText("Opened image in a new tab.")).toBeNull();
  });

  it("keeps the Dismiss button and 8 s default on errors", () => {
    vi.useFakeTimers();
    const t = mountToasts();

    t.error("Could not copy the image.");
    const alert = screen.getByRole("alert");
    const dismissBtn = within(alert).getByRole("button", { name: "Dismiss" });
    expect(dismissBtn).toBeTruthy();

    // Still present well past the confirmation duration.
    act(() => vi.advanceTimersByTime(5000));
    expect(alert.getAttribute("data-leaving")).toBeNull();

    fireEvent.click(dismissBtn);
    expect(alert.getAttribute("data-leaving")).toBe("true");
    expect(screen.getByRole("alert")).toBeTruthy();

    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("auto-expires errors at 8 s and action toasts at 4 s, while respecting explicit durationMs", () => {
    vi.useFakeTimers();
    const t = mountToasts();

    t.error("Network failed.");
    t.show("Archived.", "info", { action: { label: "Undo", onSelect: vi.fn() } });
    t.show("Quick note.", "info", { durationMs: 1000 });

    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByText("Quick note.").closest("[role=status]")!.getAttribute("data-leaving")).toBe("true");
    expect(screen.getByText("Archived.").closest("[role=status]")!.getAttribute("data-leaving")).toBeNull();
    expect(screen.getByRole("alert").getAttribute("data-leaving")).toBeNull();

    act(() => vi.advanceTimersByTime(3000)); // t = 4000 ms
    expect(screen.queryByText("Quick note.")).toBeNull();
    expect(screen.getByText("Archived.").closest("[role=status]")!.getAttribute("data-leaving")).toBe("true");
    expect(screen.getByRole("alert").getAttribute("data-leaving")).toBeNull();

    act(() => vi.advanceTimersByTime(4000)); // t = 8000 ms
    expect(screen.queryByText("Archived.")).toBeNull();
    expect(screen.getByRole("alert").getAttribute("data-leaving")).toBe("true");

    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores repeated dismiss calls and action presses while a toast is leaving", () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    const t = mountToasts();

    const id = t.show("Atlas archived.", "info", { action: { label: "Undo", onSelect } });
    const toast = screen.getByRole("status");
    const undo = within(toast).getByRole("button", { name: "Undo" });
    expect(within(toast).getByRole("button", { name: "Dismiss" })).toBeTruthy();

    fireEvent.click(undo);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(toast.getAttribute("data-leaving")).toBe("true");

    // Mid-exit: pressing the action or calling dismiss again is a no-op and does not reset the exit timer.
    act(() => vi.advanceTimersByTime(100));
    fireEvent.click(undo);
    t.dismiss(id);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Atlas archived.")).toBeTruthy();

    // Still removed at the original 200 ms mark (100 ms later), not extended to 300 ms.
    act(() => vi.advanceTimersByTime(100));
    expect(screen.queryByText("Atlas archived.")).toBeNull();
  });

  it("fades out the oldest passing toast when a fifth arrives, leaving the newest four active", () => {
    vi.useFakeTimers();
    const t = mountToasts();

    for (let i = 1; i <= 4; i++) t.success(`Toast ${i}`);
    t.success("Toast 5");

    const first = screen.getByText("Toast 1").closest("[role=status]")!;
    expect(first.getAttribute("data-leaving")).toBe("true");
    for (let i = 2; i <= 5; i++) {
      expect(screen.getByText(`Toast ${i}`).closest("[role=status]")!.getAttribute("data-leaving")).toBeNull();
    }

    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText("Toast 1")).toBeNull();
    for (let i = 2; i <= 5; i++) {
      expect(screen.getByText(`Toast ${i}`)).toBeTruthy();
    }
  });

  it("clears pending timers on unmount", () => {
    vi.useFakeTimers();
    const t = mountToasts();

    const id = t.show("Pending toast.");
    t.show("Leaving toast.");
    t.dismiss(id);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    t.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
