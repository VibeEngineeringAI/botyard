/**
 * One-click bot lifecycle actions (Restore, Archive, Undo) and cross-component
 * per-bot locking across real offline → online cycles of TanStack's onlineManager,
 * against an in-memory server with bot, computer snapshot and routine state.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { setFetch } from "../../lib/api.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider, useToast } from "../../ui/index.ts";
import { ArchivedBar, ArchivedGroupBar } from "../chat/ArchivedBar.tsx";
import { ChatsLayout } from "../chat/ChatsLayout.tsx";
import { atlas } from "../models/testkit.ts";
import { ArchivedColumn } from "./ArchivedBots.tsx";
import { BotEditor } from "./BotEditor.tsx";
import { NewBotDialog } from "./NewBotDialog.tsx";
import { DeleteBotDialog, useBotArchive } from "./archive.tsx";
import { resetFetch } from "./testApi.ts";

const DAY = 86_400_000;
const quill: Bot = { ...atlas, id: "bot_quill", name: "Quill", glyph: "triangle", color: "#16856B" };

const makeArchived = (bot: Bot, at = Date.now() - 2 * DAY): Bot => ({
  ...bot,
  archived: { at, by: testAdmin.id, byName: testAdmin.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS },
});

interface World {
  bots: Map<string, Bot>;
  snapshots: Map<string, { key: string; at: number; bytes: number }>;
  routines: Map<string, { id: string; name: string; botId: string; enabled: boolean; pausedByArchive?: boolean }>;
}

interface WriteRecord {
  key: string;
  body: unknown;
}

/** In-memory server state for bots, snapshots and routines, counting every non-GET request. */
function createServer(initialBots: Bot[] = [atlas]) {
  const world: World = {
    bots: new Map(initialBots.map((b) => [b.id, b])),
    snapshots: new Map(initialBots.map((b) => [b.id, { key: `snap_${b.id}`, at: 1, bytes: 1024 ** 3 }])),
    routines: new Map(
      initialBots.map((b, i) => [
        `rt_${i + 1}`,
        { id: `rt_${i + 1}`, name: `Routine ${b.name}`, botId: b.id, enabled: !b.archived, pausedByArchive: !!b.archived },
      ]),
    ),
  };
  const writes: WriteRecord[] = [];
  let hold: { key: string; release?: () => void } | undefined;
  let released: typeof hold;

  const computers = () =>
    [...world.bots.values()].map((b) => {
      const snap = world.snapshots.get(b.id);
      return {
        id: `cmp_${b.id}`,
        botId: b.id,
        name: `${b.name.toLowerCase()}-01`,
        state: "stopped",
        provider: "mock",
        memoryMiB: 512,
        distro: "alpine",
        leases: [],
        createdAt: 0,
        updatedAt: 0,
        ...(snap ? { lastSnapshot: snap } : {}),
      };
    });

  const apply = (method: string, path: string, body: unknown): Response => {
    const archiveMatch = /^\/api\/bots\/([^/]+)\/archive$/.exec(path);
    if (method === "POST" && archiveMatch) {
      const id = archiveMatch[1]!;
      const existing = world.bots.get(id);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const at = Date.now();
      const saved: Bot = { ...existing, archived: { at, by: testAdmin.id, byName: testAdmin.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS }, updatedAt: existing.updatedAt + 1 };
      world.bots.set(id, saved);
      for (const r of world.routines.values()) {
        if (r.botId === id && r.enabled) {
          r.enabled = false;
          r.pausedByArchive = true;
        }
      }
      return Response.json(saved);
    }
    const restoreMatch = /^\/api\/bots\/([^/]+)\/restore$/.exec(path);
    if (method === "POST" && restoreMatch) {
      const id = restoreMatch[1]!;
      const existing = world.bots.get(id);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const reqArchivedAt = (body as { archivedAt?: number } | undefined)?.archivedAt;
      if (reqArchivedAt !== undefined && existing.archived?.at !== reqArchivedAt) {
        return Response.json({ error: { code: "changed", message: `${existing.name} changed.` } }, { status: 409 });
      }
      const { archived: _, ...rest } = existing;
      const saved: Bot = { ...rest, updatedAt: existing.updatedAt + 1 };
      world.bots.set(id, saved);
      for (const r of world.routines.values()) {
        if (r.botId === id && r.pausedByArchive) {
          r.enabled = true;
          r.pausedByArchive = false;
        }
      }
      return Response.json(saved);
    }
    const deleteMatch = /^\/api\/bots\/([^/]+)$/.exec(path);
    if (method === "DELETE" && deleteMatch) {
      const id = deleteMatch[1]!;
      if (!world.bots.delete(id)) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      world.snapshots.delete(id);
      for (const r of world.routines.values()) if (r.botId === id) r.enabled = false;
      return Response.json({ ok: true });
    }
    if (method === "POST" && path === "/api/bots") {
      const input = body as { name: string; role?: string; color?: string; glyph?: Bot["glyph"] };
      const id = `bot_${world.bots.size + 1}`;
      const created: Bot = {
        ...atlas,
        id,
        name: input.name,
        role: input.role ?? "",
        color: input.color ?? atlas.color,
        glyph: input.glyph ?? atlas.glyph,
        createdBy: testAdmin.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      world.bots.set(id, created);
      return Response.json(created, { status: 201 });
    }
    const patchMatch = /^\/api\/bots\/([^/]+)$/.exec(path);
    if (method === "PATCH" && patchMatch) {
      const id = patchMatch[1]!;
      const existing = world.bots.get(id);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const saved: Bot = { ...existing, ...(body as Partial<Bot>), updatedAt: existing.updatedAt + 1 };
      world.bots.set(id, saved);
      return Response.json(saved);
    }
    const restartMatch = /^\/api\/bots\/([^/]+)\/setup\/restart$/.exec(path);
    if (method === "POST" && restartMatch) {
      const id = restartMatch[1]!;
      const existing = world.bots.get(id);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const saved: Bot = {
        ...existing,
        instructions: "",
        setup: { state: "pending", purpose: "", revision: (existing.setup?.revision ?? 0) + 1 },
        updatedAt: existing.updatedAt + 1,
      };
      world.bots.set(id, saved);
      return Response.json(saved);
    }
    if (method === "POST" && path === "/api/conversations") {
      const input = body as { kind: "direct"; botIds: string[] };
      const id = `conv_${input.botIds[0] ?? "1"}`;
      return Response.json(
        { id, kind: input.kind, botIds: input.botIds, title: "", ownerId: testAdmin.id, createdAt: Date.now(), updatedAt: Date.now() },
        { status: 201 },
      );
    }
    return Response.json({ error: { code: "unexpected", message: `${method} ${path}` } }, { status: 500 });
  };

  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = new URL(String(input), "http://test");
    const path = url.pathname;
    const key = `${method} ${path}`;
    if (method === "GET") {
      if (path === "/api/bots") return Response.json({ items: [...world.bots.values()] });
      const botMatch = /^\/api\/bots\/([^/]+)$/.exec(path);
      if (botMatch) {
        const b = world.bots.get(botMatch[1]!);
        return b ? Response.json(b) : Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      }
      if (path === "/api/computers") return Response.json({ items: computers() });
      if (path === "/api/routines") return Response.json({ items: [...world.routines.values()] });
      if (path === "/api/conversations") return Response.json({ items: [] });
      if (path === "/api/users") return Response.json({ items: [testAdmin] });
      return Response.json({ items: [] });
    }
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    writes.push({ key, body });
    if (hold?.key === key) {
      const h = hold;
      hold = undefined;
      released = h;
      return new Promise<Response>((resolve) => {
        h.release = () => resolve(apply(method, path, body));
      });
    }
    return apply(method, path, body);
  }) as typeof fetch);

  return {
    world,
    writes,
    writeKeys: () => writes.map((w) => w.key),
    hold: (key: string) => (hold = { key }),
    release: () => released?.release?.(),
  };
}

