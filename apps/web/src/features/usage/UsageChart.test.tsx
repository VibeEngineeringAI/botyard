import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { UsageChart } from "./UsageChart.tsx";

it("keeps one plot and reuses its values while inspecting and zooming a column", async () => {
  const value = vi.fn(() => 10);
  const label = "Requests per day";
  render(<UsageChart label={label} periods={["2026-11-25"]} series={[{ key: "a", label: "Atlas", slot: 0 }]}
    value={value} format={String} />);
  const plot = screen.getByRole("img", { name: label });
  const initialCalls = value.mock.calls.length;
  await userEvent.click(plot);
  const dialog = within(screen.getByRole("dialog", { name: label }));
  expect(dialog.getByRole("img")).toBe(plot);
  plot.focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(plot.getAttribute("aria-describedby")).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Zoom in" }));
  await userEvent.click(dialog.getByRole("button", { name: "Close" }));
  expect(screen.getByRole("img", { name: label })).toBe(plot);
  expect(value).toHaveBeenCalledTimes(initialCalls);
});
