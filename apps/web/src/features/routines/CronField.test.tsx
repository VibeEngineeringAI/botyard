import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { fakeApi } from "../computers/testApi.ts";
import { CronField, type CronValidity } from "./CronField.tsx";

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

const MON_9 = Date.UTC(2026, 10, 30, 9, 0);
function describeCron(r: { body: { cron: string; timezone?: string } }) {
  if (r.body.cron === "0 9 * * 1-5")
    return { valid: true, description: `Every weekday at 09:00 (${r.body.timezone})`, next: [0, 1, 2, 3, 4, 5].map((i) => MON_9 + i * 86_400_000) };
  if (r.body.cron === "0 * * * *") return { valid: true, description: "At minute 0 of every hour", next: [MON_9] };
  return { valid: false, description: "A cron expression needs five fields, or six with seconds.", next: [] };
}

function Harness({ onValidity }: { onValidity: (v: CronValidity) => void }) {
  const [v, setV] = useState({ cron: "0 9 * * 1-5", timezone: "UTC" });
  return <CronField cron={v.cron} timezone={v.timezone} onChange={setV} onValidity={onValidity} />;
}

describe("CronField", () => {
  it("describes the schedule and lists the next five runs from the server", async () => {
    // Before the first run: the list leaves out runs that have passed.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["Date"] });
    vi.setSystemTime(MON_9 - 3_600_000);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const api = fakeApi({ "POST /api/routines/describe-cron": describeCron });
    const validity = vi.fn();
    renderWithProviders(<Harness onValidity={validity} />);
    expect(await screen.findByText("Every weekday at 09:00 (UTC)")).toBeTruthy();
    const times = screen.getAllByRole("listitem").map((li) => li.querySelector("time")!.textContent);
    expect(times).toEqual(["Mon, Nov 30, 9:00 AM", "Tue, Dec 1, 9:00 AM", "Wed, Dec 2, 9:00 AM", "Thu, Dec 3, 9:00 AM", "Fri, Dec 4, 9:00 AM"]);
    expect(validity).toHaveBeenLastCalledWith("valid");
    expect(api.calls[0]!.body).toEqual({ cron: "0 9 * * 1-5", timezone: "UTC" });
  });

  it("validates as you type, after a pause, and shows the server's reason", async () => {
    const api = fakeApi({ "POST /api/routines/describe-cron": describeCron });
    const validity = vi.fn();
    const user = userEvent.setup();
    renderWithProviders(<Harness onValidity={validity} />);
    const input = await screen.findByLabelText("Cron");
    await screen.findByText("Every weekday at 09:00 (UTC)");
    await user.clear(input);
    await user.type(input, "0 9 * *");
    expect(validity).toHaveBeenLastCalledWith("pending");
    expect(await screen.findByText("A cron expression needs five fields, or six with seconds.")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(validity).toHaveBeenLastCalledWith("invalid");
    // Debounced: one request for the final text, not one per keystroke.
    expect(api.calls.map((c) => (c.body as { cron: string }).cron)).toEqual(["0 9 * * 1-5", "0 9 * *"]);
  });

  it("fills the expression from a preset and re-describes it in the chosen zone", async () => {
    fakeApi({ "POST /api/routines/describe-cron": describeCron });
    const user = userEvent.setup();
    renderWithProviders(<Harness onValidity={() => {}} />);
    await user.click(await screen.findByRole("button", { name: "Every hour" }));
    expect((screen.getByLabelText("Cron") as HTMLInputElement).value).toBe("0 * * * *");
    expect(await screen.findByText("At minute 0 of every hour")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Weekdays at 9:00" }));
    await user.selectOptions(screen.getByLabelText("Time zone"), "Europe/Lisbon");
    await waitFor(() => expect(screen.getByText("Every weekday at 09:00 (Europe/Lisbon)")).toBeTruthy());
  });
});
