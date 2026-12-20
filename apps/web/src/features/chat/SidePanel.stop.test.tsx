/** The chat side panel's Stop goes through the same StopDialog as the Computers page. */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders, testMember } from "../../test/render.tsx";
import { apiError, fakeApi, type FakeRequest } from "../computers/testApi.ts";
import { DirectPanel } from "./SidePanel.tsx";

const juno = {
  id: "b_juno", name: "Juno", role: "", instructions: "", color: "#3867C8", glyph: "circle",
  routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
  computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
  canMessage: "all", requireApprovalFor: [], createdAt: 0, updatedAt: 0,
} as Bot;
const computer: Computer = {
  id: "cmp_juno", botId: "b_juno", name: "juno-01", state: "ready", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [],
  startedAt: Date.now() - 60_000, createdAt: 0, updatedAt: 0,
};

/** The fake server behind a network switch: while it is off, requests fail the way fetch does offline. */
function serve(stop: (req: FakeRequest) => unknown, snapshotOnShutdown = false) {
  let online = true;
  const stops: FakeRequest[] = [];
  const api = fakeApi({
    "GET /api/coordinator/policy": { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 },
  });
  const inner = api.fetch.getMockImplementation()!;
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Failed to fetch");
    const url = new URL(String(input), "http://test");
    if (init?.method === "POST" && url.pathname === "/api/computers/cmp_juno/stop") {
      const req: FakeRequest = {
        method: "POST",
        path: url.pathname,
        query: url.searchParams,
        body: typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined,
        headers: {},
      };
      stops.push(req);
      const out = await stop(req);
      return out instanceof Response ? out : Response.json(out);
    }
    return inner(input, init);
  }) as typeof fetch);
  const network = async (on: boolean) => {
    online = on;
    await act(async () => onlineManager.setOnline(on));
  };
  return { stops, network };
}

async function openStop(viewer?: typeof testMember, bot: Bot = juno) {
  const user = userEvent.setup();
  renderWithProviders(<DirectPanel bot={bot} computer={computer} computerLoading={false} conversationId="conv_juno" />, undefined, viewer && { viewer });
  const card = await screen.findByRole("region", { name: "Computer" });
  const stop = within(card).getByRole("button", { name: "Stop" }) as HTMLButtonElement;
  await vi.waitFor(() => expect(stop.disabled).toBe(false));
  await user.click(stop);
  const dialog = await screen.findByRole("dialog", { name: "Stop juno-01?" });
  return { user, dialog };
}

const stopped = { ...computer, state: "stopped" as const, leases: [], lastSnapshot: { key: "snap", at: 1, bytes: 1 } };
const leased = () => apiError(409, "leased", "The computer has active leases.");

afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("Stop in the chat side panel", () => {
  it("asks first, and Cancel sends nothing", async () => {
    const { stops } = serve(() => stopped);
    const { user, dialog } = await openStop();
    expect(stops).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Stop juno-01?" })).toBeNull();
    expect(stops).toEqual([]);
  });

  it("offers the snapshot choice, defaulting to the fleet policy, and sends what was chosen", async () => {
    const { stops } = serve(() => stopped, false);
    const { user, dialog } = await openStop();
    const box = within(dialog).getByRole("checkbox", { name: /Save a snapshot first/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("juno-01 stopped.")).toBeTruthy();
    expect(stops.map((r) => r.body)).toEqual([{ force: false, snapshot: true }]);
  });

  it("sends nothing later when a Stop pressed offline is cancelled", async () => {
    const { stops, network } = serve(() => stopped);
    const { user, dialog } = await openStop();
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/Could not reach the Botyard server/);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await network(true);
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(stops).toEqual([]);
  });

  it("sends no forced stop later when a Force stop pressed offline is cancelled", async () => {
    const { stops, network } = serve((req) => ((req.body as { force: boolean }).force ? stopped : leased()));
    const { user, dialog } = await openStop();
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await within(dialog).findByText(/It is in use\./);
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Force stop" }));
    expect(await within(dialog).findByText(/Could not reach the Botyard server/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await network(true);
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(stops.map((r) => r.body)).toEqual([{ force: false, snapshot: false, expect: { snapshotOnShutdown: false } }]);
  });

  it("does not offer a forced stop to a member on someone else's bot", async () => {
    serve(leased);
    const { user, dialog } = await openStop(testMember, { ...juno, createdBy: "u_other" });
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await within(dialog).findByText(/Only the bot's creator or an admin can force it to stop\./)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Force stop" })).toBeNull();
  });

  it("keeps the dialog mounted when live state changes to stopping mid-request, shows the result, and does not reopen when running again", async () => {
    let answer!: (r: Response) => void;
    serve(() => new Promise<Response>((r) => (answer = r)), true);
    let setLive!: (c: Computer) => void;
    function LivePanel() {
      const [live, set] = useState<Computer>(computer);
      setLive = set;
      return <DirectPanel bot={juno} computer={live} computerLoading={false} conversationId="conv_juno" />;
    }
    const user = userEvent.setup();
    renderWithProviders(<LivePanel />);
    const card = await screen.findByRole("region", { name: "Computer" });
    const stopBtn = within(card).getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    await vi.waitFor(() => expect(stopBtn.disabled).toBe(false));
    await user.click(stopBtn);
    const dialog = await screen.findByRole("dialog", { name: "Stop juno-01?" });

    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(answer).toBeDefined());

    // A live `computer.changed` event moves the computer to `stopping` before the POST returns.
    await act(async () => setLive({ ...computer, state: "stopping" }));
    expect(screen.getByRole("dialog", { name: "Stop juno-01?" })).toBe(dialog);

    // The stop fails with a snapshot error: the still-mounted dialog shows it directly.
    await act(async () => answer(apiError(500, "internal", "The computer powered off but its snapshot failed.")));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("The computer powered off but its snapshot failed.");

    // Closing resets stop state, so when the computer later runs again no dialog pops open.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Stop juno-01?" })).toBeNull();
    await act(async () => setLive({ ...computer, state: "ready" }));
    expect(screen.queryByRole("dialog", { name: "Stop juno-01?" })).toBeNull();
  });

  it("closes on success after a live stopping update and does not reopen when running again", async () => {
    let answer!: (r: Response) => void;
    serve(() => new Promise<Response>((r) => (answer = r)), false);
    let setLive!: (c: Computer) => void;
    function LivePanel() {
      const [live, set] = useState<Computer>(computer);
      setLive = set;
      return <DirectPanel bot={juno} computer={live} computerLoading={false} conversationId="conv_juno" />;
    }
    const user = userEvent.setup();
    renderWithProviders(<LivePanel />);
    const card = await screen.findByRole("region", { name: "Computer" });
    const stopBtn = within(card).getByRole("button", { name: "Stop" }) as HTMLButtonElement;
    await vi.waitFor(() => expect(stopBtn.disabled).toBe(false));
    await user.click(stopBtn);
    const dialog = await screen.findByRole("dialog", { name: "Stop juno-01?" });

    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(answer).toBeDefined());

    await act(async () => setLive({ ...computer, state: "stopping" }));
    expect(screen.getByRole("dialog", { name: "Stop juno-01?" })).toBe(dialog);

    await act(async () => answer(Response.json(stopped)));
    expect(await screen.findByText("juno-01 stopped.")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Stop juno-01?" })).toBeNull();

    // When the computer later starts and runs again, stopOpen was cleared so nothing pops open.
    await act(async () => setLive({ ...computer, state: "ready" }));
    expect(screen.queryByRole("dialog", { name: "Stop juno-01?" })).toBeNull();
  });
});
