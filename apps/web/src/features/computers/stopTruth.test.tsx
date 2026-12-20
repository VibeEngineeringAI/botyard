/**
 * Stop tells the truth about snapshots, against a small in-memory coordinator:
 * a policy changed in another tab is noticed before anything is sent, and
 * "stopped" is said only when the answer shows the outcome that was asked for.
 */
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Computer, CoordinatorPolicy, StopExpectation, StopOutcome } from "@botyard/core";

type StopBody = { force?: boolean; snapshot?: boolean; expect?: StopExpectation };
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
  const policy: CoordinatorPolicy = { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 };
  const fleet = new Map<string, Computer>([
    ["cmp_pike", { id: "cmp_pike", botId: "b_pike", name: "pike-01", state: "idle", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [], startedAt: 0, createdAt: 0, updatedAt: 0 }],
  ]);
  const state = { policy, fleet, uploadFails, legacy: false, snapshotCurrent: false, uploads: 0, stops: [] as { id: string; body: StopBody }[] };
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://test").pathname;
    const stop = /^\/api\/computers\/([^/]+)\/stop$/.exec(path);
    if (init?.method === "POST" && stop) {
      const id = stop[1]!;
      const body = JSON.parse(String(init.body)) as StopBody;
      state.stops.push({ id, body });
      const c = fleet.get(id)!;
      // `legacy`: a server from before the stop answer carried `outcome`.
      const answer = (computer: Computer, outcome: StopOutcome) => Response.json(state.legacy ? computer : { ...computer, outcome });
      // The preconditions, checked where the coordinator checks them.
      const refuse = (code: string, message: string) => Response.json({ error: { code, message } }, { status: 409 });
      // A server from before `expect` drops the unknown field and checks nothing.
      if (state.legacy) delete body.expect;
      if (body.expect?.state && !body.expect.state.includes(c.state)) return refuse("state_changed", `The computer is now ${c.state}. Nothing was stopped.`);
      if (c.state === "stopped" || c.state === "failed") return answer(c, { stopped: false, snapshot: "none" });
      if (body.expect?.snapshotOnShutdown !== undefined && body.expect.snapshotOnShutdown !== state.policy.snapshotOnShutdown) {
        return refuse("policy_changed", "Snapshot on shutdown changed. Nothing was stopped.");
      }
      if (body.snapshot ?? state.policy.snapshotOnShutdown) {
        if (state.snapshotCurrent && c.lastSnapshot) {
          fleet.set(id, { ...c, state: "stopped" });
          return answer(fleet.get(id)!, { stopped: true, snapshot: "current" });
        }
        state.uploads++;
        if (state.uploadFails) {
          fleet.set(id, { ...c, state: "failed", error: "The computer powered off but its snapshot failed." });
          return Response.json({ error: { code: "internal", message: "The computer powered off but its snapshot failed." } }, { status: 500 });
        }
        fleet.set(id, { ...c, state: "stopped", lastSnapshot: { key: `snap-${state.uploads}`, at: 1, bytes: 1 } });
        return answer(fleet.get(id)!, { stopped: true, snapshot: "saved" });
      }
      fleet.set(id, { ...c, state: "stopped" });
      return answer(fleet.get(id)!, { stopped: true, snapshot: "none" });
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
    expect(within(dialog).getByText(/snapshots off/)).toBeTruthy();
    server.policy = { ...server.policy, snapshotOnShutdown: true };

    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/snapshots on shutdown are now on\. Nothing was sent\./);
    expect(within(dialog).getByText("Each one saves a snapshot first, as the policy says.")).toBeTruthy();
    expect(server.stops).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
    expect(server.stops).toEqual([{ id: "cmp_pike", body: { snapshot: true, expect: { state: ["idle"], snapshotOnShutdown: true } } }]);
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
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/snapshots on shutdown are now on\. Nothing was sent\./);
    expect(box.checked).toBe(true);
    expect(server.stops).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("pike-01 stopped.")).toBeTruthy();
    expect(server.stops).toEqual([{ id: "cmp_pike", body: { force: false, snapshot: true, expect: { snapshotOnShutdown: true } } }]);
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
    expect(await screen.findByText("No stop finished as asked. Did not stop: pike-01: The computer powered off but its snapshot failed.")).toBeTruthy();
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
    expect(await screen.findByText("No computers stopped. Left alone because no longer idle: pike-01.")).toBeTruthy();
    expect(server.uploads).toBe(0);
  });
});

describe("the stop answer's outcome", () => {
  const stopPike = async () => {
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    return dialog;
  };
  const oldSnapshot = { key: "snap-old", at: 1, bytes: 1 };

  it("an existing snapshot that still holds the disk counts as saved", async () => {
    const server = coordinator({ snapshotOnShutdown: true });
    server.snapshotCurrent = true;
    server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, lastSnapshot: oldSnapshot });
    await stopPike();
    expect(await screen.findByText("pike-01 stopped.")).toBeTruthy();
    expect(server.uploads).toBe(0);
  });

  it("a computer stopped elsewhere, with an old snapshot, is not reported as stopped with a snapshot", async () => {
    const server = coordinator({ snapshotOnShutdown: true });
    server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, lastSnapshot: oldSnapshot });
    const inner = getFetch();
    // Stopped elsewhere between the page loading and this request landing.
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, state: "stopped" });
      return inner(input, init);
    }) as typeof fetch);
    const dialog = await stopPike();
    expect((await within(dialog).findByRole("alert")).textContent).toBe("pike-01 was already stopped, so this request did nothing and no snapshot was saved.");
    expect(screen.queryByText("pike-01 stopped.")).toBeNull();
    expect(server.uploads).toBe(0);
  });

  it("without an outcome (an older server), falls back to the computer's state and snapshot", async () => {
    const server = coordinator({ snapshotOnShutdown: true });
    server.legacy = true;
    await stopPike();
    expect(await screen.findByText("pike-01 stopped.")).toBeTruthy();
    expect(server.uploads).toBe(1);
  });
});

