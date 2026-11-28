/**
 * Uninstalling across a real offline → online cycle: an uninstall confirmed while offline and then navigated away from
 * never reaches the server, and the outcome of one already sent is still reported after the panel has gone. The fake
 * network refuses every request while offline, as a browser does.
 */
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { InstallPanel } from "./InstallPanel.tsx";
import type { InstallGrants } from "./logic.ts";
import { bots, detail, install, loadedMembers } from "./testkit.ts";

const record = install({ itemId: "example-mcp", type: "mcp", botIds: ["bot_atlas"], installedBy: "u_admin" });
const item = detail({ id: "example-mcp", name: "Example MCP", type: "mcp", install: record });
const grants: InstallGrants = {
  install: record,
  grants: [{ kind: "direct", botIds: ["bot_atlas"], installedBy: "u_admin" }],
  reach: ["bot_atlas"],
  uninstall: { allowed: true, effects: [{ itemId: "example-mcp", type: "mcp", before: ["bot_atlas"], after: null, grantsAfter: [], secretsKept: [], secretsDeleted: [] }] },
  names: { "example-mcp": "Example MCP" },
};

/** The server: one install, every write that reached it counted. `hold` keeps the DELETE's answer until the test gives it. */
function server(hold?: Promise<Response>) {
  const world = { installed: true };
  const writes: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!onlineManager.isOnline()) throw new TypeError("Failed to fetch");
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/installs/example-mcp/grants") {
        return world.installed ? Response.json(grants) : Response.json({ error: { code: "not_found", message: "Install not found." } }, { status: 404 });
      }
      return Response.json({ items: [] });
    }
    writes.push(`${method} ${path}`);
    if (method === "DELETE" && path === "/api/installs/example-mcp") {
      if (hold) return hold;
      world.installed = false;
      return Response.json({ ok: true });
    }
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { world, writes };
}

// A failed test must not leave a paused mutation to be resumed into the next one.
const clients: QueryClient[] = [];
const render = () => {
  const r = renderWithPages(<InstallPanel item={item} bots={bots} />);
  clients.push(r.client);
  return r;
};