function stubDesktop() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("min-width: 900px"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function renderRouted(pages: Record<string, () => ReactNode>, initialPath = "/") {
  const root = createRootRoute({ component: () => <Outlet /> });
  const children = Object.entries(pages).map(([path, component]) => createRoute({ getParentRoute: () => root, path, component }));
  const router = createRouter({ routeTree: root.addChildren(children), history: createMemoryHistory({ initialEntries: [initialPath] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { client, router, unmount: view.unmount };
}

/** Go online and wait for every paused mutation in TanStack's cache to finish settling. */
async function goOnline(client: QueryClient) {
  await act(async () => onlineManager.setOnline(true));
  await waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
  await act(async () => new Promise((r) => setTimeout(r, 20)));
}

beforeEach(() => {
  onlineManager.setOnline(true);
  stubDesktop();
});

afterEach(() => {
  onlineManager.setOnline(true);
  resetFetch();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Offline Restore", () => {
  it("toast Cancel discards the call: 0 requests on reconnect (ArchivedColumn)", async () => {
    const srv = createServer([makeArchived(atlas)]);
    const { client } = renderRouted({
      "/chats/archived": () => <ArchivedColumn />,
      "/chats": () => <p>Chats</p>,
      "/chats/bots/$botId": () => <p>Details</p>,
    }, "/chats/archived");

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Restore Atlas" }));

    const toast = (await screen.findByText("You're offline. Atlas will be restored when you're back online.")).closest("[role=status]") as HTMLElement;
    expect(srv.writeKeys()).toEqual([]);

    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Atlas was not restored.")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.snapshots.has(atlas.id)).toBe(true);
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(false);
  });

  it("toast Cancel works from ArchivedBar and ArchivedGroupBar too: 0 requests", async () => {
    const archivedAtlas = makeArchived(atlas);
    const archivedQuill = makeArchived(quill);
    const srv = createServer([archivedAtlas, archivedQuill]);
    const { client } = renderRouted({
      "/": () => (
        <>
          <ArchivedBar bot={archivedAtlas} hasFiles />
          <ArchivedGroupBar bots={[archivedAtlas, archivedQuill]} />
        </>
      ),
    });

    act(() => onlineManager.setOnline(false));
    const bar = await screen.findByRole("region", { name: "Atlas is archived" });
    await userEvent.click(within(bar).getByRole("button", { name: "Restore Atlas" }));
    let toast = (await screen.findByText("You're offline. Atlas will be restored when you're back online.")).closest("[role=status]") as HTMLElement;
    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    await screen.findByText("Atlas was not restored.");

    const groupBar = screen.getByRole("region", { name: "Every bot here is archived" });
    await userEvent.click(within(groupBar).getByRole("button", { name: "Restore Quill" }));
    toast = (await screen.findByText("You're offline. Quill will be restored when you're back online.")).closest("[role=status]") as HTMLElement;
    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    await screen.findByText("Quill was not restored.");

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.bots.get(quill.id)?.archived).toBeDefined();
  });

  it("survives navigating to another route: toast stays, dismisses when sent, sends 1 restore on reconnect", async () => {
    const srv = createServer([makeArchived(atlas)]);
    const { client, router } = renderRouted({
      "/chats/archived": () => <ArchivedColumn />,
      "/elsewhere": () => <p>Somewhere else</p>,
      "/chats": () => <p>Chats</p>,
      "/chats/bots/$botId": () => <p>Details</p>,
    }, "/chats/archived");

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Restore Atlas" }));
    await screen.findByText("You're offline. Atlas will be restored when you're back online.");

    await act(() => router.navigate({ to: "/elsewhere" } as never));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();
    // Toast and its Cancel stay visible across routes.
    const toast = screen.getByText("You're offline. Atlas will be restored when you're back online.").closest("[role=status]") as HTMLElement;
    expect(within(toast).getByRole("button", { name: "Cancel" })).toBeTruthy();

    // Hold the request so we verify the offline toast is dismissed as soon as the request is sent.
    srv.hold(`POST /api/bots/${atlas.id}/restore`);
    await act(async () => onlineManager.setOnline(true));
    await waitFor(() => expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/restore`]));
    await waitFor(() => expect(screen.queryByText("You're offline. Atlas will be restored when you're back online.")).toBeNull());

    await act(async () => srv.release());
    await waitFor(() => expect(client.getMutationCache().getAll().filter((m) => m.state.status === "pending")).toEqual([]));
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/restore`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(srv.world.snapshots.has(atlas.id)).toBe(true);
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(true);
  });

  it("cancelling from another route after navigating away still sends 0 requests", async () => {
    const srv = createServer([makeArchived(atlas)]);
    const { client, router } = renderRouted({
      "/chats/archived": () => <ArchivedColumn />,
      "/elsewhere": () => <p>Somewhere else</p>,
      "/chats": () => <p>Chats</p>,
      "/chats/bots/$botId": () => <p>Details</p>,
    }, "/chats/archived");

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Restore Atlas" }));
    await screen.findByText("You're offline. Atlas will be restored when you're back online.");

    await act(() => router.navigate({ to: "/elsewhere" } as never));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();

    const toast = screen.getByText("You're offline. Atlas will be restored when you're back online.").closest("[role=status]") as HTMLElement;
    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Atlas was not restored.")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
  });

  it("cancelling one bot's offline Restore in ArchivedColumn does not cancel another bot's Restore", async () => {
    const srv = createServer([makeArchived(atlas), makeArchived(quill)]);
    const { client } = renderRouted({
      "/chats/archived": () => <ArchivedColumn />,
      "/chats": () => <p>Chats</p>,
      "/chats/bots/$botId": () => <p>Details</p>,
    }, "/chats/archived");

    const atlasMenu = await screen.findByRole("button", { name: "Actions for Atlas" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(atlasMenu);
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Restore Atlas" }));
    await userEvent.click(screen.getByRole("button", { name: "Actions for Quill" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Restore Quill" }));

    const atlasToast = (await screen.findByText("You're offline. Atlas will be restored when you're back online.")).closest("[role=status]") as HTMLElement;
    await userEvent.click(within(atlasToast).getByRole("button", { name: "Cancel" }));

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${quill.id}/restore`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.bots.get(quill.id)?.archived).toBeUndefined();
  });
});

describe("One lifecycle action per bot across components", () => {
  it("offline Restore blocks Delete now…: Delete is disabled with explanation, online sends only the restore", async () => {
    const archivedAtlas = makeArchived(atlas);
    const srv = createServer([archivedAtlas]);
    const { client } = renderRouted({
      "/": () => <BotEditor bot={archivedAtlas} providers={[]} bots={[archivedAtlas]} />,
      "/chats": () => <p>Chats</p>,
      "/chats/archived": () => <p>Archived</p>,
    });

    const banner = await screen.findByRole("region", { name: "Atlas is archived" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(banner).getByRole("button", { name: "Restore Atlas" }));
    await screen.findByText("You're offline. Atlas will be restored when you're back online.");
    expect((within(banner).getByRole("button", { name: "Restore Atlas" }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(within(banner).getByRole("button", { name: "Delete now…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    const delBtn = within(dialog).getByRole("button", { name: "Delete Atlas" }) as HTMLButtonElement;
    expect(delBtn.disabled).toBe(true);
    expect(within(dialog).getByRole("status").textContent).toBe("Atlas is waiting to be restored. Cancel that first, or wait until you're back online.");

    await userEvent.click(delBtn);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/restore`]);
    expect(srv.world.bots.has(atlas.id)).toBe(true);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(srv.world.snapshots.has(atlas.id)).toBe(true);
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(true);
  });

  it("cancelling a waiting Restore unblocks DeleteBotDialog while still offline", async () => {
    const archivedAtlas = makeArchived(atlas);
    const srv = createServer([archivedAtlas]);
    const { client } = renderRouted({
      "/": () => <ArchivedBar bot={archivedAtlas} hasFiles />,
    });

    const bar = await screen.findByRole("region", { name: "Atlas is archived" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(bar).getByRole("button", { name: "Restore Atlas" }));
    const toast = (await screen.findByText("You're offline. Atlas will be restored when you're back online.")).closest("[role=status]") as HTMLElement;

    await userEvent.click(within(bar).getByRole("button", { name: "Delete now…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    expect((within(dialog).getByRole("button", { name: "Delete Atlas" }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Delete Atlas" }) as HTMLButtonElement).disabled).toBe(false));
    expect(within(dialog).queryByRole("status")).toBeNull();

    // Now Delete can be started offline and goes through on reconnect (and discarded restore does not).
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. Atlas will be deleted when you're back online. Cancel to keep it as it is.");
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`DELETE /api/bots/${atlas.id}`]);
    expect(srv.world.bots.has(atlas.id)).toBe(false);
  });

  it("disables Restore buttons while a Delete of that bot waits offline", async () => {
    const archivedAtlas = makeArchived(atlas);
    createServer([archivedAtlas]);
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open delete
          </button>
          <ArchivedBar bot={archivedAtlas} hasFiles />
          <ArchivedGroupBar bots={[archivedAtlas, makeArchived(quill)]} />
          <DeleteBotDialog bot={archivedAtlas} open={open} onClose={() => setOpen(false)} />
        </>
      );
    }
    renderRouted({ "/": Page });

    await userEvent.click(await screen.findByRole("button", { name: "Open delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");

    const bar = screen.getByRole("region", { name: "Atlas is archived" });
    const groupBar = screen.getByRole("region", { name: "Every bot here is archived" });
    expect((within(bar).getByRole("button", { name: "Restore Atlas" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(groupBar).getByRole("button", { name: "Restore Atlas" }) as HTMLButtonElement).disabled).toBe(true);
    // Unrelated bot stays enabled.
    expect((within(groupBar).getByRole("button", { name: "Restore Quill" }) as HTMLButtonElement).disabled).toBe(false);

    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect((within(bar).getByRole("button", { name: "Restore Atlas" }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("Offline one-click Archive", () => {
  it("ChatsLayout menu Archive offline → Cancel = 0 requests; Delete permanently… is blocked while waiting", async () => {
    const srv = createServer([atlas]);
    const { client } = renderRouted({
      "/chats": () => <ChatsLayout />,
      "/chats/archived": () => <ChatsLayout />,
      "/chats/bots/$botId": () => <ChatsLayout />,
    }, "/chats");

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));

    const toast = (await screen.findByText("You're offline. Atlas will be archived when you're back online.")).closest("[role=status]") as HTMLElement;

    // Opening Delete permanently… while Archive waits offline disables both Archive instead and Delete.
    await userEvent.click(screen.getByRole("button", { name: "Actions for Atlas" }));
    const menu = screen.getByRole("menu");
    expect((within(menu).getByRole("menuitem", { name: "Archive" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Delete permanently…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    expect((within(dialog).getByRole("button", { name: "Delete Atlas" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole("button", { name: "Archive instead" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByRole("status").textContent).toBe("Atlas is waiting to be archived. Cancel that first, or wait until you're back online.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Atlas was not archived.")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(true);
  });

  it("BotEditor Archive and Discard-and-archive offline → Cancel = 0; without Cancel survives navigation and sends 1", async () => {
    const srv = createServer([atlas]);
    const { client, router } = renderRouted({
      "/": () => <BotEditor bot={atlas} providers={[]} bots={[atlas]} />,
      "/elsewhere": () => <p>Somewhere else</p>,
      "/chats": () => <p>Chats</p>,
    });

    // Clean BotEditor Archive -> Cancel -> 0
    await screen.findByRole("button", { name: "Archive Atlas" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Archive Atlas" }));
    let toast = (await screen.findByText("You're offline. Atlas will be archived when you're back online.")).closest("[role=status]") as HTMLElement;
    expect((screen.getByRole("button", { name: "Archive Atlas" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(toast).getByRole("button", { name: "Cancel" }));
    await screen.findByText("Atlas was not archived.");

    // Dirty BotEditor Discard and archive -> navigate away -> online = 1
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), " lead");
    await userEvent.click(screen.getByRole("button", { name: "Archive Atlas" }));
    const confirm = await screen.findByRole("dialog", { name: "Discard your changes and archive?" });
    await userEvent.click(within(confirm).getByRole("button", { name: "Discard and archive" }));
    toast = (await screen.findByText("You're offline. Atlas will be archived when you're back online.")).closest("[role=status]") as HTMLElement;
    expect(toast).toBeTruthy();

    await act(() => router.navigate({ to: "/elsewhere" } as never));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/archive`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(false);
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();
  });
});

describe("Offline Undo", () => {
  it("Undo offline → Cancel = 0 restore requests and the bot stays archived", async () => {
    const srv = createServer([atlas]);
    const { client } = renderRouted({
      "/chats": () => <ChatsLayout />,
      "/chats/archived": () => <ChatsLayout />,
      "/chats/bots/$botId": () => <ChatsLayout />,
    }, "/chats");

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));
    const undoToast = (await screen.findByText("Atlas archived. Deleted for good in 30 days.")).closest("[role=status]") as HTMLElement;
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/archive`]);

    // Now go offline and click Undo (even though Atlas's row has already unmounted from the active list).
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(undoToast).getByRole("button", { name: "Undo" }));
    const offlineToast = (await screen.findByText("You're offline. Atlas will be un-archived when you're back online.")).closest("[role=status]") as HTMLElement;
    await userEvent.click(within(offlineToast).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Atlas stays archived.")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/archive`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(false);
  });

  it("Undo offline without Cancel sends restore with archivedAt on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client } = renderRouted({
      "/chats": () => <ChatsLayout />,
      "/chats/archived": () => <ChatsLayout />,
      "/chats/bots/$botId": () => <ChatsLayout />,
    }, "/chats");

    await userEvent.click(await screen.findByRole("button", { name: "Actions for Atlas" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Archive" }));
    const undoToast = (await screen.findByText("Atlas archived. Deleted for good in 30 days.")).closest("[role=status]") as HTMLElement;
    const archivedAt = srv.world.bots.get(atlas.id)?.archived?.at;
    expect(archivedAt).toBeDefined();

    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(undoToast).getByRole("button", { name: "Undo" }));
    await screen.findByText("You're offline. Atlas will be un-archived when you're back online.");

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/archive`, `POST /api/bots/${atlas.id}/restore`]);
    expect(srv.writes[1]?.body).toEqual({ archivedAt });
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(srv.world.routines.get("rt_1")?.enabled).toBe(true);
    expect(screen.queryByText("You're offline. Atlas will be un-archived when you're back online.")).toBeNull();
  });
});

describe("Online flows unchanged", () => {
  it("keeps Undo toast, restore success toast, and ArchivedGroupBar per-bot spinner online", async () => {
    const archivedAtlas = makeArchived(atlas);
    const archivedQuill = makeArchived(quill);
    const srv = createServer([archivedAtlas, archivedQuill]);
    renderRouted({
      "/": () => <ArchivedGroupBar bots={[archivedAtlas, archivedQuill]} />,
    });

    const bar = await screen.findByRole("region", { name: "Every bot here is archived" });
    srv.hold(`POST /api/bots/${atlas.id}/restore`);
    await userEvent.click(within(bar).getByRole("button", { name: "Restore Atlas" }));

    const atlasBtn = within(bar).getByRole("button", { name: "Restore Atlas" }) as HTMLButtonElement;
    const quillBtn = within(bar).getByRole("button", { name: "Restore Quill" }) as HTMLButtonElement;
    await waitFor(() => expect(atlasBtn.getAttribute("aria-busy")).toBe("true"));
    expect(quillBtn.getAttribute("aria-busy")).toBeNull();
    expect(quillBtn.disabled).toBe(true);
    expect(screen.queryByText(/You're offline/)).toBeNull();

    await act(async () => srv.release());
    expect(await screen.findByText("Atlas restored. Routines the archive paused run again.")).toBeTruthy();
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${atlas.id}/restore`]);
  });
});

describe("Review regression tests", () => {
  it("two group-bar Restore buttons clicked in one tick: cancelling Atlas still sends Quill's restore", async () => {
    const archivedAtlas = makeArchived(atlas);
    const archivedQuill = makeArchived(quill);
    const srv = createServer([archivedAtlas, archivedQuill]);
    const { client } = renderRouted({
      "/": () => <ArchivedGroupBar bots={[archivedAtlas, archivedQuill]} />,
    });

    const bar = await screen.findByRole("region", { name: "Every bot here is archived" });
    act(() => onlineManager.setOnline(false));
    act(() => {
      fireEvent.click(within(bar).getByRole("button", { name: "Restore Atlas" }));
      fireEvent.click(within(bar).getByRole("button", { name: "Restore Quill" }));
    });

    const atlasToast = (await screen.findByText("You're offline. Atlas will be restored when you're back online.")).closest("[role=status]") as HTMLElement;
    expect(screen.getByText("You're offline. Quill will be restored when you're back online.")).toBeTruthy();

    await userEvent.click(within(atlasToast).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Atlas was not restored.")).toBeTruthy();
    expect(screen.getByText("You're offline. Quill will be restored when you're back online.")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${quill.id}/restore`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(srv.world.bots.get(quill.id)?.archived).toBeUndefined();
    expect(screen.queryByText("You're offline. Quill will be restored when you're back online.")).toBeNull();
  });

  it("sticky offline toasts are not evicted by four later toasts and do not expire after 24 hours", async () => {
    const srv = createServer([atlas]);
    function Page() {
      const { archive } = useBotArchive();
      const toast = useToast();
      return (
        <>
          <button type="button" onClick={() => archive.mutate(atlas)}>
            Archive Atlas
          </button>
          <button
            type="button"
            onClick={() => {
              for (let i = 1; i <= 4; i++) toast.show(`Other notice ${i}`);
            }}
          >
            Flood toasts
          </button>
        </>
      );
    }
    const { client } = renderRouted({ "/": Page });
    const archiveBtn = await screen.findByRole("button", { name: "Archive Atlas" });
    const floodBtn = screen.getByRole("button", { name: "Flood toasts" });

    vi.useFakeTimers();
    try {
      act(() => onlineManager.setOnline(false));
      act(() => {
        fireEvent.click(archiveBtn);
      });
      expect(screen.getByText("You're offline. Atlas will be archived when you're back online.")).toBeTruthy();

      act(() => {
        fireEvent.click(floodBtn);
      });
      expect(screen.getByText("You're offline. Atlas will be archived when you're back online.")).toBeTruthy();

      // Advance past 24 hours: passing toasts vanish, sticky offline toast with Cancel remains.
      act(() => {
        vi.advanceTimersByTime(25 * 3_600_000);
      });
      const offlineToast = screen.getByText("You're offline. Atlas will be archived when you're back online.").closest("[role=status]") as HTMLElement;
      act(() => {
        fireEvent.click(within(offlineToast).getByRole("button", { name: "Cancel" }));
      });
      expect(screen.getByText("Atlas was not archived.")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
  });

  it("dropping the connection between click and request still shows the offline toast and allows Cancel (Archive, Restore, Undo)", async () => {
    const archivedQuill = makeArchived(quill);
    const archivedForUndo = makeArchived({ ...atlas, id: "bot_undo", name: "Nova" });
    const srv = createServer([atlas, archivedQuill, archivedForUndo]);
    function Page() {
      const { archive, restore, undo } = useBotArchive();
      return (
        <>
          <button type="button" onClick={() => archive.mutate(atlas)}>
            Archive Atlas
          </button>
          <button type="button" onClick={() => restore.mutate({ bot: archivedQuill })}>
            Restore Quill
          </button>
          <button type="button" onClick={() => undo.mutate({ bot: archivedForUndo, archivedAt: archivedForUndo.archived!.at })}>
            Undo Nova
          </button>
        </>
      );
    }
    const { client } = renderRouted({ "/": Page });
    const archiveBtn = await screen.findByRole("button", { name: "Archive Atlas" });
    const restoreBtn = screen.getByRole("button", { name: "Restore Quill" });
    const undoBtn = screen.getByRole("button", { name: "Undo Nova" });

    // Click while online, then drop the connection in the same tick before TanStack starts mutationFn.
    act(() => {
      fireEvent.click(archiveBtn);
      fireEvent.click(restoreBtn);
      fireEvent.click(undoBtn);
      onlineManager.setOnline(false);
    });

    const archiveToast = (await screen.findByText("You're offline. Atlas will be archived when you're back online.")).closest("[role=status]") as HTMLElement;
    const restoreToast = (await screen.findByText("You're offline. Quill will be restored when you're back online.")).closest("[role=status]") as HTMLElement;
    const undoToast = (await screen.findByText("You're offline. Nova will be un-archived when you're back online.")).closest("[role=status]") as HTMLElement;
    expect(srv.writeKeys()).toEqual([]);

    await userEvent.click(within(archiveToast).getByRole("button", { name: "Cancel" }));
    await userEvent.click(within(restoreToast).getByRole("button", { name: "Cancel" }));
    await userEvent.click(within(undoToast).getByRole("button", { name: "Cancel" }));

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(srv.world.bots.get(quill.id)?.archived).toBeDefined();
    expect(srv.world.bots.get(archivedForUndo.id)?.archived).toBeDefined();
  });

  it("dismisses the offline toast when a waiting call is discarded via its handle", async () => {
    const srv = createServer([atlas]);
    let discardHandle: (() => void) | undefined;
    function Page() {
      const { archive } = useBotArchive();
      return (
        <button
          type="button"
          onClick={() => {
            const h = archive.mutate(atlas);
            discardHandle = () => void h.discard();
          }}
        >
          Archive Atlas
        </button>
      );
    }
    const { client } = renderRouted({ "/": Page });

    act(() => onlineManager.setOnline(false));
    await userEvent.click(await screen.findByRole("button", { name: "Archive Atlas" }));
    expect(await screen.findByText("You're offline. Atlas will be archived when you're back online.")).toBeTruthy();

    act(() => discardHandle?.());
    await waitFor(() => expect(screen.queryByText("You're offline. Atlas will be archived when you're back online.")).toBeNull());

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
  });

  it("NewBotDialog: Cancel, close and navigating away take back an offline create (0 POSTs); without Cancel sends 2 POSTs", async () => {
    const srv = createServer([atlas]);
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            New chat
          </button>
          <button type="button" onClick={() => setOpen(false)}>
            Hide
          </button>
          <NewBotDialog open={open} onClose={() => setOpen(false)} bots={[atlas]} />
        </>
      );
    }
    const { client, router } = renderRouted({
      "/": Page,
      "/elsewhere": () => <p>Somewhere else</p>,
      "/chats": () => <p>Chats</p>,
      "/chats/new": () => <p>More options</p>,
      "/chats/$conversationId": () => <p>Direct chat</p>,
    });

    for (const how of ["Cancel", "Close", "Escape", "Hide", "navigate"] as const) {
      await userEvent.click(await screen.findByRole("button", { name: "New chat" }));
      const dialog = await screen.findByRole("dialog", { name: "New chat" });
      await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");
      act(() => onlineManager.setOnline(false));
      await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
      expect((await within(dialog).findByRole("status")).textContent).toBe("You're offline. Scout will be created when you're back online. Cancel to not create it.");
      expect(srv.writeKeys()).toEqual([]);

      if (how === "Cancel") await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      else if (how === "Close") await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      else if (how === "Escape") act(() => void dialog.dispatchEvent(new Event("cancel", { cancelable: true })));
      else if (how === "Hide") await userEvent.click(screen.getByRole("button", { name: "Hide" }));
      else await act(() => router.navigate({ to: "/elsewhere" } as never));

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await goOnline(client);
      expect(srv.writeKeys()).toEqual([]);
      expect([...srv.world.bots.values()].map((b) => b.name)).toEqual(["Atlas"]);

      if (how === "navigate") {
        await act(() => router.navigate({ to: "/" } as never));
      }
    }

    // Without Cancel, reconnecting sends both POSTs and opens the new direct chat.
    await userEvent.click(await screen.findByRole("button", { name: "New chat" }));
    const dialog = await screen.findByRole("dialog", { name: "New chat" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(dialog).findByRole("status");

    await goOnline(client);
    expect(await screen.findByText("Direct chat")).toBeTruthy();
    expect(srv.writeKeys()).toEqual(["POST /api/bots", "POST /api/conversations"]);
    expect([...srv.world.bots.values()].map((b) => b.name)).toEqual(["Atlas", "Scout"]);
  });

  it("BotEditor new bot (More options): Discard changes and Cancel take back an offline create (0 POSTs); left alone sends confirmed values once", async () => {
    const srv = createServer([atlas]);
    const { client, router } = renderRouted(
      {
        "/chats/new": () => <BotEditor providers={[]} bots={[atlas]} />,
        "/elsewhere": () => <p>Somewhere else</p>,
        "/chats": () => <p>Chats</p>,
        "/chats/$conversationId": () => <p>Direct chat</p>,
        "/chats/bots/$botId": () => <p>Bot details</p>,
      },
      "/chats/new",
    );

    // Offline Create -> navigate away -> confirm "Discard changes" -> reconnect = 0 POSTs.
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), "Field research");
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    const status = (await screen.findByText("You're offline. Scout will be created when you're back online. Cancel to not create it.")).closest("[role=status]") as HTMLElement;
    expect(status).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Name" }).closest("fieldset")?.disabled).toBe(true);
    expect(srv.writeKeys()).toEqual([]);

    void router.navigate({ to: "/elsewhere" } as never);
    const leaveDialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(leaveDialog).getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect([...srv.world.bots.values()].map((b) => b.name)).toEqual(["Atlas"]);

    // Offline Create -> Cancel banner -> unlocks fields -> reconnect = 0 POSTs.
    await act(() => router.navigate({ to: "/chats/new" } as never));
    await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), "Field research");
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    const cancelBanner = (await screen.findByText("You're offline. Scout will be created when you're back online. Cancel to not create it.")).closest("[role=status]") as HTMLElement;
    await userEvent.click(within(cancelBanner).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" }).closest("fieldset")?.disabled).toBe(false));
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);

    // Offline Create left alone -> reconnect sends 1 bot POST + 1 chat POST with confirmed values (ignores any later synthetic edit).
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByText("You're offline. Scout will be created when you're back online. Cancel to not create it.");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Edited later" } });

    await goOnline(client);
    expect(await screen.findByText("Direct chat")).toBeTruthy();
    expect(srv.writeKeys()).toEqual(["POST /api/bots", "POST /api/conversations"]);
    expect(srv.writes[0]?.body).toMatchObject({ name: "Scout", role: "Field research" });
    expect([...srv.world.bots.values()].map((b) => b.name)).toEqual(["Atlas", "Scout"]);
  });

  it("BotEditor Start setup again: Cancel and navigating away take back an offline restart (0 POSTs); left alone sends 1 restart", async () => {
    const readyAtlas: Bot = {
      ...atlas,
      instructions: "Researches carefully.",
      setup: { state: "ready", purpose: "Researches questions and cites sources.", revision: 2, source: "setup", updatedAt: 1_700_000_000_000 },
    };
    const srv = createServer([readyAtlas]);
    const { client, router } = renderRouted({
      "/": () => <BotEditor bot={srv.world.bots.get(readyAtlas.id)!} providers={[]} bots={[srv.world.bots.get(readyAtlas.id)!]} />,
      "/elsewhere": () => <p>Somewhere else</p>,
      "/chats": () => <p>Chats</p>,
    });

    // Offline Start again -> Cancel -> reconnect = 0 POSTs.
    let card = await screen.findByRole("region", { name: "What it does" });
    await userEvent.click(within(card).getByRole("button", { name: "Start setup again" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(card).getByRole("button", { name: "Start again" }));
    expect((await within(card).findByRole("status")).textContent).toBe("You're offline. Atlas will restart setup when you're back online. Cancel to keep it as it is.");
    await userEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(within(card).queryByRole("status")).toBeNull());
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(readyAtlas.id)?.setup?.state).toBe("ready");

    // Offline Start again -> navigate away -> reconnect = 0 POSTs.
    await userEvent.click(within(card).getByRole("button", { name: "Start setup again" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(card).getByRole("button", { name: "Start again" }));
    await within(card).findByRole("status");
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(readyAtlas.id)?.setup?.state).toBe("ready");

    // Offline Start again -> left alone -> reconnect = 1 restart POST.
    await act(() => router.navigate({ to: "/" } as never));
    card = await screen.findByRole("region", { name: "What it does" });
    await userEvent.click(within(card).getByRole("button", { name: "Start setup again" }));
    act(() => onlineManager.setOnline(false));
    await userEvent.click(within(card).getByRole("button", { name: "Start again" }));
    await within(card).findByRole("status");

    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`POST /api/bots/${readyAtlas.id}/setup/restart`]);
    expect(srv.world.bots.get(readyAtlas.id)?.setup?.state).toBe("pending");
    expect(await within(card).findByText("Setting up")).toBeTruthy();
  });

  it("BotEditor edit Save and Open chat: navigating away or Discard takes them back (0 writes); left alone sends confirmed values once", async () => {
    const srv = createServer([atlas]);
    const { client, router } = renderRouted({
      "/": () => <BotEditor bot={srv.world.bots.get(atlas.id)!} providers={[]} bots={[srv.world.bots.get(atlas.id)!]} />,
      "/elsewhere": () => <p>Somewhere else</p>,
      "/chats": () => <p>Chats</p>,
      "/chats/$conversationId": () => <p>Direct chat</p>,
    });

    // Offline Save -> navigate away -> Discard changes -> reconnect = 0 PATCHes.
    await userEvent.type(await screen.findByRole("textbox", { name: "Role" }), " lead");
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("You're offline. Your changes to Atlas will be saved when you're back online. Cancel to keep editing.");
    expect(screen.getByRole("textbox", { name: "Role" }).closest("fieldset")?.disabled).toBe(true);
    void router.navigate({ to: "/elsewhere" } as never);
    const leaveDialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(leaveDialog).getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.role).toBe("Research");

    // Offline Save -> Discard button -> reconnect = 0 PATCHes.
    await act(() => router.navigate({ to: "/" } as never));
    await userEvent.type(await screen.findByRole("textbox", { name: "Role" }), " lead");
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("You're offline. Your changes to Atlas will be saved when you're back online. Cancel to keep editing.");
    await userEvent.click(screen.getAllByRole("button", { name: "Discard" })[0]!);
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.role).toBe("Research");

    // Offline Save left alone -> reconnect sends 1 PATCH with confirmed values (ignores later synthetic edits).
    await userEvent.type(screen.getByRole("textbox", { name: "Role" }), " lead");
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("You're offline. Your changes to Atlas will be saved when you're back online. Cancel to keep editing.");
    fireEvent.change(screen.getByRole("textbox", { name: "Role" }), { target: { value: "Changed afterwards" } });
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`PATCH /api/bots/${atlas.id}`]);
    expect(srv.writes[0]?.body).toEqual({ role: "Research lead" });
    expect(srv.world.bots.get(atlas.id)?.role).toBe("Research lead");

    // Offline Open chat -> navigate away -> reconnect = 0 POSTs and stays on /elsewhere.
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
    await screen.findByText("You're offline. Chat with Atlas will open when you're back online.");
    await act(() => router.navigate({ to: "/elsewhere" } as never));
    expect(await screen.findByText("Somewhere else")).toBeTruthy();
    await goOnline(client);
    expect(srv.writeKeys()).toEqual([`PATCH /api/bots/${atlas.id}`]);
    expect(router.state.location.pathname).toBe("/elsewhere");

    // Offline Open chat left alone -> reconnect sends 1 POST /api/conversations and opens Direct chat.
    await act(() => router.navigate({ to: "/" } as never));
    await screen.findByRole("button", { name: "Open chat" });
    act(() => onlineManager.setOnline(false));
    await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
    await screen.findByText("You're offline. Chat with Atlas will open when you're back online.");
    await goOnline(client);
    expect(await screen.findByText("Direct chat")).toBeTruthy();
    expect(srv.writeKeys()).toEqual([`PATCH /api/bots/${atlas.id}`, "POST /api/conversations"]);
  });
});
