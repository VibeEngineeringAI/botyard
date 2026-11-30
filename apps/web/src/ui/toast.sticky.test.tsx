import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "./feedback.tsx";

afterEach(() => vi.useRealTimers());

function Toaster({ onCancel }: { onCancel: () => void }) {
  const toast = useToast();
  return (
    <>
      <button type="button" onClick={() => toast.show("Waiting for the connection.", "info", { durationMs: null, action: { label: "Cancel", onSelect: onCancel } })}>
        sticky
      </button>
      <button type="button" onClick={() => toast.show("Something else.")}>
        passing
      </button>
    </>
  );
}

it("keeps a sticky toast with an action until it is used: no timeout, no eviction, no Dismiss", async () => {
  const onCancel = vi.fn();
  render(
    <ToastProvider>
      <Toaster onCancel={onCancel} />
    </ToastProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "sticky" }));
  for (let i = 0; i < 5; i++) await userEvent.click(screen.getByRole("button", { name: "passing" }));
  vi.useFakeTimers();
  act(() => vi.advanceTimersByTime(25 * 3_600_000));
  vi.useRealTimers();
  const sticky = screen.getByText("Waiting for the connection.").closest("[role=status]") as HTMLElement;
  expect(within(sticky).queryByRole("button", { name: "Dismiss" })).toBeNull();
  await userEvent.click(within(sticky).getByRole("button", { name: "Cancel" }));
  expect(onCancel).toHaveBeenCalledOnce();
  expect(sticky.getAttribute("data-leaving")).toBe("true");
  await waitFor(() => expect(screen.queryByText("Waiting for the connection.")).toBeNull());
});