async function openConfirm() {
  const button = (await screen.findByRole("button", { name: "Uninstall" })) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  await userEvent.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Uninstall Example MCP?" });
  await waitFor(() => expect(within(dialog).queryByText("Checking what else installs it…")).toBeNull());
  return dialog;
}
const confirm = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  for (const c of clients.splice(0)) c.getMutationCache().clear();
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("Uninstall while offline", () => {
  it("navigating away: never sent", async () => {
    const srv = server();
    const { client, router } = render();
    const dialog = await openConfirm();
    goOffline();
    await confirm(dialog);
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.world.installed).toBe(true);
  });

  // On main the confirmation closed at once, so there was no Cancel left to press; these pin down the fix.
  it("Cancel: never sent", async () => {
    const srv = server();
    const { client } = render();
    const dialog = await openConfirm();
    goOffline();
    await confirm(dialog);
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. Example MCP will be uninstalled when you're back online. Cancel to keep it.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.world.installed).toBe(true);
  });

  it("left alone, it is sent once when back online", async () => {
    const srv = server();
    const { client } = render();
    const dialog = await openConfirm();
    goOffline();
    await confirm(dialog);
    await goOnline(client);
    expect(srv.writes).toEqual(["DELETE /api/installs/example-mcp"]);
    expect(await screen.findByText(/^Example MCP uninstalled/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("online, it works", async () => {
    const srv = server();
    render();
    await confirm(await openConfirm());
    expect(await screen.findByText(/^Example MCP uninstalled/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(srv.writes).toEqual(["DELETE /api/installs/example-mcp"]);
  });

  for (const outcome of ["failure", "success"] as const) {
    it(`one already sent when the panel goes away still reports its ${outcome}`, async () => {
      let answer!: (r: Response) => void;
      const srv = server(new Promise((r) => (answer = r)));
      const { router } = render();
      await confirm(await openConfirm());
      await waitFor(() => expect(srv.writes).toEqual(["DELETE /api/installs/example-mcp"]));
      await leave(router);
      await screen.findByText("Somewhere else");
      await act(async () => {
        if (outcome === "success") srv.world.installed = false;
        answer(outcome === "failure" ? Response.json({ error: { code: "unavailable", message: "The registry is not reachable." } }, { status: 503 }) : Response.json({ ok: true }));
      });
      expect(await screen.findByText(outcome === "failure" ? "Example MCP was not uninstalled. The registry is not reachable." : /^Example MCP uninstalled/)).toBeTruthy();
      expect(srv.writes).toEqual(["DELETE /api/installs/example-mcp"]);
    });
  }
});

describe("#49 review: an uninstall already sent when the panel goes away", () => {
  it("does not run the panel's onDone (which would take you back)", async () => {
    let answer!: (r: Response) => void;
    const srv = server(new Promise((r) => (answer = r)));
    let done = 0;
    const r = renderWithPages(<InstallPanel item={item} bots={bots} onDone={() => done++} />);
    clients.push(r.client);
    await confirm(await openConfirm());
    await waitFor(() => expect(srv.writes).toEqual(["DELETE /api/installs/example-mcp"]));
    await leave(r.router);
    await screen.findByText("Somewhere else");
    await act(async () => {
      srv.world.installed = false;
      answer(Response.json({ ok: true }));
    });
    expect(await screen.findByText(/^Example MCP uninstalled/)).toBeTruthy();
    expect(done).toBe(0);
    expect(r.router.state.location.pathname).toBe("/elsewhere");
  });
});

describe("#50 council: a slow read-back after an uninstall", () => {
  it("reports as a toast but never closes a sheet opened again in the meantime", async () => {
    // The DELETE answers at once; the grants read-back that words the toast is held until the test lets it go.
    let readBack!: () => void;
    const slow = new Promise<void>((r) => (readBack = r));
    const world = { installed: true };
    const writes: string[] = [];
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(String(input), "http://test").pathname;
      if (method === "GET") {
        if (path === "/api/installs/example-mcp/grants") {
          if (world.installed) return Response.json(grants);
          await slow;
          return Response.json({ error: { code: "not_found", message: "Install not found." } }, { status: 404 });
        }
        return Response.json({ items: [] });
      }
      writes.push(`${method} ${path}`);
      world.installed = false;
      return Response.json({ ok: true });
    }) as typeof fetch);
    const closed: number[] = [];
    function Host() {
      const [opening, setOpening] = useState<number | null>(null);
      const [count, setCount] = useState(0);
      return (
        <>
          <button type="button" onClick={() => (setCount(count + 1), setOpening(count + 1))}>
            Open sheet
          </button>
          <button type="button" onClick={() => setOpening(null)}>
            Close sheet
          </button>
          {opening !== null && (
            <section aria-label={`Sheet ${opening}`}>
              <InstallPanel
                key={opening}
                item={item}
                bots={bots}
                onDone={() => {
                  closed.push(opening);
                  setOpening(null);
                }}
              />
            </section>
          )}
        </>
      );
    }
    const r = renderWithPages(<Host />);
    clients.push(r.client);
    await userEvent.click(await screen.findByRole("button", { name: "Open sheet" }));
    await confirm(await openConfirm());
    await waitFor(() => expect(writes).toEqual(["DELETE /api/installs/example-mcp"]));
    // The person closes the first sheet (if it is still open) and opens another while the read-back is slow.
    if (screen.queryByRole("region", { name: "Sheet 1" })) await userEvent.click(screen.getByRole("button", { name: "Close sheet" }));
    await userEvent.click(screen.getByRole("button", { name: "Open sheet" }));
    expect(await screen.findByRole("region", { name: "Sheet 2" })).toBeTruthy();
    await act(async () => readBack());
    expect(await screen.findByText(/^Example MCP uninstalled from every bot/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Sheet 2" })).toBeTruthy();
    expect(closed).not.toContain(2);
    expect(writes).toEqual(["DELETE /api/installs/example-mcp"]);
  });
});

describe("#50 review: a bundle uninstall still reading what is installed", () => {
  const kitRecord = install({ itemId: "dev-kit", type: "bundle", botIds: "all", installedBy: "u_admin" });
  const kit = detail({ id: "dev-kit", name: "Dev kit", type: "bundle", bundle: { items: ["example-mcp"] }, install: kitRecord });
  const kitGrants: InstallGrants = {
    install: kitRecord, grants: [], reach: "all", names: { "dev-kit": "Dev kit", "example-mcp": "Example MCP" },
    uninstall: { allowed: true, effects: [{ itemId: "dev-kit", type: "bundle", before: "all", after: null, grantsAfter: [], secretsKept: [], secretsDeleted: [] }] },
  };

  /** The server: GET /api/installs is held while `held` is set, until `release()`; every DELETE is counted. */
  function bundleServer() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const state = { held: false, listReads: 0, deletes: 0 };
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!onlineManager.isOnline()) throw new TypeError("Failed to fetch");
      const method = init?.method ?? "GET";
      const path = new URL(String(input), "http://test").pathname;
      if (method === "DELETE" && path === "/api/installs/dev-kit") {
        state.deletes++;
        return Response.json({ ok: true });
      }
      if (path === "/api/installs/dev-kit/grants") return Response.json(kitGrants);
      if (path === "/api/installs") {
        state.listReads++;
        if (state.held) await gate;
        return Response.json({ items: state.deletes ? [] : [kitRecord] });
      }
      return Response.json({ items: [] });
    }) as typeof fetch);
    return { state, release };
  }

  const renderKit = () => {
    const r = renderWithPages(<InstallPanel item={kit} members={loadedMembers([item])} bots={bots} />);
    clients.push(r.client);
    return r;
  };
  async function confirmKitOffline() {
    const button = (await screen.findByRole("button", { name: "Uninstall" })) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await userEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Uninstall Dev kit?" });
    await waitFor(() => expect(within(dialog).queryByText("Checking what else installs it…")).toBeNull());
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Uninstall" }));
    return dialog;
  }

  it("leaving before the DELETE is sent takes it back, even while the pre-delete read is pending", async () => {
    const srv = bundleServer();
    const { router } = renderKit();
    await confirmKitOffline();
    srv.state.held = true;
    const readsBefore = srv.state.listReads;
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.state.listReads).toBe(readsBefore + 1));
    await leave(router);
    await screen.findByText("Somewhere else");
    await act(async () => {
      srv.release();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(srv.state.deletes).toBe(0);
  });

  it("Cancel stays enabled while the pre-delete read is pending, and takes the uninstall back", async () => {
    const srv = bundleServer();
    renderKit();
    const dialog = await confirmKitOffline();
    srv.state.held = true;
    const readsBefore = srv.state.listReads;
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.state.listReads).toBe(readsBefore + 1));
    const cancel = within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    await userEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Uninstall Dev kit?" })).toBeNull());
    await act(async () => {
      srv.release();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(srv.state.deletes).toBe(0);
  });

  it("left alone through a held pre-delete read, it is sent once", async () => {
    const srv = bundleServer();
    renderKit();
    await confirmKitOffline();
    srv.state.held = true;
    const readsBefore = srv.state.listReads;
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.state.listReads).toBe(readsBefore + 1));
    await act(async () => srv.release());
    await waitFor(() => expect(srv.state.deletes).toBe(1));
    expect(await screen.findByText(/^Dev kit uninstalled\./)).toBeTruthy();
  });

  it("left alone, it is sent once and reported", async () => {
    const srv = bundleServer();
    const { client } = renderKit();
    await confirmKitOffline();
    await goOnline(client);
    expect(srv.state.deletes).toBe(1);
    expect(await screen.findByText(/^Dev kit uninstalled\./)).toBeTruthy();
  });
});
