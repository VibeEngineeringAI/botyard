import { act, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { RunHistory } from "../routines/RunHistory.tsx";
import { Deliveries } from "../webhooks/Deliveries.tsx";
import { qk } from "../../lib/queryKeys.ts";

afterEach(resetFetch);

it("starts one second timer for active rows and stops it when both histories finish", async () => {
  const interval = vi.spyOn(globalThis, "setInterval");
  const clear = vi.spyOn(globalThis, "clearInterval");
  const run = { id: "run", status: "succeeded", trigger: "manual", startedAt: 1000, queuedAt: 1000, finishedAt: 5000 };
  const delivery = { id: "delivery", status: "processed", receivedAt: 1000, idempotencyKey: "key", attempts: 1, maxAttempts: 3 };
  mockApi({
    "GET /api/routines/r/runs": () => ({ items: [run] }),
    "GET /api/webhooks/w/deliveries": () => ({ items: [delivery] }),
  });
  const { client } = renderWithProviders(<><RunHistory routineId="r" /><Deliveries endpointId="w" /></>);
  const seconds = () => interval.mock.calls.filter(([, delay]) => delay === 1000).length;
  const page = (row: object) => ({ pages: [{ items: [row] }], pageParams: [undefined] });
  try {
    await screen.findAllByText("Succeeded");
    await screen.findByText("Processed", { selector: "span" });
    expect(seconds()).toBe(0);
    act(() => {
      client.setQueryData(qk.routines.runs("r"), page({ ...run, status: "running", finishedAt: undefined }));
      client.setQueryData(qk.webhooks.deliveries("w"), page({ ...delivery, status: "retrying", nextAttemptAt: Date.now() + 60_000 }));
    });
    await screen.findAllByText("Running");
    await screen.findByText(/next in/);
    expect(seconds()).toBe(1);
    const clock = interval.mock.results[interval.mock.calls.findIndex(([, delay]) => delay === 1000)]!.value;
    act(() => {
      client.setQueryData(qk.routines.runs("r"), page(run));
      client.setQueryData(qk.webhooks.deliveries("w"), page(delivery));
    });
    await screen.findAllByText("Succeeded");
    await screen.findByText("Processed", { selector: "span" });
    expect(clear).toHaveBeenCalledWith(clock);
  } finally {
    interval.mockRestore();
    clear.mockRestore();
  }
});
