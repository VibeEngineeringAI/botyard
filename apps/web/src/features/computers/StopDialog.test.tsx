import { onlineManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { StopDialog } from "./StopDialog.tsx";
import type { Bot, Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ComputersPage } from "./ComputersPage.tsx";
import { apiError, fakeApi, type FakeRequest } from "./testApi.ts";

const atlas: Computer = {
  id: "cmp_atlas", botId: "b_atlas", name: "atlas-01", state: "busy", provider: "mock", memoryMiB: 256, distro: "alpine",
  leases: [{ id: "l1", holder: "routine:r1", acquiredAt: 0, expiresAt: Date.now() + 600_000 }],
  startedAt: 0, createdAt: 0, updatedAt: 0,
};
const bot = {
  id: "b_atlas", name: "Atlas", role: "", instructions: "", color: "#3867C8", glyph: "circle",
  routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all", requireApprovalFor: [], createdAt: 0, updatedAt: 0,
} as Bot;

/**
 * The fake server, plus a switch for the network: while it is off, every
 * request fails the way fetch does offline and is not counted as reaching it.
 */
function serve(stop: (req: FakeRequest) => unknown) {
  let online = true;
  const reached: FakeRequest[] = [];
  const api = fakeApi({
    "GET /api/computers": { items: [atlas] },
    "GET /api/coordinator/policy": { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 },
    "GET /api/bots": { items: [bot] },
    "GET /api/computers/events": { items: [] },
  });
  const fakeFetch = api.fetch.getMockImplementation()!;
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Failed to fetch");
    if (init?.method === "POST" && new URL(String(input), "http://test").pathname === "/api/computers/cmp_atlas/stop") {
      const req = { method: "POST", path: "/api/computers/cmp_atlas/stop", query: new URLSearchParams(), body: JSON.parse(String(init.body)), headers: {} };
      reached.push(req);
      const out = await stop(req);
      return out instanceof Response ? out : Response.json(out);
    }
    return fakeFetch(input, init);
  }) as typeof fetch);
  const network = async (on: boolean) => {
    online = on;
    // What the browser's online/offline events do to TanStack Query.
    await act(async () => onlineManager.setOnline(on));
  };
  return { reached, network };
}

async function openStop() {
  const user = userEvent.setup();
  const utils = renderWithProviders(<ComputersPage />);
  const table = await screen.findByRole("table", { name: "Computers" });
  await user.click(within(within(table).getByText("atlas-01").closest("tr")!).getByRole("button", { name: "Stop" }));
  const dialog = await screen.findByRole("dialog", { name: "Stop atlas-01?" });
  return { ...utils, user, dialog };
}

/** Lets any mutation the app could still resume run to completion. */
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
}

afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("StopDialog offline and online", () => {
  it("says a Stop pressed offline failed, and Cancel leaves nothing to send when the connection returns", async () => {
    const { reached, network } = serve(() => ({ ...atlas, state: "stopped", leases: [], lastSnapshot: { key: "snap", at: 1, bytes: 1 } }));
    const { user, dialog, client } = await openStop();
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/Could not reach the Botyard server/);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Stop atlas-01?" })).toBeNull();

    await network(true);
    await settle();
    expect(reached).toEqual([]);
    expect(client.getMutationCache().getAll().filter((m) => m.state.isPaused)).toEqual([]);
    expect(screen.queryByText("atlas-01 stopped.")).toBeNull();
  });

  it("keeps a retry after reconnecting in the user's hands: one press, one request", async () => {
    const { reached, network } = serve(() => ({ ...atlas, state: "stopped", leases: [], lastSnapshot: { key: "snap", at: 1, bytes: 1 } }));
    const { user, dialog } = await openStop();
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByRole("alert");
    await network(true);
    await settle();
    expect(reached).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("atlas-01 stopped.")).toBeTruthy();
    expect(reached.map((r) => r.body)).toEqual([{ force: false, snapshot: true }]);
  });

  it("shows why a Force stop failed offline, and Cancel leaves no forced stop to send later", async () => {
    const { reached, network } = serve((req) =>
      (req.body as { force: boolean }).force ? { ...atlas, state: "stopped", leases: [], lastSnapshot: { key: "snap", at: 1, bytes: 1 } } : apiError(409, "leased", "The computer has active leases."),
    );
    const { user, dialog, client } = await openStop();
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByText(/Held by routine/);
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Force stop" }));
    // The latest attempt's error shows next to the "in use" explanation.
    expect(await within(dialog).findByText(/Could not reach the Botyard server/)).toBeTruthy();
    expect(within(dialog).getByText(/It is in use\./)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await network(true);
    await settle();
    expect(reached.map((r) => r.body)).toEqual([{ force: false, snapshot: true }]);
    expect(client.getMutationCache().getAll().filter((m) => m.state.isPaused)).toEqual([]);
    expect(screen.queryByText("atlas-01 stopped.")).toBeNull();
  });

  it("forces the stop only when pressed again after reconnecting", async () => {
    const { reached, network } = serve((req) =>
      (req.body as { force: boolean }).force ? { ...atlas, state: "stopped", leases: [], lastSnapshot: { key: "snap", at: 1, bytes: 1 } } : apiError(409, "leased", "The computer has active leases."),
    );
    const { user, dialog } = await openStop();
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByText(/Held by routine/);
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Force stop" }));
    await within(dialog).findByText(/Could not reach the Botyard server/);
    await network(true);
    await settle();
    expect(reached).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Force stop" }));
    expect(await screen.findByText("atlas-01 stopped.")).toBeTruthy();
    expect(reached.map((r) => r.body)).toEqual([
      { force: false, snapshot: true },
      { force: true, snapshot: true },
    ]);
  });

  it("shows the server's answer when a Force stop is refused", async () => {
    serve((req) =>
      (req.body as { force: boolean }).force
        ? apiError(403, "not_owner", "Only the bot's creator or an admin can force a stop.")
        : apiError(409, "leased", "The computer has active leases."),
    );
    const { user, dialog } = await openStop();
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByText(/Held by routine/);
    await user.click(within(dialog).getByRole("button", { name: "Force stop" }));
    expect(await within(dialog).findByText("Only the bot's creator or an admin can force a stop.")).toBeTruthy();
  });

  it("says a stop already on its way may still happen when the dialog is cancelled", async () => {
    let answer!: (r: Response) => void;
    const { reached } = serve(() => new Promise<Response>((r) => (answer = r)));
    const { user, dialog } = await openStop();
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(reached).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("The stop request for atlas-01 was already sent, so it may still stop.")).toBeTruthy();
    await act(async () => answer(Response.json({ ...atlas, state: "stopped", leases: [], lastSnapshot: { key: "snap", at: 1, bytes: 1 } })));
    expect(await screen.findByText("atlas-01 stopped.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Stop atlas-01?" })).toBeNull();
    expect(reached).toHaveLength(1);
  });

  it("does not send a stop still waiting on the policy when the dialog goes away", async () => {
    let policy!: (r: Response) => void;
    const reached: string[] = [];
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://test").pathname;
      if (path === "/api/coordinator/policy") return new Promise<Response>((r) => (policy = r));
      reached.push(`${init?.method ?? "GET"} ${path}`);
      return Response.json({ ...atlas, state: "stopped", leases: [] });
    }) as typeof fetch);
    const user = userEvent.setup();
    const idle = { ...atlas, state: "idle" as const, leases: [] };
    const { unmount } = renderWithProviders(<StopDialog computer={idle} defaultSnapshot conversations={new Map()} mayForce open onClose={() => {}} />);
    const dialog = await screen.findByRole("dialog", { name: "Stop atlas-01?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    // Navigating away while the policy is read again: nothing was sent yet, and nothing is afterwards.
    unmount();
    await act(async () => policy(Response.json({ maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 })));
    await settle();
    expect(reached).toEqual([]);
  });

  it("tells of a failure of a stop already sent after the dialog was closed", async () => {
    let answer!: (r: Response) => void;
    serve(() => new Promise<Response>((r) => (answer = r)));
    const { user, dialog } = await openStop();
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await act(async () => {
      await Promise.resolve();
    });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await screen.findByText("The stop request for atlas-01 was already sent, so it may still stop.");
    await act(async () => answer(apiError(409, "not_running", "The computer powered off but saving its disk failed.")));
    expect(await screen.findByText("The computer powered off but saving its disk failed.")).toBeTruthy();
  });
});
