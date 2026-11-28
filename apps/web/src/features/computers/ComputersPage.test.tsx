import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Computer, CoordinatorPolicy } from "@botyard/core";
import { applyEventToCache } from "../../lib/events.ts";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { ComputersPage } from "./ComputersPage.tsx";
import { apiError, fakeApi } from "./testApi.ts";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const bot = (id: string, name: string): Bot =>
  ({
    id,
    name,
    role: "",
    instructions: "",
    color: "#3867C8",
    glyph: "circle",
    routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
    computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
    canMessage: "all",
    requireApprovalFor: [],
    createdAt: 0,
    updatedAt: 0,
  }) as Bot;
const policy: CoordinatorPolicy = { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120, autoUpdateIdle: true, autoUpdateMaxDiskMiB: 2048 };
const computers: Computer[] = [
  {
    id: "cmp_pike", botId: "b_pike", name: "pike-01", state: "idle", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [],
    startedAt: NOW - 1_083_000, idleSince: NOW - 252_000, shutdownAt: NOW + 348_000, createdAt: 0, updatedAt: 0,
  },
  {
    id: "cmp_atlas", botId: "b_atlas", name: "atlas-01", state: "busy", provider: "mock", memoryMiB: 256, distro: "alpine",
    leases: [{ id: "l1", holder: "chat:conv_1", acquiredAt: NOW - 10_000, expiresAt: NOW + 110_000 }],
    startedAt: NOW - 3_600_000, createdAt: 0, updatedAt: 0,
  },
  {
    id: "cmp_wren", botId: "b_wren", name: "wren-01", state: "failed", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [],
    error: "The computer failed to boot.", createdAt: 0, updatedAt: 0,
  },
];

