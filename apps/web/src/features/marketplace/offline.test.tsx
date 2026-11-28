/**
 * Uninstalling across a real offline → online cycle: an uninstall confirmed while offline and then cancelled or
 * navigated away from is never sent; one left alone is sent exactly once.
 */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { InstallPanel } from "./InstallPanel.tsx";
import { bots, detail, install } from "./testkit.ts";

const item = detail({ id: "time-mcp", name: "Time", type: "mcp", install: install({ itemId: "time-mcp", botIds: ["bot_wren"] }) });

/** The server: installs in memory, every non-GET request counted. `hold` keeps the DELETE's answer until the test settles it. */
function server(hold?: Promise<Response>) {
  const installs = new Set(["time-mcp"]);
  const writes: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") return Response.json({ items: [] });
    writes.push(`${method} ${path}`);
    if (hold) return hold;
    if (method === "DELETE" && path === "/api/installs/time-mcp") {
      installs.delete("time-mcp");
      return Response.json({ ok: true });
    }
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { installs, writes };
}

const panel = () => <InstallPanel item={item} bots={bots} />;
const confirmOffline = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Uninstall" }));
  const dialog = await screen.findByRole("dialog", { name: "Uninstall Time?" });
  goOffline();
  await userEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
  return dialog;
};
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("Uninstall while offline", () => {
  it("Cancel takes it back", async () => {
    const srv = server();
    const { client } = renderWithPages(panel());
    const dialog = await confirmOffline();
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. Time will be uninstalled when you're back online. Cancel to keep it.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.installs.has("time-mcp")).toBe(true);
  });

  it("navigating away takes it back", async () => {
    const srv = server();
    const { client, router } = renderWithPages(panel());
    await confirmOffline();
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.installs.has("time-mcp")).toBe(true);
  });

  it("left alone, it is sent exactly once", async () => {
    const srv = server();
    const { client } = renderWithPages(panel());
    const dialog = await confirmOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
    await goOnline(client);
    expect(srv.writes).toEqual(["DELETE /api/installs/time-mcp"]);
    await gone();
    expect(await screen.findByText("Time uninstalled.")).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const srv = server();
    renderWithPages(panel());
    await userEvent.click(await screen.findByRole("button", { name: "Uninstall" }));
    const dialog = await screen.findByRole("dialog", { name: "Uninstall Time?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
    expect(await screen.findByText("Time uninstalled.")).toBeTruthy();
    await gone();
    expect(srv.writes).toEqual(["DELETE /api/installs/time-mcp"]);
  });

  for (const outcome of ["failure", "success"] as const) {
    it(`one already sent when the panel goes away still reports its ${outcome}`, async () => {
      let answer!: (r: Response) => void;
      const srv = server(new Promise((r) => (answer = r)));
      const { router } = renderWithPages(panel());
      await confirmOffline();
      await act(async () => onlineManager.setOnline(true));
      await waitFor(() => expect(srv.writes).toEqual(["DELETE /api/installs/time-mcp"]));
      await leave(router);
      await screen.findByText("Somewhere else");
      await act(async () =>
        answer(outcome === "failure" ? Response.json({ error: { code: "unavailable", message: "The registry is not reachable." } }, { status: 503 }) : Response.json({ ok: true })),
      );
      expect(await screen.findByText(outcome === "failure" ? "Time was not uninstalled. The registry is not reachable." : "Time uninstalled.")).toBeTruthy();
      expect(srv.writes).toEqual(["DELETE /api/installs/time-mcp"]);
    });
  }
});
