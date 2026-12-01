import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager, onlineManager, QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { apiError, fakeApi } from "../computers/testApi.ts";
import { CronField, type CronValidity } from "./CronField.tsx";

// Synthetic schedule: a run every hour on the hour. The fake server answers from the (fake) clock, like the real one.
const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 30, 10, 20);
const nextHours = (now: number) => [1, 2, 3, 4, 5].map((i) => (Math.floor(now / HOUR) + i) * HOUR);
const hourly = () => ({ valid: true, description: "At minute 0 of every hour (UTC)", next: nextHours(Date.now()) });

const shown = () => screen.queryAllByRole("listitem").map((li) => li.querySelector("time")!.textContent);
const describeCalls = (calls: { path: string }[]) => calls.filter((c) => c.path === "/api/routines/describe-cron").length;
const hidden = (v: boolean) => act(() => focusManager.setFocused(!v));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function Harness({ onValidity = () => {} }: { onValidity?: (v: CronValidity) => void }) {
  const [v, setV] = useState({ cron: "0 * * * *", timezone: "UTC" });
  return <CronField cron={v.cron} timezone={v.timezone} onChange={setV} onValidity={onValidity} />;
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.useRealTimers();
  setFetch((...a) => globalThis.fetch(...a));
});

describe("CronField next runs over time", () => {
  it("asks no one while hidden for two hours, never shows past runs, and refreshes on return", async () => {
    const api = fakeApi({ "POST /api/routines/describe-cron": hourly });
    renderWithProviders(<Harness />);
    await screen.findByText("At minute 0 of every hour (UTC)");
    expect(shown()).toEqual(["Mon, Nov 30, 11:00 AM", "Mon, Nov 30, 12:00 PM", "Mon, Nov 30, 1:00 PM", "Mon, Nov 30, 2:00 PM", "Mon, Nov 30, 3:00 PM"]);

    await hidden(true);
    await advance(2 * HOUR);
    expect(describeCalls(api.calls)).toBe(1);
    // The two runs that went by are gone even before the server is asked again.
    expect(shown()).toEqual(["Mon, Nov 30, 1:00 PM", "Mon, Nov 30, 2:00 PM", "Mon, Nov 30, 3:00 PM"]);

    await hidden(false);
    await waitFor(() => expect(shown()).toEqual(["Mon, Nov 30, 1:00 PM", "Mon, Nov 30, 2:00 PM", "Mon, Nov 30, 3:00 PM", "Mon, Nov 30, 4:00 PM", "Mon, Nov 30, 5:00 PM"]));
    expect(describeCalls(api.calls)).toBe(2);
  });

  it("refreshes once per run while visible, at the first upcoming time", async () => {
    const api = fakeApi({ "POST /api/routines/describe-cron": hourly });
    renderWithProviders(<Harness />);
    await screen.findByText("At minute 0 of every hour (UTC)");
    await advance(39 * 60_000);
    expect(describeCalls(api.calls)).toBe(1);
    await advance(2 * 60_000); // past 11:00
    await waitFor(() => expect(shown()[0]).toBe("Mon, Nov 30, 12:00 PM"));
    expect(shown()).toHaveLength(5);
    expect(describeCalls(api.calls)).toBe(2);
    for (const [calls, first] of [[3, "1:00 PM"], [4, "2:00 PM"], [5, "3:00 PM"]] as const) {
      await advance(HOUR);
      await waitFor(() => expect(shown()[0]).toBe(`Mon, Nov 30, ${first}`));
      expect(describeCalls(api.calls)).toBe(calls);
    }
  });

  it("keeps upcoming runs and stays valid through a failed refresh, backs off, and recovers", async () => {
    let down = false;
    const api = fakeApi({ "POST /api/routines/describe-cron": () => (down ? apiError(503, "unavailable", "The server is restarting.") : hourly()) });
    const validity = vi.fn();
    renderWithProviders(<Harness onValidity={validity} />);
    await screen.findByText("At minute 0 of every hour (UTC)");
    down = true;
    await advance(41 * 60_000); // 11:01: 11:00 passed, refresh fails
    await screen.findByText("Couldn't refresh the run times. Trying again shortly.");
    expect(shown()).toEqual(["Mon, Nov 30, 12:00 PM", "Mon, Nov 30, 1:00 PM", "Mon, Nov 30, 2:00 PM", "Mon, Nov 30, 3:00 PM"]);
    expect(screen.getByLabelText("Cron").getAttribute("aria-invalid")).toBeNull();
    expect(validity).toHaveBeenLastCalledWith("valid");
    expect(describeCalls(api.calls)).toBe(2);

    // Waits as long as the list has been out of date (min 30 s): 11:01 fails → 11:02 → 11:04, not a request per tick.
    await advance(59_000);
    expect(describeCalls(api.calls)).toBe(2);
    await advance(2_000);
    await waitFor(() => expect(describeCalls(api.calls)).toBe(3));
    await advance(118_000);
    expect(describeCalls(api.calls)).toBe(3);

    down = false;
    await advance(3_000);
    await waitFor(() => expect(shown()).toEqual(["Mon, Nov 30, 12:00 PM", "Mon, Nov 30, 1:00 PM", "Mon, Nov 30, 2:00 PM", "Mon, Nov 30, 3:00 PM", "Mon, Nov 30, 4:00 PM"]));
    expect(screen.queryByText("Couldn't refresh the run times. Trying again shortly.")).toBeNull();
    expect(describeCalls(api.calls)).toBe(4);
    // Nothing after the first answer made the expression "pending" (which would block saving).
    expect(validity.mock.calls.slice(validity.mock.calls.findIndex(([v]) => v === "valid")).every(([v]) => v === "valid")).toBe(true);
  });

  it("asks once for the zone you land on after flicking through several, and keeps that zone fresh", async () => {
    const api = fakeApi({
      "POST /api/routines/describe-cron": (r: { body: { timezone: string } }) => ({ ...hourly(), description: `Hourly (${r.body.timezone})` }),
    });
    renderWithProviders(<Harness />);
    await screen.findByText("Hourly (UTC)");
    const select = screen.getByLabelText("Time zone") as HTMLSelectElement;
    for (const z of ["Europe/Lisbon", "Europe/Paris", "Asia/Tokyo"]) {
      fireEvent.change(select, { target: { value: z } });
      await advance(100);
    }
    await advance(300);
    await screen.findByText("Hourly (Asia/Tokyo)");
    expect(api.calls.map((c) => (c.body as { timezone: string }).timezone)).toEqual(["UTC", "Asia/Tokyo"]);
    expect(shown()[0]).toBe("Mon, Nov 30, 8:00 PM"); // 11:00 UTC in Tokyo, shown in the schedule's zone
    await advance(HOUR);
    await waitFor(() => expect(shown()[0]).toBe("Mon, Nov 30, 9:00 PM"));
    // Only the zone on screen is refreshed; the UTC answer left behind is not polled.
    expect(api.calls.map((c) => (c.body as { timezone: string }).timezone)).toEqual(["UTC", "Asia/Tokyo", "Asia/Tokyo"]);
  });

  it("drops passed runs while offline and asks again once back online", async () => {
    const api = fakeApi({ "POST /api/routines/describe-cron": hourly });
    renderWithProviders(<Harness />);
    await screen.findByText("At minute 0 of every hour (UTC)");
    await act(() => onlineManager.setOnline(false));
    for (const first of ["12:00 PM", "1:00 PM", "2:00 PM"]) {
      await advance(HOUR);
      await waitFor(() => expect(shown()[0]).toBe(`Mon, Nov 30, ${first}`));
    }
    expect(shown()).toHaveLength(2);
    expect(describeCalls(api.calls)).toBe(1);
    await act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(shown()).toHaveLength(5));
    expect(shown()[0]).toBe("Mon, Nov 30, 2:00 PM");
    expect(describeCalls(api.calls)).toBe(2);
  });

  it("never shows passed runs from an older cached answer when switching back to it", async () => {
    const api = fakeApi({
      "POST /api/routines/describe-cron": (r: { body: { cron: string } }) => (r.body.cron === "0 * * * *" ? hourly() : { valid: true, description: "Daily", next: [1, 2, 3, 4, 5].map((i) => START + i * 24 * HOUR) }),
    });
    vi.setSystemTime(Date.UTC(2026, 10, 30, 10, 50));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<Harness />);
    await screen.findByText("At minute 0 of every hour (UTC)");
    await user.click(screen.getByRole("button", { name: "Every day at 9:00" }));
    await screen.findByText("Daily");
    await advance(20 * 60_000); // 11:10, on the daily list: the hourly answer still cached is now out of date
    let slow: (() => void) | undefined;
    api.fetch.mockImplementationOnce(() => new Promise<Response>((done) => (slow = () => done(Response.json(hourly())))));
    await user.click(screen.getByRole("button", { name: "Every hour" }));
    await screen.findByText("At minute 0 of every hour (UTC)");
    expect(shown()).toEqual(["Mon, Nov 30, 12:00 PM", "Mon, Nov 30, 1:00 PM", "Mon, Nov 30, 2:00 PM", "Mon, Nov 30, 3:00 PM"]);
    await waitFor(() => expect(slow).toBeDefined());
    await act(async () => slow!());
    await waitFor(() => expect(shown()).toHaveLength(5));
    expect(shown()[4]).toBe("Mon, Nov 30, 4:00 PM");
  });

  it("does not refetch a far-off yearly schedule straight away", async () => {
    const year = Date.UTC(2027, 0, 10, 9);
    const api = fakeApi({ "POST /api/routines/describe-cron": () => ({ valid: true, description: "Yearly", next: [0, 1, 2, 3, 4].map((i) => year + i * 365 * 24 * HOUR) }) });
    renderWithProviders(<Harness />, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    await screen.findByText("Yearly");
    await hidden(true);
    await hidden(false);
    await advance(10 * 60_000);
    expect(describeCalls(api.calls)).toBe(1);
  });

  it("stops all requests and timers once the editor is closed", async () => {
    const api = fakeApi({ "POST /api/routines/describe-cron": hourly });
    const { unmount } = renderWithProviders(<Harness />);
    await screen.findByText("At minute 0 of every hour (UTC)");
    unmount();
    await advance(5 * HOUR);
    await hidden(true);
    await hidden(false);
    await advance(HOUR);
    expect(describeCalls(api.calls)).toBe(1);
  });

  it("never asks the timers for a delay past 2^31-1 ms (invalid and far-off schedules)", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      delays.push(ms ?? 0);
      return real(fn, ms, ...rest);
    }) as typeof setTimeout);
    const year = Date.UTC(2027, 0, 10, 9);
    let valid = false;
    fakeApi({
      "POST /api/routines/describe-cron": () => (valid
        ? { valid: true, description: "Yearly", next: [0, 1, 2, 3, 4].map((i) => year + i * 365 * 24 * HOUR) }
        : { valid: false, description: "Expected 5 fields.", next: [] }),
    });
    const { unmount } = renderWithProviders(<CronField cron="nope" timezone="UTC" onChange={() => {}} />);
    await screen.findByText("Expected 5 fields.");
    unmount();
    valid = true;
    renderWithProviders(<CronField cron="0 9 10 1 *" timezone="UTC" onChange={() => {}} />);
    await screen.findByText("Yearly");
    await advance(60_000);
    spy.mockRestore();
    expect(delays.filter((ms) => ms > 2 ** 31 - 1)).toEqual([]);
  });

  it("does not poll before the list is due when an early refresh fails", async () => {
    let down = false;
    const api = fakeApi({ "POST /api/routines/describe-cron": () => (down ? apiError(503, "unavailable", "The server is restarting.") : hourly()) });
    const { client } = renderWithProviders(<Harness />, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    await screen.findByText("At minute 0 of every hour (UTC)");
    // An event-stream reconnect re-reads everything while the server is down, long before 11:00.
    down = true;
    await act(() => client.invalidateQueries({ queryKey: ["routines", "describe-cron"] }));
    expect(describeCalls(api.calls)).toBe(2);
    await advance(20 * 60_000); // 10:40: the list is still right
    expect(describeCalls(api.calls)).toBe(2);
    expect(shown()).toHaveLength(5);
    expect(screen.queryByText(/Couldn't refresh the run times/)).toBeNull();
    down = false;
    await advance(21 * 60_000); // past 11:00: asked again, once
    await waitFor(() => expect(shown()[0]).toBe("Mon, Nov 30, 12:00 PM"));
    expect(describeCalls(api.calls)).toBe(3);
  });
});
