import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { Computer, ComputerEvent } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { renderWithProviders, testAdmin } from "../../test/render.tsx";
import { EventLog } from "./EventLog.tsx";
import { fakeApi } from "./testApi.ts";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const computers = [{ id: "cmp_a", name: "atlas-01" }] as Computer[];
const today = new Date();
today.setHours(9, 5, 7, 0);
const lastWeek = new Date(today.getTime() - 7 * 86_400_000);
const events: ComputerEvent[] = [
  { id: "e2", computerId: "cmp_a", botId: "b", type: "booted", at: today.getTime(), durationMs: 2400, hostId: "host-a" },
  { id: "e1", computerId: "cmp_a", botId: "b", type: "stopped", at: lastWeek.getTime() },
];

it("dates events from other days and shows duration and host", async () => {
  fakeApi({ "GET /api/computers/events": { items: events } });
  renderWithProviders(<EventLog computers={computers} />);
  const times = await screen.findAllByRole("time");
  expect(times[0]!.textContent).toBe("9:05:07 AM");
  expect(times[1]!.textContent).toMatch(/^\S+ \d+, 9:05:07 AM$/);
  expect(screen.getByText(/took 2\.4s/)).toBeTruthy();
  expect(screen.getByText(/on host-a/)).toBeTruthy();
});

it("stops refetching while paused and says so", async () => {
  const api = fakeApi({ "GET /api/computers/events": { items: events } });
  const user = userEvent.setup();
  const { client } = renderWithProviders(<EventLog computers={computers} />);
  await screen.findAllByRole("time");
  const fetches = () => api.calls.filter((c) => c.path === "/api/computers/events").length;
  expect(fetches()).toBe(1);
  await user.click(screen.getByRole("button", { name: "Pause" }));
  expect(screen.getByText("Paused")).toBeTruthy();
  await act(() => client.invalidateQueries({ queryKey: qk.computers.events }));
  expect(fetches()).toBe(1);
  await user.click(screen.getByRole("button", { name: "Resume" }));
  await act(async () => {});
  expect(fetches()).toBe(2);
  expect(screen.queryByText("Paused")).toBeNull();
});

it("uses 24-hour times for someone who chose them", async () => {
  fakeApi({ "GET /api/computers/events": { items: events } });
  renderWithProviders(<EventLog computers={computers} />, undefined, { viewer: { ...testAdmin, preferences: { timeFormat: "24h" } } });
  const times = await screen.findAllByRole("time");
  await waitFor(() => expect(times[0]!.textContent).toBe("09:05:07"));
  expect(times[1]!.textContent).toMatch(/^\S+ \d+, 09:05:07$/);
});
