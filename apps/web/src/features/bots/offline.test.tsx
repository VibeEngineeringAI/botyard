/**
 * The Delete dialog across a real offline → online cycle of TanStack's onlineManager, against a small in-memory
 * server that does what deleting and archiving do: the bot goes, its computer's snapshot is erased, its routine stops.
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { setFetch } from "../../lib/api.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { atlas } from "../models/testkit.ts";
import { DeleteBotDialog } from "./archive.tsx";
import { useDiscardableMutation } from "../../lib/discardable.ts";
import { resetFetch } from "./testApi.ts";

interface World {
  bots: Map<string, Bot>;
  snapshots: Map<string, { key: string; at: number; bytes: number }>;
  routines: Map<string, { id: string; name: string; botId: string; enabled: boolean }>;
}

/** The server: state in memory, every non-GET request counted, and optionally held until released. */
function server() {
  const world: World = {
    bots: new Map([[atlas.id, atlas]]),
    snapshots: new Map([[atlas.id, { key: "snap", at: 1, bytes: 1024 ** 3 }]]),
    routines: new Map([["rt_1", { id: "rt_1", name: "Morning digest", botId: atlas.id, enabled: true }]]),
  };
  const writes: string[] = [];
  let hold: { key: string; release?: () => void; fail?: boolean } | undefined;
  let released: typeof hold;
  const computer = () => {
    const snap = world.snapshots.get(atlas.id);
    return { id: "cmp_1", botId: atlas.id, name: "atlas-01", state: "stopped", provider: "mock", memoryMiB: 512, distro: "alpine", leases: [], createdAt: 0, updatedAt: 0, ...(snap ? { lastSnapshot: snap } : {}) };
  };
  const apply = (key: string): Response => {
    if (key === `DELETE /api/bots/${atlas.id}`) {
      if (!world.bots.delete(atlas.id)) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      world.snapshots.delete(atlas.id);
      for (const r of world.routines.values()) if (r.botId === atlas.id) r.enabled = false;
      return Response.json({ ok: true });
    }
    if (key === `POST /api/bots/${atlas.id}/archive`) {
      const at = Date.now();
      const bot: Bot = { ...world.bots.get(atlas.id)!, archived: { at, by: testAdmin.id, byName: testAdmin.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS } };
      world.bots.set(atlas.id, bot);
      for (const r of world.routines.values()) if (r.botId === atlas.id) r.enabled = false;
      return Response.json(bot);
    }
    return Response.json({ error: { code: "unexpected", message: key } }, { status: 500 });
  };
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    const key = `${method} ${path}`;
    if (method === "GET") {
      if (path === "/api/computers") return Response.json({ items: world.bots.has(atlas.id) ? [computer()] : [] });
      if (path === "/api/routines") return Response.json({ items: [...world.routines.values()] });
      return Response.json({ items: [] });
    }
    writes.push(key);
    if (hold?.key === key) {
      const h = hold;
      hold = undefined;
      released = h;
      return new Promise<Response>((resolve) => {
        h.release = () => resolve(h.fail ? Response.json({ error: { code: "busy", message: "The server is busy." } }, { status: 503 }) : apply(key));
      });
    }
    return apply(key);
  }) as typeof fetch);
  return {
    world,
    writes,
    /** Hold the next `key` request (only that one) in flight until `release()`; with `fail`, it then answers 503 and changes nothing. */
    hold: (key: string, fail = false) => (hold = { key, fail }),
    release: () => released?.release?.(),
  };
}

/**
 * The bot page: "Delete Atlas…" opens the dialog, "Hide" closes it from outside (not through its own onClose);
 * "/elsewhere" is another page. With `persistent`, the bot page stays mounted on every route and is only hidden, as
 * the chat list is on phones.
 */
function renderApp({ strict = false, persistent = false }: { strict?: boolean; persistent?: boolean } = {}) {
  const deleted: string[] = [];
  function BotPage() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Delete Atlas…
        </button>
        <button type="button" onClick={() => setOpen(false)}>
          Hide
        </button>
        <DeleteBotDialog bot={atlas} open={open} onClose={() => setOpen(false)} onDeleted={(b) => deleted.push(b.id)} />
      </>
    );
  }
  const root = createRootRoute({
    component: () =>
      persistent ? (
        <>
          <BotPage />
          <Outlet />
        </>
      ) : (
        <Outlet />
      ),
  });
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: persistent ? () => null : BotPage }),
    createRoute({ getParentRoute: () => root, path: "/elsewhere", component: () => <p>Somewhere else</p> }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/"] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const tree = (
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
  const result = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { client, router, deleted, unmount: result.unmount };
}

