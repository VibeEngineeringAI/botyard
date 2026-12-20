import { onlineManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { useState } from "react";
import type { Bot, Computer } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { DirectPanel } from "../chat/SidePanel.tsx";
import { ComputersPage } from "./ComputersPage.tsx";
import { ExecDrawer } from "./ExecDrawer.tsx";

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
  const posts: { path: string; answer: (body: unknown) => void; respond: (res: Response) => void }[] = [];
  const computers: Computer[] = [pike];
  const gets: Record<string, () => unknown> = {
    "/api/computers": () => ({ items: [...computers] }),
    "/api/coordinator/policy": () => ({ maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 }),
    "/api/bots": () => ({ items: [bot("b_pike", "Pike"), bot("b_wren", "Wren")] }),
    "/api/bots/b_wren/capabilities": () => ({ skills: [], mcpServers: [] }),
    "/api/computers/events": () => ({ items: [] }),
  };
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) throw new TypeError("Failed to fetch");
    const path = new URL(String(input), "http://test").pathname;
    if ((init?.method ?? "GET") === "GET") return Response.json(gets[path]?.() ?? { items: [] });
    return new Promise<Response>((resolve) =>
      posts.push({ path, answer: (body) => resolve(Response.json(body)), respond: (res) => resolve(res) }),
    );
  }) as typeof fetch);
  const network = async (on: boolean) => {
    online = on;
    await act(async () => onlineManager.setOnline(on));
  };
  return { posts, computers, network };
}

const tick = () => act(async () => new Promise((r) => setTimeout(r, 50)));

afterEach(() => {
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

  it("disables Start for a bot whose start is still in flight after Cancel, then clears when it finishes", async () => {
    const { posts, computers } = serve();
    const user = userEvent.setup();
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });
    await user.click(screen.getByRole("button", { name: "Start computer" }));
    let dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    await user.click(within(dialog).getByRole("button", { name: "Start" }));
    await tick();
    expect(posts.map((p) => p.path)).toEqual(["/api/bots/b_wren/computer/start"]);

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Start computer" }));
    dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    const startBtn = within(dialog).getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    expect(within(dialog).getByText("Wren is already starting")).toBeTruthy();
    const hintId = startBtn.getAttribute("aria-describedby");
    expect(hintId && document.getElementById(hintId)?.textContent).toBe("Wren is already starting");

    // Answer the first start: Wren's computer is now running, and no second POST was sent.
    const wren: Computer = { ...pike, id: "cmp_wren", botId: "b_wren", name: "wren-01", state: "ready" };
    computers.push(wren);
    await act(async () => posts[0]!.answer(wren));
    expect(await screen.findByText("wren-01 is running.")).toBeTruthy();
    expect(await within(table).findByText("wren-01")).toBeTruthy();
    expect(within(dialog).queryByText("Wren is already starting")).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("re-enables Start in the reopened dialog when a cancelled start fails", async () => {
    const { posts } = serve();
    const user = userEvent.setup();
    renderWithProviders(<ComputersPage />);
    await screen.findByRole("table", { name: "Computers" });
    await user.click(screen.getByRole("button", { name: "Start computer" }));
    let dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    await user.click(within(dialog).getByRole("button", { name: "Start" }));
    await tick();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("button", { name: "Start computer" }));
    dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    const startBtn = within(dialog).getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    expect(within(dialog).getByText("Wren is already starting")).toBeTruthy();

    await act(async () => posts[0]!.respond(Response.json({ error: { code: "internal", message: "Boot failed." } }, { status: 500 })));
    await tick();
    expect((within(dialog).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(dialog).queryByText("Wren is already starting")).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("disables the row Start button after StartDialog starts and is cancelled, sending only one POST", async () => {
    const { posts, computers } = serve();
    const stoppedWren: Computer = { ...pike, id: "cmp_wren", botId: "b_wren", name: "wren-01", state: "stopped" };
    computers.push(stoppedWren);
    const user = userEvent.setup();
    renderWithProviders(<ComputersPage />);
    const table = await screen.findByRole("table", { name: "Computers" });

    // Start Wren from StartDialog, then Cancel before the POST settles.
    await user.click(screen.getByRole("button", { name: "Start computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    await user.click(within(dialog).getByRole("button", { name: "Start" }));
    await tick();
    expect(posts.map((p) => p.path)).toEqual(["/api/bots/b_wren/computer/start"]);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    // The row's Start button must be disabled with a plain reason while Wren's start is in flight.
    const row = within(table).getByText("wren-01").closest("tr")!;
    const rowStart = within(row).getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(rowStart.disabled).toBe(true);
    expect(within(row).getByText("Wren is already starting")).toBeTruthy();
    const hintId = rowStart.getAttribute("aria-describedby");
    expect(hintId && document.getElementById(hintId)?.textContent).toBe("Wren is already starting");

    // Failing the start clears the disabled state and hint without sending a second POST.
    await act(async () => posts[0]!.respond(Response.json({ error: { code: "internal", message: "Boot failed." } }, { status: 500 })));
    await tick();
    expect((within(row).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(row).queryByText("Wren is already starting")).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("shares pending starts between the chat side panel and ComputersPage, clearing when settled", async () => {
    const { posts, computers } = serve();
    const wrenBot = bot("b_wren", "Wren");
    const stoppedWren: Computer = { ...pike, id: "cmp_wren", botId: "b_wren", name: "wren-01", state: "stopped" };
    computers.push(stoppedWren);
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <DirectPanel bot={wrenBot} computer={stoppedWren} computerLoading={false} conversationId="conv_wren" />
        <ComputersPage />
      </>,
    );
    const card = await screen.findByRole("region", { name: "Computer" });
    const table = await screen.findByRole("table", { name: "Computers" });
    const row = within(table).getByText("wren-01").closest("tr")!;

    // 1) Start from the chat side panel -> ComputersPage row Start and StartDialog are disabled.
    await user.click(within(card).getByRole("button", { name: "Start" }));
    await tick();
    expect(posts.map((p) => p.path)).toEqual(["/api/bots/b_wren/computer/start"]);

    const rowStart = within(row).getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(rowStart.disabled).toBe(true);
    expect(within(row).getByText("Wren is already starting")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Start computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Start a computer" });
    expect((within(dialog).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText("Wren is already starting")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    // Settle with an error: both entry points clear and re-enable.
    await act(async () => posts[0]!.respond(Response.json({ error: { code: "internal", message: "Boot failed." } }, { status: 500 })));
    await tick();
    expect((within(row).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(row).queryByText("Wren is already starting")).toBeNull();
    expect((within(card).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false);

    // 2) Start from the row -> chat side panel Start is disabled with a plain reason until settled.
    await user.click(within(row).getByRole("button", { name: "Start" }));
    await tick();
    expect(posts).toHaveLength(2);
    const panelStart = within(card).getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(panelStart.disabled).toBe(true);
    expect(within(card).getByText("Wren is already starting")).toBeTruthy();
    const panelHintId = panelStart.getAttribute("aria-describedby");
    expect(panelHintId && document.getElementById(panelHintId)?.textContent).toBe("Wren is already starting");

    const runningWren: Computer = { ...stoppedWren, state: "ready" };
    computers[1] = runningWren;
    await act(async () => posts[1]!.answer(runningWren));
    await tick();
    expect((within(card).getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(card).queryByText("Wren is already starting")).toBeNull();
    expect(posts).toHaveLength(2);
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
    expect(await screen.findByText("The command was already sent to pike-01, so it may still run. Its output will not be shown.")).toBeTruthy();
  });
});