function serve(overrides: Record<string, unknown> = {}) {
  return fakeApi({
    "GET /api/computers": { items: computers },
    "GET /api/coordinator/policy": policy,
    "GET /api/bots": { items: [bot("b_pike", "Pike"), bot("b_atlas", "Atlas"), bot("b_wren", "Wren")] },
    "GET /api/conversations/conv_1": { id: "conv_1", kind: "direct", title: "Launch planning", botIds: ["b_atlas"] },
    "GET /api/computers/events": { items: [{ id: "e1", computerId: "cmp_pike", botId: "b_pike", type: "idle", at: NOW - 252_000, detail: "lease released" }] },
    ...overrides,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  setFetch((...a) => globalThis.fetch(...a));
});

describe("ComputersPage", () => {
  it("shows capacity, lease holders, errors, and a live shutdown countdown", async () => {
    const api = serve();
    const { client } = renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    expect(screen.getByRole("heading", { level: 1, name: "Computers" })).toBeTruthy();
    expect(screen.getByRole("meter", { name: "Running computers" }).getAttribute("aria-valuetext")).toBe("2 of 4 running");
    const pike = within(table).getByText("pike-01").closest("tr")!;
    // Real time trickles on under shouldAdvanceTime, so allow a second of drift.
    const seconds = () => {
      const [m, s] = within(pike).getByLabelText(/^Shuts down in \d+:\d\d$/).textContent!.split(":").map(Number);
      return m! * 60 + s!;
    };
    expect(seconds()).toBeGreaterThanOrEqual(347);
    expect(seconds()).toBeLessThanOrEqual(348);
    expect(within(pike).getByText("idle 4m 12s")).toBeTruthy();
    const atlas = within(table).getByText("atlas-01").closest("tr")!;
    expect(await within(atlas).findByRole("link", { name: "Launch planning" })).toBeTruthy();
    expect(within(atlas).getByText(/^expires in 1m (49|50)s$/)).toBeTruthy();
    expect(within(table).getByText("The computer failed to boot.")).toBeTruthy();

    applyEventToCache(client, { type: "conversation.changed", conversationId: "conv_1" });
    const before = seconds();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(api.calls.filter((call) => call.path.startsWith("/api/conversations")).map((call) => call.path)).toEqual(["/api/conversations/conv_1"]);
    expect(before - seconds()).toBeGreaterThanOrEqual(3);
    expect(before - seconds()).toBeLessThanOrEqual(4);
    expect(within(atlas).getByText(/^expires in 1m 4[67]s$/)).toBeTruthy();
  });

  it("offers a forced stop only after the server says the computer is leased", async () => {
    let attempts = 0;
    const api = serve({
      "POST /api/computers/cmp_atlas/stop": (r: { body: { force?: boolean } }) => {
        attempts++;
        return r.body.force ? { ...computers[1], state: "stopped", leases: [] } : apiError(409, "leased", "The computer has active leases.");
      },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    await user.click(within(within(table).getByText("atlas-01").closest("tr")!).getByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop atlas-01?" });
    expect(within(dialog).queryByRole("button", { name: "Force stop" })).toBeNull();
    await user.click(within(dialog).getByRole("checkbox", { name: /Save a snapshot first/ }));
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await within(dialog).findByText(/Held by chat “Launch planning”/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Force stop" }));
    await vi.waitFor(() => expect(attempts).toBe(2));
    const bodies = api.calls.filter((c) => c.path === "/api/computers/cmp_atlas/stop").map((c) => c.body);
    expect(bodies).toEqual([
      { force: false, snapshot: false },
      { force: true, snapshot: false },
    ]);
  });

  it("offers an update only where a newer image is available, and forces it after the server says it is leased", async () => {
    const outdated = computers.map((c) => (c.id === "cmp_atlas" ? { ...c, image: "alpine-chromium:d108a1442cee06df", updateAvailable: true } : { ...c, image: "debian:v0.2.0" }));
    const api = serve({
      "GET /api/computers": { items: outdated },
      "POST /api/computers/cmp_atlas/update": (r: { body: { force?: boolean } }) =>
        r.body.force ? { outcome: "updated", computer: { ...outdated[1], state: "idle", leases: [], updateAvailable: false } } : apiError(409, "leased", "The computer is in use."),
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    const pike = within(table).getByText("pike-01").closest("tr")!;
    expect(within(pike).queryByText("New image")).toBeNull();
    expect(within(pike).queryByRole("button", { name: "Update" })).toBeNull();
    expect(within(pike).getByText(/Debian v0\.2\.0/)).toBeTruthy();
    const atlas = within(table).getByText("atlas-01").closest("tr")!;
    expect(within(atlas).getByText("New image")).toBeTruthy();
    expect(within(atlas).getByText(/Chromium image d108a144/)).toBeTruthy();
    await user.click(within(atlas).getByRole("button", { name: "Update" }));
    const dialog = await screen.findByRole("dialog", { name: "Update atlas-01?" });
    expect(within(dialog).queryByRole("button", { name: "Force update" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Update" }));
    expect(await within(dialog).findByText(/Held by chat “Launch planning”/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Force update" }));
    expect(await screen.findByText("atlas-01 restarted onto the new image.")).toBeTruthy();
    expect(api.calls.filter((c) => c.path.endsWith("/update")).map((c) => c.body)).toEqual([{ force: false }, { force: true }]);
  });

  it("shows the error when a forced update fails instead of keeping the in-use notice", async () => {
    const outdated = computers.map((c) => (c.id === "cmp_atlas" ? { ...c, image: "alpine-chromium:d108a1442cee06df", updateAvailable: true } : c));
    serve({
      "GET /api/computers": { items: outdated },
      "POST /api/computers/cmp_atlas/update": (r: { body: { force?: boolean } }) =>
        r.body.force
          ? apiError(502, "backup_failed", "Could not back up the disk before updating.")
          : apiError(409, "leased", "The computer is in use."),
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    const atlas = within(table).getByText("atlas-01").closest("tr")!;
    await user.click(within(atlas).getByRole("button", { name: "Update" }));
    const dialog = await screen.findByRole("dialog", { name: "Update atlas-01?" });
    await user.click(within(dialog).getByRole("button", { name: "Update" }));
    expect(await within(dialog).findByText("It is in use.")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Force update" }));
    expect(await within(dialog).findByText("Could not back up the disk before updating.")).toBeTruthy();
    expect(within(dialog).queryByText("It is in use.")).toBeNull();
  });

  it("lists a computer's backups and restores one only once it is stopped", async () => {
    const backup = { id: "bak_1", computerId: "cmp_wren", at: NOW - 3_600_000, image: "alpine-chromium:4289d0616f29e794", bytes: 2_147_483_648, storedBytes: 52_000_000 };
    const api = serve({
      "GET /api/computers/cmp_pike/backups": { configured: true, retentionDays: 14, items: [{ ...backup, computerId: "cmp_pike" }] },
      "GET /api/computers/cmp_wren/backups": { configured: true, retentionDays: 7, items: [backup] },
      "POST /api/computers/cmp_wren/backups/bak_1/restore": { ...computers[2], state: "stopped" },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "More actions for pike-01" }));
    await user.click(screen.getByRole("menuitem", { name: "Backups…" }));
    let dialog = await screen.findByRole("dialog", { name: "Backups of pike-01" });
    expect(await within(dialog).findByText("Stop the computer to restore a backup.")).toBeTruthy();
    expect(within(dialog).getByText("Backups are kept for 14 days.")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Restore" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Close" }));

    await user.click(within(within(table).getByText("wren-01").closest("tr")!).getByRole("button", { name: "More actions for wren-01" }));
    await user.click(screen.getByRole("menuitem", { name: "Backups…" }));
    dialog = await screen.findByRole("dialog", { name: "Backups of wren-01" });
    expect(await within(dialog).findByText(/Chromium image 4289d061/)).toBeTruthy();
    expect(within(dialog).getByText("Backups are kept for 7 days.")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText("wren-01 starts from the backup next time.")).toBeTruthy();
    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/computers/cmp_wren/backups/bak_1/restore"]);
  });

  it("shows retentionDays with singular/plural and omits it when absent", async () => {
    serve({
      "GET /api/computers/cmp_pike/backups": { configured: true, retentionDays: 1, items: [] },
      "GET /api/computers/cmp_wren/backups": { configured: true, items: [] },
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    await user.click(within(within(table).getByText("pike-01").closest("tr")!).getByRole("button", { name: "More actions for pike-01" }));
    await user.click(screen.getByRole("menuitem", { name: "Backups…" }));
    let dialog = await screen.findByRole("dialog", { name: "Backups of pike-01" });
    expect(await within(dialog).findByText("No backups. One is taken before each update. Backups are kept for 1 day.")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));

    await user.click(within(within(table).getByText("wren-01").closest("tr")!).getByRole("button", { name: "More actions for wren-01" }));
    await user.click(screen.getByRole("menuitem", { name: "Backups…" }));
    dialog = await screen.findByRole("dialog", { name: "Backups of wren-01" });
    expect(await within(dialog).findByText("No backups. One is taken before each update.")).toBeTruthy();
    expect(within(dialog).queryByText(/kept for/i)).toBeNull();
  });

  it("says when the server keeps no backups", async () => {
    serve({ "GET /api/computers/cmp_wren/backups": { configured: false, items: [] } });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    await user.click(within(within(table).getByText("wren-01").closest("tr")!).getByRole("button", { name: "More actions for wren-01" }));
    await user.click(screen.getByRole("menuitem", { name: "Backups…" }));
    const dialog = await screen.findByRole("dialog", { name: "Backups of wren-01" });
    expect(await within(dialog).findByText("This server has no backup bucket, so updates keep no backups.")).toBeTruthy();
  });

  it("offers no Start or command on an archived bot's computer, and says why", async () => {
    const archivedWren = { ...bot("b_wren", "Wren"), archived: { at: NOW - 1000, by: "u_ada", byName: "Ada", purgeAt: NOW + 86_400_000 } };
    serve({ "GET /api/bots": { items: [bot("b_pike", "Pike"), bot("b_atlas", "Atlas"), archivedWren] } });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    const wren = within(table).getByText("wren-01").closest("tr")!;
    expect(await within(wren).findByText("Wren is archived")).toBeTruthy();
    expect(within(wren).queryByRole("button", { name: "Start" })).toBeNull();
    await user.click(within(wren).getByRole("button", { name: "More actions for wren-01" }));
    expect((screen.getByRole("menuitem", { name: /Run a command… Restore the archived bot first/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  describe("as a member", () => {
    const asMember = computers.map((c) => ({ ...c, leases: c.leases.map((l) => ({ ...l, holder: "in-use" })) }));

    it("says the computer is shared, and shows lease holders only as in use", async () => {
      serve({ "GET /api/computers": { items: asMember } });
      renderWithProviders(<ComputersPage />, undefined, { viewer: testMember });
      const table = await screen.findByRole("table", { name: "Computers" });
      expect(screen.getByRole("note").textContent).toMatch(/shared by everyone who uses that bot\. Files you or the bot put on it are visible to them/);
      const atlas = within(table).getByText("atlas-01").closest("tr")!;
      expect(within(atlas).getByText("In use")).toBeTruthy();
      expect(within(atlas).queryByRole("link")).toBeNull();
      expect(within(atlas).queryByText(/in-use/)).toBeNull();
      // The fleet policy can only be changed by an admin, so it isn't offered.
      expect(screen.queryByRole("button", { name: "Save policy" })).toBeNull();
    });

    it("does not offer a forced stop on a bot they did not create", async () => {
      const api = serve({
        "GET /api/computers": { items: asMember },
        "GET /api/bots": { items: [bot("b_pike", "Pike"), { ...bot("b_atlas", "Atlas"), createdBy: "u_other" }, bot("b_wren", "Wren")] },
        "POST /api/computers/cmp_atlas/stop": () => apiError(409, "leased", "The computer has active leases."),
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderWithProviders(<ComputersPage />, undefined, { viewer: testMember });
      const table = await screen.findByRole("table", { name: "Computers" });
      await user.click(within(within(table).getByText("atlas-01").closest("tr")!).getByRole("button", { name: "Stop" }));
      const dialog = await screen.findByRole("dialog", { name: "Stop atlas-01?" });
      await user.click(within(dialog).getByRole("button", { name: "Stop" }));
      expect(await within(dialog).findByText(/Someone is using it right now\. Try again when it's free\. Only the bot's creator or an admin can force it to stop\./)).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Force stop" })).toBeNull();
      expect(api.calls.filter((c) => c.path.endsWith("/stop")).map((c) => c.body)).toEqual([{ force: false, snapshot: true }]);
    });

    it("offers a forced stop on their own bot's computer", async () => {
      serve({
        "GET /api/computers": { items: asMember },
        "GET /api/bots": { items: [bot("b_pike", "Pike"), { ...bot("b_atlas", "Atlas"), createdBy: testMember.id }, bot("b_wren", "Wren")] },
        "POST /api/computers/cmp_atlas/stop": () => apiError(409, "leased", "The computer has active leases."),
      });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderWithProviders(<ComputersPage />, undefined, { viewer: testMember });
      const table = await screen.findByRole("table", { name: "Computers" });
      await user.click(within(within(table).getByText("atlas-01").closest("tr")!).getByRole("button", { name: "Stop" }));
      const dialog = await screen.findByRole("dialog", { name: "Stop atlas-01?" });
      await user.click(within(dialog).getByRole("button", { name: "Stop" }));
      expect(await within(dialog).findByRole("button", { name: "Force stop" })).toBeTruthy();
    });
  });
});