const openDialog = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Delete Atlas…" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
  await within(dialog).findByText("Its computer and 1.0 GiB of saved files are erased.");
  return dialog;
};

/** Back online, then wait until TanStack has resumed (and settled) every paused mutation. */
async function goOnline(client: QueryClient) {
  await act(async () => onlineManager.setOnline(true));
  await waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
  // Let anything a resumed mutation started reach the fetch.
  await act(async () => new Promise((r) => setTimeout(r, 20)));
}

const intact = (world: World) => {
  expect(world.bots.has(atlas.id)).toBe(true);
  expect(world.bots.get(atlas.id)?.archived).toBeUndefined();
  expect(world.snapshots.has(atlas.id)).toBe(true);
  expect(world.routines.get("rt_1")?.enabled).toBe(true);
};
const gone = (world: World) => {
  expect(world.bots.has(atlas.id)).toBe(false);
  expect(world.snapshots.has(atlas.id)).toBe(false);
  expect(world.routines.get("rt_1")?.enabled).toBe(false);
};

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  resetFetch();
});

describe("Delete while offline", () => {
  it("Cancel takes it back: nothing is sent when the connection returns, and Delete works again online", async () => {
    const srv = server();
    const { client, deleted } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. Atlas will be deleted when you're back online. Cancel to keep it as it is.");
    expect(srv.writes).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
    expect(deleted).toEqual([]);
    expect(screen.queryByText(/deleted\. Its computer/)).toBeNull();

    // Retry, online: exactly one request, and it does everything deleting does.
    const again = await openDialog();
    expect(within(again).queryByRole("status")).toBeNull();
    await userEvent.click(within(again).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(deleted).toEqual([atlas.id]));
    expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]);
    gone(srv.world);
    expect(await screen.findByText("Atlas deleted. Its computer and saved files are gone.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Escape, Close and the backdrop take it back too", async () => {
    const srv = server();
    const { client } = renderApp();
    for (const how of ["Close", "Escape", "backdrop"] as const) {
      const dialog = await openDialog();
      act(() => onlineManager.setOnline(false));
      await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
      await within(dialog).findByRole("status");
      if (how === "Close") await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      else if (how === "Escape") act(() => void dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
      else await userEvent.click(dialog);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await goOnline(client);
    }
    expect(srv.writes).toEqual([]);
    intact(srv.world);
  });

  it("leaving the page takes it back", async () => {
    const srv = server();
    const { client, router, deleted } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();

    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
    expect(deleted).toEqual([]);
  });

  it("is sent exactly once when the connection returns if it was not cancelled", async () => {
    const srv = server();
    const { client, deleted } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    // Staying offline sends nothing.
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(srv.writes).toEqual([]);

    await goOnline(client);
    await waitFor(() => expect(deleted).toEqual([atlas.id]));
    expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]);
    gone(srv.world);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Archive instead while offline", () => {
  it("Cancel takes it back, and archiving works again online", async () => {
    const srv = server();
    const { client } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive instead" }));
    expect((await within(dialog).findByRole("status")).textContent).toBe("You're offline. Atlas will be archived when you're back online. Cancel to keep it as it is.");
    expect((within(dialog).getByRole("button", { name: "Delete Atlas" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();

    const again = await openDialog();
    await userEvent.click(within(again).getByRole("button", { name: "Archive instead" }));
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
    expect(srv.writes).toEqual([`POST /api/bots/${atlas.id}/archive`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.snapshots.has(atlas.id)).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("leaving the page takes it back", async () => {
    const srv = server();
    const { client, router } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive instead" }));
    await within(dialog).findByRole("status");
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
  });
});

describe("A Delete already sent", () => {
  it("can't be cancelled: the dialog waits for the answer and then reports it", async () => {
    const srv = server();
    const { deleted } = renderApp();
    const dialog = await openDialog();
    srv.hold(`DELETE /api/bots/${atlas.id}`);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]));
    const cancel = within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    expect(within(dialog).queryByRole("status")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    act(() => void dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(screen.getByRole("dialog", { name: "Delete Atlas permanently?" })).toBe(dialog);

    await act(async () => srv.release());
    await waitFor(() => expect(deleted).toEqual([atlas.id]));
    gone(srv.world);
    expect(await screen.findByText("Atlas deleted. Its computer and saved files are gone.")).toBeTruthy();
    expect(srv.writes).toHaveLength(1);
  });

  it("still reports its outcome after leaving the page, without taking you back", async () => {
    const srv = server();
    const { router, deleted } = renderApp();
    let dialog = await openDialog();
    srv.hold(`DELETE /api/bots/${atlas.id}`, true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toHaveLength(1));
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    await act(async () => srv.release());
    expect(await screen.findByText("Atlas was not deleted. The server is busy.")).toBeTruthy();
    intact(srv.world);

    // Back on the page, a second attempt goes through.
    await act(() => router.navigate({ to: "/" } as never));
    dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(deleted).toEqual([atlas.id]));
    expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`, `DELETE /api/bots/${atlas.id}`]);
    gone(srv.world);
    expect(router.state.location.pathname).toBe("/");
  });
});

describe("More ways off the screen", () => {
  it("the caller closing it (not through Cancel) takes back a waiting Delete", async () => {
    const srv = server();
    const { client } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
  });

  it("a route change that only hides the page closes the dialog and takes back a waiting Delete", async () => {
    const srv = server();
    const { client, router } = renderApp({ persistent: true });
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
    // Back on the page, Delete works.
    await act(() => router.navigate({ to: "/" } as never));
    const again = await openDialog();
    await userEvent.click(within(again).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]));
    gone(srv.world);
  });

  it("a whole-app unmount takes back a waiting Delete", async () => {
    const srv = server();
    const { client, unmount } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    unmount();
    // An unmounted provider stops listening for the connection; mounting the same client again (the app coming back) resumes paused mutations.
    client.mount();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    intact(srv.world);
  });

  it("works the same under StrictMode", async () => {
    const srv = server();
    const { client, deleted } = renderApp({ strict: true });
    let dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(deleted).toEqual([atlas.id]));
    expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]);
  });
});

describe("Clicks in the same tick", () => {
  for (const second of ["Delete Atlas", "Archive instead"] as const) {
    it(`Delete then ${second} before a re-render: one request on reconnect`, async () => {
      const srv = server();
      const { client, deleted } = renderApp();
      const dialog = await openDialog();
      act(() => onlineManager.setOnline(false));
      act(() => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
        fireEvent.click(within(dialog).getByRole("button", { name: second }));
      });
      await within(dialog).findByRole("status");
      await goOnline(client);
      await waitFor(() => expect(deleted).toEqual([atlas.id]));
      expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]);
      gone(srv.world);
    });
  }
});

describe("Retrying while still offline", () => {
  it("Cancel, reopen and Delete again offline: exactly one request on reconnect", async () => {
    const srv = server();
    const { client, deleted } = renderApp();
    let dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    dialog = await openDialog();
    expect(within(dialog).queryByRole("status")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");
    expect(srv.writes).toEqual([]);
    await goOnline(client);
    await waitFor(() => expect(deleted).toEqual([atlas.id]));
    expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]);
    gone(srv.world);
  });

  it("an archive left waiting is sent once on reconnect, offers Undo and closes the dialog", async () => {
    const srv = server();
    const { client } = renderApp();
    const dialog = await openDialog();
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive instead" }));
    await within(dialog).findByRole("status");
    await goOnline(client);
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
    expect(srv.writes).toEqual([`POST /api/bots/${atlas.id}/archive`]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("Already sent", () => {
  it("a Delete that succeeds after leaving the page says so and does not take you back", async () => {
    const srv = server();
    const { router, deleted } = renderApp();
    const dialog = await openDialog();
    srv.hold(`DELETE /api/bots/${atlas.id}`);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toHaveLength(1));
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    await act(async () => srv.release());
    expect(await screen.findByText("Atlas deleted. Its computer and saved files are gone.")).toBeTruthy();
    gone(srv.world);
    expect(deleted).toEqual([]);
    expect(router.state.location.pathname).toBe("/elsewhere");
  });

  it("a route change that only hides the page reports a sent Delete's failure as a toast", async () => {
    const srv = server();
    const { router } = renderApp({ persistent: true });
    const dialog = await openDialog();
    srv.hold(`DELETE /api/bots/${atlas.id}`, true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toHaveLength(1));
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => srv.release());
    expect(await screen.findByText("Atlas was not deleted. The server is busy.")).toBeTruthy();
    intact(srv.world);
  });

  it("an archive in flight can't be cancelled and closes the dialog when it lands", async () => {
    const srv = server();
    renderApp();
    const dialog = await openDialog();
    srv.hold(`POST /api/bots/${atlas.id}/archive`);
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive instead" }));
    await waitFor(() => expect(srv.writes).toHaveLength(1));
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    act(() => void dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(screen.getByRole("dialog", { name: "Delete Atlas permanently?" })).toBe(dialog);
    await act(async () => srv.release());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
    expect(srv.writes).toEqual([`POST /api/bots/${atlas.id}/archive`]);
  });

  it("an old Delete completing after reopening for another bot does not close it or call onDeleted", async () => {
    const quill: Bot = { ...atlas, id: "bot_quill", name: "Quill", glyph: "triangle", color: "#16856B" };
    const srv = server();
    const deleted: string[] = [];
    function Page() {
      const [target, setTarget] = useState<Bot | null>(null);
      return (
        <>
          <button type="button" onClick={() => setTarget(atlas)}>
            Delete Atlas…
          </button>
          <button type="button" onClick={() => setTarget(quill)}>
            Delete Quill…
          </button>
          <button type="button" onClick={() => setTarget(null)}>
            Hide
          </button>
          <DeleteBotDialog bot={target ?? undefined} open={!!target} onClose={() => setTarget(null)} onDeleted={(b) => deleted.push(b.id)} />
        </>
      );
    }
    const root = createRootRoute({ component: () => <Outlet /> });
    const router = createRouter({
      routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "/", component: Page })]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <ViewerProvider user={testAdmin}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    const dialog = await openDialog();
    srv.hold(`DELETE /api/bots/${atlas.id}`);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]));

    // Parent closes Atlas's confirmation and opens Quill's while Atlas's DELETE is still in flight.
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Delete Quill…" }));
    const quillDialog = await screen.findByRole("dialog", { name: "Delete Quill permanently?" });

    await act(async () => srv.release());
    expect(await screen.findByText("Atlas deleted. Its computer and saved files are gone.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Delete Quill permanently?" })).toBe(quillDialog);
    expect(deleted).toEqual([]);
    expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]);
    gone(srv.world);
  });

  it("an old Delete failing after reopening for another bot shows a toast instead of polluting the new dialog", async () => {
    const quill: Bot = { ...atlas, id: "bot_quill", name: "Quill", glyph: "triangle", color: "#16856B" };
    const srv = server();
    function Page() {
      const [target, setTarget] = useState<Bot | null>(null);
      return (
        <>
          <button type="button" onClick={() => setTarget(atlas)}>
            Delete Atlas…
          </button>
          <button type="button" onClick={() => setTarget(quill)}>
            Delete Quill…
          </button>
          <button type="button" onClick={() => setTarget(null)}>
            Hide
          </button>
          <DeleteBotDialog bot={target ?? undefined} open={!!target} onClose={() => setTarget(null)} />
        </>
      );
    }
    const root = createRootRoute({ component: () => <Outlet /> });
    const router = createRouter({
      routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: "/", component: Page })]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <ViewerProvider user={testAdmin}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

    const dialog = await openDialog();
    srv.hold(`DELETE /api/bots/${atlas.id}`, true);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await waitFor(() => expect(srv.writes).toEqual([`DELETE /api/bots/${atlas.id}`]));

    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete Quill…" }));
    const quillDialog = await screen.findByRole("dialog", { name: "Delete Quill permanently?" });

    await act(async () => srv.release());
    expect(await screen.findByText("Atlas was not deleted. The server is busy.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Delete Quill permanently?" })).toBe(quillDialog);
    expect(within(quillDialog).queryByRole("alert")).toBeNull();
    intact(srv.world);
  });
});

describe("useDiscardableMutation", () => {
  it("discards calls still waiting even while another is already sent", async () => {
    const sent: number[] = [];
    let release = () => {};
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(
      () =>
        useDiscardableMutation({
          mutationFn: (n: number) => {
            sent.push(n);
            return n === 1 ? new Promise<number>((r) => (release = () => r(n))) : Promise.resolve(n);
          },
        }),
      { wrapper },
    );
    act(() => result.current.mutate(1));
    await waitFor(() => expect(sent).toEqual([1]));
    act(() => onlineManager.setOnline(false));
    act(() => result.current.mutate(2));
    let outcome = "";
    act(() => void (outcome = result.current.discard()));
    expect(outcome).toBe("sent");
    await act(async () => onlineManager.setOnline(true));
    await act(async () => release());
    await waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
    expect(sent).toEqual([1]);
  });
});
