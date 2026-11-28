import { onlineManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { useState } from "react";
import type { Bot, Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { ComputersPage } from "./ComputersPage.tsx";
import { ExecDrawer } from "./ExecDrawer.tsx";
import { resetExecSessions } from "./execSessions.ts";

const pike: Computer = {
  id: "cmp_pike", botId: "b_pike", name: "pike-01", state: "idle", provider: "mock", memoryMiB: 256, distro: "alpine", leases: [],
  startedAt: 0, idleSince: 0, createdAt: 0, updatedAt: 0,
};
const bot = (id: string, name: string) =>
  ({
    id, name, role: "", instructions: "", color: "#3867C8", glyph: "circle",
    routing: { primary: { provider: "p", model: "m" }, fallbacks: [] },
    computer: { enabled: true, autoStart: false, memoryMiB: 256, diskMiB: 2048, distro: "alpine", network: true },
    canMessage: "all", requireApprovalFor: [], createdAt: 0, updatedAt: 0,
  }) as Bot;

/**
 * A fake server whose POSTs wait until the test answers them, behind a network
 * switch: while it is off, requests fail the way fetch does offline.
 */
function serve() {
  let online = true;
  const posts: { path: string; answer: (body: unknown) => void }[] = [];
  const gets: Record<string, unknown> = {
    "/api/computers": { items: [pike] },
    "/api/coordinator/policy": { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 },
    "/api/bots": { items: [bot("b_pike", "Pike"), bot("b_wren", "Wren")] },
    "/api/computers/events": { items: [] },
  };
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Failed to fetch");
    const path = new URL(String(input), "http://test").pathname;
    if ((init?.method ?? "GET") === "GET") return Response.json(gets[path] ?? { items: [] });
    return new Promise<Response>((resolve) => posts.push({ path, answer: (body) => resolve(Response.json(body)) }));
  }) as typeof fetch);
  const network = async (on: boolean) => {
    online = on;
    await act(async () => onlineManager.setOnline(on));
  };
  return { posts, network };
}

const tick = () => act(async () => new Promise((r) => setTimeout(r, 50)));

afterEach(() => {
  resetExecSessions();
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("one-time computer actions", () => {
  it("Stop all idle offline says nothing was stopped, and sends nothing when the connection returns", async () => {
    const { posts, network } = serve();
    const user = userEvent.setup();
    renderWithProviders(<ComputersPage />);
    await screen.findByRole("table", { name: "Computers" });
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    await network(false);
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    // The check against the server fails first, so no stop is sent and the dialog stays to retry.
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/Nothing was stopped\. Could not reach the Botyard server/)
    await network(true);
    await tick();
    expect(posts).toEqual([]);
  });

  it("a cancelled Stop all idle neither closes the reopened dialog nor miscounts", async () => {
    const { posts } = serve();
    const user = userEvent.setup();
    renderWithProviders(<ComputersPage />);
    await screen.findByRole("table", { name: "Computers" });
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    let dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    await user.click(within(dialog).getByRole("button", { name: "Stop 1" }));
    await tick();
    expect(posts).toHaveLength(1);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("The stop requests were already sent, so those computers may still stop.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop all idle" }));
    dialog = await screen.findByRole("dialog", { name: "Stop all idle computers?" });
    await act(async () => posts[0]!.answer({ ...pike, state: "stopped", lastSnapshot: { key: "snap", at: 1, bytes: 1 } }));
    expect(await screen.findByText("Stopped 1 idle computer.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Stop all idle computers?" })).toBeTruthy();
    expect(posts).toHaveLength(1);
  });

  it("a cancelled Start does not close the reopened dialog when it finishes", async () => {
    const { posts } = serve();
    const user = userEvent.setup();
    renderWithProviders(<ComputersPage />);
    await screen.findByRole("table", { name: "Computers" });
    await user.click(screen.getByRole("button", { name: "Start computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    await user.click(within(dialog).getByRole("button", { name: "Start" }));
    await tick();
    expect(posts.map((p) => p.path)).toEqual(["/api/bots/b_wren/computer/start"]);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("The start request was already sent, so the computer may still boot.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Start computer" }));
    await screen.findByRole("dialog", { name: "Start a computer" });
    await act(async () => posts[0]!.answer({ ...pike, id: "cmp_wren", botId: "b_wren", name: "wren-01" }));
    expect(await screen.findByText("wren-01 is running.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Start a computer" })).toBeTruthy();
  });

  it("closing the command drawer while a command runs says it may still run", async () => {
    const { posts } = serve();
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button onClick={() => setOpen(false)}>Hide</button>
          <ExecDrawer computer={pike} open={open} onClose={() => setOpen(false)} />
        </>
      );
    }
    const user = userEvent.setup();
    renderWithProviders(<Harness />);
    await user.type(await screen.findByLabelText("Command"), "sleep 30");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await tick();
    expect(posts).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Hide", hidden: true }));
    expect(await screen.findByText("The command was already sent to pike-01, so it may still run. Reopen this drawer to see its output.")).toBeTruthy();
  });
});