describe("changes the coordinator catches when it accepts the stop", () => {
  /** Runs `change` on the server just before each stop request reaches it, after the client's own checks. */
  const beforeStop = (change: () => void) => {
    const inner = getFetch();
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") change();
      return inner(input, init);
    }) as typeof fetch);
  };
  const stopAllIdle = async () => {
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    return { user, dialog };
  };

  it("Stop all idle leaves alone a computer that stopped being idle after the check", async () => {
    const server = coordinator();
    beforeStop(() => server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, state: "busy" }));
    await stopAllIdle();
    expect(await screen.findByText("No computers stopped. Left alone because no longer idle: pike-01.")).toBeTruthy();
    expect(server.fleet.get("cmp_pike")!.state).toBe("busy");
  });

  it("Stop all idle does not stop with a snapshot choice the policy no longer has", async () => {
    const server = coordinator({ snapshotOnShutdown: false });
    beforeStop(() => (server.policy = { ...server.policy, snapshotOnShutdown: true }));
    await stopAllIdle();
    expect(await screen.findByText("No computers stopped. Not stopped because the snapshot policy changed: pike-01.")).toBeTruthy();
    expect(server.fleet.get("cmp_pike")!.state).toBe("idle");
  });

  it("Stop all idle says a stop whose answer was lost may have happened", async () => {
    const server = coordinator();
    const inner = getFetch();
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return inner(input, init);
      await inner(input, init); // It reached the coordinator and stopped pike; the answer never came back.
      throw new TypeError("Failed to fetch");
    }) as typeof fetch);
    await stopAllIdle();
    expect(await screen.findByText("No stop finished as asked. No answer from the server for pike-01, so it may have stopped.")).toBeTruthy();
    expect(server.fleet.get("cmp_pike")!.state).toBe("stopped");
  });

  it("Stop on one computer follows a policy change that landed after its own re-read", async () => {
    const server = coordinator({ snapshotOnShutdown: false });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    beforeStop(() => (server.policy = { ...server.policy, snapshotOnShutdown: true }));
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/snapshots on shutdown are now on\. The coordinator refused the stop, so nothing was stopped\./);
    expect((within(dialog).getByRole("checkbox", { name: /Save a snapshot first/ }) as HTMLInputElement).checked).toBe(true);
    expect(server.fleet.get("cmp_pike")!.state).toBe("idle");
  });

  it("Stop on one computer stopped elsewhere meanwhile says it was already stopped, not that this stopped it", async () => {
    const server = coordinator({ snapshotOnShutdown: false });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    beforeStop(() => server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, state: "stopped" }));
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("pike-01 was already stopped.")).toBeTruthy();
    expect(screen.queryByText("pike-01 stopped.")).toBeNull();
  });

  it("an older server whose answer keeps the snapshot from before the stop is not taken as a new snapshot", async () => {
    const server = coordinator({ snapshotOnShutdown: true });
    server.legacy = true;
    server.snapshotCurrent = true;
    server.fleet.set("cmp_pike", { ...server.fleet.get("cmp_pike")!, lastSnapshot: { key: "snap-old", at: 1, bytes: 1 } });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("pike-01 stopped, but the server did not confirm that a snapshot was saved.");
    expect(screen.queryByText("pike-01 stopped.")).toBeNull();
  });
});

describe("second review", () => {
  it("a stop refused for a policy change after the dialog was closed is still reported", async () => {
    const server = coordinator({ snapshotOnShutdown: false });
    const { user, table } = await page();
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop pike-01?" });
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const inner = getFetch();
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        server.policy = { ...server.policy, snapshotOnShutdown: true };
        await held;
      }
      return inner(input, init);
    }) as typeof fetch);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(server.policy.snapshotOnShutdown).toBe(true));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await act(async () => answer());
    expect(await screen.findByText("pike-01 was not stopped: the snapshot policy changed.")).toBeTruthy();
    expect(server.fleet.get("cmp_pike")!.state).toBe("idle");
  });

  it("Stop all idle treats a gateway timeout as a stop that may have happened", async () => {
    const server = coordinator();
    const inner = getFetch();
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return inner(input, init);
      await inner(input, init);
      return new Response("upstream timed out", { status: 504 });
    }) as typeof fetch);
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("No stop finished as asked. No answer from the server for pike-01, so it may have stopped.")).toBeTruthy();
    expect(server.fleet.get("cmp_pike")!.state).toBe("stopped");
  });

  it("a double press of Stop all idle starts one attempt, and Cancel reaches it", async () => {
    const server = coordinator();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const inner = getFetch();
    let lists = 0;
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET" && new URL(String(input), "http://test").pathname === "/api/computers" && ++lists > 1) await held;
      return inner(input, init);
    }) as typeof fetch);
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    const stop = within(dialog).getByRole("button", { name: "Stop 1" });
    await act(async () => {
      stop.click();
      stop.click();
    });
    // The page's own load, then one server check: the second press started nothing.
    expect(lists).toBe(2);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await act(async () => release());
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(server.stops).toEqual([]);
  });
});
