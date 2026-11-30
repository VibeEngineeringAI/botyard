/**
 * Stop tells the truth about snapshots, against a small in-memory coordinator:
 * a policy changed in another tab is noticed before anything is sent, and
 * "stopped" is said only when the answer shows the outcome that was asked for.
 */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { Bot, Computer, CoordinatorPolicy } from "@botyard/core";
import { getFetch, setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ComputersPage } from "./ComputersPage.tsx";

const bot = (id: string, name: string) =>
  ({
    id, name, role: "", instructions: "", color: "#3867C8", glyph: "circle",
    routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
    computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
    canMessage: "all", requireApprovalFor: [], createdAt: 0, updatedAt: 0,
  }) as Bot;

/**
 * The coordinator's stop, as `halt` in apps/server/src/modules/coordinator/coordinator.ts
 * does it: a stopped or failed computer is answered as it is; a failed snapshot
 * leaves the computer `failed` and the request errors.
 */
function coordinator({ snapshotOnShutdown = false, uploadFails = false } = {}) {
  const policy: CoordinatorPolicy = { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown, maxLifetimeSeconds: 0, leaseTtlSeconds: 120, autoUpdateIdle: true, autoUpdateMaxDiskMiB: 2048 };
  const fleet = new Map<string, Computer>([
    ["cmp_pike", { id: "cmp_pike", botId: "b_pike", name: "pike-01", state: "idle", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [], startedAt: 0, createdAt: 0, updatedAt: 0 }],
  ]);
  const state = { policy, fleet, uploadFails, uploads: 0, stops: [] as { id: string; body: { force?: boolean; snapshot?: boolean } }[] };
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://test").pathname;
    const stop = /^\/api\/computers\/([^/]+)\/stop$/.exec(path);
    if (init?.method === "POST" && stop) {
      const id = stop[1]!;
      const body = JSON.parse(String(init.body)) as { force?: boolean; snapshot?: boolean };
      state.stops.push({ id, body });
      const c = fleet.get(id)!;
      if (c.state === "stopped" || c.state === "failed") return Response.json(c);
      if (body.snapshot ?? state.policy.snapshotOnShutdown) {
        state.uploads++;
        if (state.uploadFails) {
          fleet.set(id, { ...c, state: "failed", error: "The computer powered off but its snapshot failed." });
          return Response.json({ error: { code: "internal", message: "The computer powered off but its snapshot failed." } }, { status: 500 });
        }
        fleet.set(id, { ...c, state: "stopped", lastSnapshot: { key: `snap-${state.uploads}`, at: 1, bytes: 1 } });
      } else fleet.set(id, { ...c, state: "stopped" });
      return Response.json(fleet.get(id));
    }
    const gets: Record<string, unknown> = {
      "/api/computers": { items: [...fleet.values()] },
      "/api/coordinator/policy": state.policy,
      "/api/bots": { items: [bot("b_pike", "Pike")] },
    };
    return Response.json(gets[path] ?? { items: [] });
  }) as typeof fetch);
  return state;
}

async function page() {
  const user = userEvent.setup();
  renderWithProviders(<ComputersPage />);
  const table = await screen.findByRole("table", { name: "Computers" });
  return { user, table };
}

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

describe("a policy changed in another tab", () => {
  it("Stop all idle sends nothing, says so, and then stops with the new choice", async () => {
    const server = coordinator({ snapshotOnShutdown: false });
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    expect(within(dialog).getByText("No snapshot is saved.")).toBeTruthy();
    server.policy = { ...server.policy, snapshotOnShutdown: true };

    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/Saving a snapshot on stop was just turned on\. Nothing was sent\./);
    expect(within(dialog).getByText("Each one saves a snapshot first.")).toBeTruthy();
    expect(server.stops).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
    expect(server.stops).toEqual([{ id: "cmp_pike", body: { snapshot: true } }]);
    expect(server.uploads).toBe(1);
  });

  it("Stop on one computer sends nothing while the box shows the old default, then follows the new policy", async () => {
    const server = coordinator({ snapshotOnShutdown: false });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    const box = within(dialog).getByRole("checkbox", { name: /Save a snapshot first/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    server.policy = { ...server.policy, snapshotOnShutdown: true };

    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/Saving a snapshot on stop was just turned on\. Nothing was sent\./);
    expect(box.checked).toBe(true);
    expect(server.stops).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("pike-01 stopped.")).toBeTruthy();
    expect(server.stops).toEqual([{ id: "cmp_pike", body: { force: false, snapshot: true } }]);
  });

  it("does not override a choice the user made in the box", async () => {
    const server = coordinator({ snapshotOnShutdown: true });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    await user.click(within(dialog).getByRole("checkbox", { name: /Save a snapshot first/ }));
    server.policy = { ...server.policy, snapshotOnShutdown: false };
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("pike-01 stopped.")).toBeTruthy();
    expect(server.stops).toEqual([{ id: "cmp_pike", body: { force: false, snapshot: false } }]);
  });
});

describe("a stop whose snapshot failed", () => {
  it("is never reported as stopped, also when Stop is pressed again", async () => {
    const server = coordinator({ snapshotOnShutdown: true, uploadFails: true });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The computer powered off but its snapshot failed.");

    // The retry answers 200 with the failed computer, without stopping or uploading anything.
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("pike-01 did not stop as asked. The computer powered off but its snapshot failed.");
    expect(server.stops).toHaveLength(2);
    expect(server.uploads).toBe(1);
    expect(screen.queryByText("pike-01 stopped.")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Stop pike-01?" })).toBe(dialog);
  });

  it("Stop all idle reports it as not stopped", async () => {
    const server = coordinator({ snapshotOnShutdown: true, uploadFails: true });
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("No computers stopped. Did not stop: pike-01: The computer powered off but its snapshot failed.")).toBeTruthy();
    expect(screen.queryByText(/^Stopped \d/)).toBeNull();
    expect(server.uploads).toBe(1);
  });

  it("a stop answered as stopped without the snapshot asked for is not reported as stopped", async () => {
    const server = coordinator({ snapshotOnShutdown: true });
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    // The server check sees pike idle; by the time the stop lands it was stopped
    // elsewhere without a snapshot, and the server answers it as it is.
    const inner = getFetch();
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, state: "stopped" });
      return inner(input, init);
    }) as typeof fetch);
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("No computers stopped. Did not stop: pike-01 stopped, but no snapshot was saved.")).toBeTruthy();
    expect(server.uploads).toBe(0);
  });
});
