/**
 * "Stop all idle" on /computers stops only what the user confirmed: the ids
 * listed when Stop was pressed, with the snapshot option shown then, and only
 * those of them still idle on the server. A computer that turns idle later is
 * never added.
 */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Computer, ComputerState } from "@botyard/core";
import { applyEventToCache } from "../../lib/events.ts";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ComputersPage } from "./ComputersPage.tsx";

const computer = (id: string, botId: string, name: string, state: ComputerState): Computer => ({
  id, botId, name, state, provider: "mock", memoryMiB: 256, distro: "alpine", leases: [], startedAt: 0, createdAt: 0, updatedAt: 0,
});
const bot = (id: string, name: string) =>
  ({
    id, name, role: "", instructions: "", color: "#3867C8", glyph: "circle",
    routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
    computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
    canMessage: "all", requireApprovalFor: [], createdAt: 0, updatedAt: 0,
  }) as Bot;

/** A fleet on a fake server: pike idle, juno busy. `set` changes a computer's state on the server only. */
function serve(snapshotOnShutdown = false) {
  let online = true;
  let lists = 0;
  let policies = 0;
  const signals: { list?: AbortSignal | null; policy?: AbortSignal | null; stops: (AbortSignal | null | undefined)[] } = { stops: [] };
  const fleet = new Map([
    ["cmp_pike", computer("cmp_pike", "b_pike", "pike-01", "idle")],
    ["cmp_juno", computer("cmp_juno", "b_juno", "juno-01", "busy")],
  ]);
  const stops: { id: string; body: unknown }[] = [];
  // While a hold is set, the next request of that kind waits for `release()`. A held
  // GET answers even if the client aborted it, as a server that already replied would.
  const holds: { list?: Promise<void>; policy?: Promise<void>; stop?: Promise<void> } = {};
  const hold = (kind: "list" | "policy" | "stop") => {
    let release!: () => void;
    holds[kind] = new Promise<void>((r) => (release = r));
    return async () => {
      delete holds[kind];
      await act(async () => release());
    };
  };
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Failed to fetch");
    const path = new URL(String(input), "http://test").pathname;
    const stop = /^\/api\/computers\/([^/]+)\/stop$/.exec(path);
    if (init?.method === "POST" && stop) {
      const id = decodeURIComponent(stop[1]!);
      stops.push({ id, body: JSON.parse(String(init.body)) });
      signals.stops.push(init.signal);
      if (holds.stop) await holds.stop;
      const asked = JSON.parse(String(init.body)) as { snapshot?: boolean };
      const before = fleet.get(id)!;
      const c = { ...before, state: "stopped" as const, lastSnapshot: asked.snapshot ? { key: `snap-${id}`, at: 1, bytes: 1 } : before.lastSnapshot };
      fleet.set(id, c);
      return Response.json(c);
    }
    if (path === "/api/computers" && holds.list) {
      const items = [...fleet.values()];
      lists++;
      signals.list = init?.signal;
      await holds.list;
      return Response.json({ items });
    }
    if (path === "/api/coordinator/policy" && holds.policy) {
      policies++;
      signals.policy = init?.signal;
      await holds.policy;
      return Response.json({ maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 });
    }
    const gets: Record<string, unknown> = {
      "/api/computers": { items: [...fleet.values()] },
      "/api/coordinator/policy": { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 },
      "/api/bots": { items: [bot("b_pike", "Pike"), bot("b_juno", "Juno")] },
    };
    return Response.json(gets[path] ?? { items: [] });
  }) as typeof fetch);
  return {
    stops,
    signals,
    hold,
    heldLists: () => lists,
    heldPolicies: () => policies,
    set: (id: string, state: ComputerState) => fleet.set(id, { ...fleet.get(id)!, state }),
    network: async (on: boolean) => {
      online = on;
      await act(async () => onlineManager.setOnline(on));
    },
  };
}

async function openStopIdle() {
  const user = userEvent.setup();
  const utils = renderWithProviders(<ComputersPage />);
  await screen.findByRole("table", { name: "Computers" });
  await user.click(screen.getByRole("button", { name: "Stop all idle" }));
  const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
  expect(within(dialog).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["pike-01"]);
  return { ...utils, user, dialog };
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 50)));

afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("Stop all idle", () => {
  it("confirmed offline, then Juno turns idle and the connection returns: stops nothing, and never Juno", async () => {
    const fleet = serve();
    const { user, dialog, client } = await openStopIdle();
    await fleet.network(false);
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    await settle();
    fleet.set("cmp_juno", "idle");
    await act(async () => applyEventToCache(client, { type: "computer.changed", computerId: "cmp_juno", state: "idle" }));
    await fleet.network(true);
    await settle();
    expect(fleet.stops).toEqual([]);
    expect(within(dialog).getByRole("alert").textContent).toMatch(/Nothing was stopped\. Could not reach the Botyard server/);
  });

  it("stops only the confirmed computers even when another turned idle before the request went out", async () => {
    const fleet = serve();
    const { user, dialog } = await openStopIdle();
    // The server already has Juno idle; the page has not heard yet.
    fleet.set("cmp_juno", "idle");
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
    expect(fleet.stops).toEqual([{ id: "cmp_pike", body: { snapshot: false, expect: { state: ["idle"], snapshotOnShutdown: false } } }]);
  });

  it("leaves a confirmed computer alone if it is no longer idle, and says so", async () => {
    const fleet = serve();
    const { user, dialog } = await openStopIdle();
    fleet.set("cmp_pike", "busy");
    fleet.set("cmp_juno", "idle");
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("No computers stopped. Left alone because no longer idle: pike-01.")).toBeTruthy();
    expect(fleet.stops).toEqual([]);
  });

  it("uses the snapshot option shown at confirmation", async () => {
    const fleet = serve(true);
    const { user, dialog } = await openStopIdle();
    expect(within(dialog).getByText("Each one saves a snapshot first, as the policy says.")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
    expect(fleet.stops).toEqual([{ id: "cmp_pike", body: { snapshot: true, expect: { state: ["idle"], snapshotOnShutdown: true } } }]);
  });

  describe("Cancel", () => {
    it("during the server check: aborts list and policy signals, sends no stop even when they answer later, and leaves the reopened dialog alone", async () => {
      const fleet = serve();
      const { user, dialog } = await openStopIdle();
      const releaseList = fleet.hold("list");
      const releasePolicy = fleet.hold("policy");
      await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
      await vi.waitFor(() => {
        expect(fleet.heldLists()).toBe(1);
        expect(fleet.heldPolicies()).toBe(1);
      });
      expect(fleet.signals.list?.aborted).toBe(false);
      expect(fleet.signals.policy?.aborted).toBe(false);
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(fleet.signals.list?.aborted).toBe(true);
      expect(fleet.signals.policy?.aborted).toBe(true);
      expect(await screen.findByText("Cancelled. No computers were stopped.")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Stop all idle" }));
      const reopened = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
      await releaseList();
      await releasePolicy();
      await settle();
      expect(fleet.stops).toEqual([]);
      expect(screen.getByRole("dialog", { name: "Stop all idle computers?" })).toBe(reopened);
      expect(within(reopened).queryByRole("alert")).toBeNull();
      expect((within(reopened).getByRole("button", { name: "Stop 1" }) as HTMLButtonElement).disabled).toBe(false);
      expect(screen.queryByText(/Stopped \d idle computer/)).toBeNull();
    });

    it("after the stops were sent: does not abort them, says they may still stop, reports the result, and leaves the reopened dialog alone", async () => {
      const fleet = serve();
      const { user, dialog } = await openStopIdle();
      const release = fleet.hold("stop");
      await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
      await vi.waitFor(() => expect(fleet.stops).toHaveLength(1));
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(fleet.signals.stops.every((s) => !s?.aborted)).toBe(true);
      expect(await screen.findByText("The stop requests were already sent, so those computers may still stop.")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Stop all idle" }));
      const reopened = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
      await release();
      expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
      expect(screen.getByRole("dialog", { name: "Stop all idle computers?" })).toBe(reopened);
      expect(within(reopened).queryByRole("alert")).toBeNull();
      expect(fleet.stops).toEqual([{ id: "cmp_pike", body: { snapshot: false, expect: { state: ["idle"], snapshotOnShutdown: false } } }]);
    });
  });
});
