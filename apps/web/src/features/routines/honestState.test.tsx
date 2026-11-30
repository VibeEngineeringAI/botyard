import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { Routine, RoutineRun } from "@botyard/core";
import { qk } from "../../lib/queryKeys.ts";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { EnabledSwitch } from "./RoutinesPage.tsx";
import { RunHistory } from "./RunHistory.tsx";
import { browserTimeZone } from "./model.ts";

afterEach(() => {
  resetFetch();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

const base: RoutineRun = { id: "run", routineId: "r", botId: "b", status: "queued", trigger: "schedule", dedupeKey: "k", queuedAt: 0 };

function showRuns(items: RoutineRun[], scheduleTimeZone?: string) {
  mockApi({ "GET /api/routines/r/runs": () => ({ items }) });
  return renderWithProviders(<RunHistory routineId="r" scheduleTimeZone={scheduleTimeZone} />);
}

it("shows a failed attempt waiting for its retry as a pending retry with its error and no running time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(600_000);
  showRuns([{ ...base, status: "queued", startedAt: 60_000, error: "Model provider timed out" }]);
  expect(await screen.findAllByText("Retry pending")).not.toHaveLength(0);
  expect(screen.queryByText("Running")).toBeNull();
  expect(screen.getAllByText("Model provider timed out")).not.toHaveLength(0);
  expect(screen.getAllByText(/nothing is running now/)).not.toHaveLength(0);
  // No duration grows for a run nobody is running.
  expect(screen.queryByText(/^\d+m \d\ds$/)).toBeNull();
});

it("tells a first queueing (waiting for a worker) from a running attempt and from a finished one", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(125_000);
  const { client } = showRuns([{ ...base, queuedAt: 5_000 }]);
  expect(await screen.findAllByText("Queued")).not.toHaveLength(0);
  expect(screen.getAllByText("waiting 2m 00s")).not.toHaveLength(0);
  const page = (run: RoutineRun) => ({ pages: [{ items: [run] }], pageParams: [undefined] });
  act(() => client.setQueryData(qk.routines.runs("r"), page({ ...base, status: "running", startedAt: 65_000 })));
  expect(await screen.findAllByText("Running")).not.toHaveLength(0);
  expect(screen.getAllByText("1m 00s")).not.toHaveLength(0);
  act(() => client.setQueryData(qk.routines.runs("r"), page({ ...base, status: "running", startedAt: 65_000, error: "First try failed" })));
  expect(await screen.findAllByText("Running again")).not.toHaveLength(0);
  act(() => client.setQueryData(qk.routines.runs("r"), page({ ...base, status: "succeeded", startedAt: 65_000, finishedAt: 95_000, resultPreview: "Done" })));
  expect(await screen.findAllByText("Succeeded")).not.toHaveLength(0);
  expect(screen.getAllByText("30.0s")).not.toHaveLength(0);
});

it("names the time zone times are shown in, and the schedule's when it differs", async () => {
  showRuns([base], "Pacific/Chatham");
  const zone = browserTimeZone();
  expect(await screen.findByText(`Times in ${zone} · the schedule runs in Pacific/Chatham`)).toBeTruthy();
});

const routine: Routine = {
  id: "r", name: "Morning brief", botId: "b", prompt: "", enabled: true, createdAt: 0, updatedAt: 0,
  trigger: { type: "schedule", cron: "0 8 * * *", timezone: "UTC" }, nextRunAt: 1,
};

it("keeps showing Enabled while offline: the pause is not saved, so the schedule still runs", async () => {
  onlineManager.setOnline(false);
  const api = mockApi({
    "PATCH /api/routines/r": () => {
      throw new TypeError("Failed to fetch");
    },
  });
  renderWithProviders(<EnabledSwitch r={routine} withLabel />);
  const toggle = await screen.findByRole("switch");
  fireEvent.click(toggle);
  // Sent at once, not held back to be applied later.
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  expect(await screen.findByText(/Morning brief was not paused: Could not reach the Botyard server.* It is still enabled\./)).toBeTruthy();
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("Enabled")).toBeTruthy();
  expect(screen.queryByText("Paused")).toBeNull();
});

it("says Pausing… until the server answers, then shows what the server saved", async () => {
  let answer!: (value: Routine) => void;
  mockApi({ "PATCH /api/routines/r": () => new Promise<Routine>((resolve) => (answer = resolve)) });
  const { client } = renderWithProviders(<EnabledSwitch r={routine} withLabel />);
  client.setQueryData(qk.routines.list, { items: [routine] });
  fireEvent.click(await screen.findByRole("switch"));
  expect(await screen.findByText("Pausing…")).toBeTruthy();
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  expect(client.getQueryData<{ items: Routine[] }>(qk.routines.list)!.items[0]!.enabled).toBe(true);
  const saved = { ...routine, enabled: false, nextRunAt: undefined };
  answer(saved);
  await waitFor(() => expect(client.getQueryData<{ items: Routine[] }>(qk.routines.list)!.items[0]!.enabled).toBe(false));
});
