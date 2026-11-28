/**
 * Offline regressions for bot lifecycle actions (B1, B2), NewBotDialog (B3),
 * and BotEditor (B4) across real offline → online cycles of TanStack's onlineManager.
 */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot } from "@botyard/core";
import { BOT_ARCHIVE_RETENTION_MS } from "@botyard/core/rules";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ArchivedBar, ArchivedGroupBar } from "../chat/ArchivedBar.tsx";
import { ChatsLayout } from "../chat/ChatsLayout.tsx";
import { atlas } from "../models/testkit.ts";
import { BotEditor } from "./BotEditor.tsx";
import { NewBotDialog } from "./NewBotDialog.tsx";
import { resetFetch } from "./testApi.ts";

const DAY = 86_400_000;
const quill: Bot = { ...atlas, id: "bot_quill", name: "Quill", glyph: "triangle", color: "#16856B" };

const makeArchived = (bot: Bot, at = Date.now() - 2 * DAY): Bot => ({
  ...bot,
  archived: { at, by: testAdmin.id, byName: testAdmin.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS },
});

interface WriteRecord {
  key: string;
  body: unknown;
}

function createServer(initialBots: Bot[] = [atlas]) {
  const world = {
    bots: new Map(initialBots.map((b) => [b.id, b])),
    conversations: new Map<string, { id: string; kind: string; botIds: string[] }>(),
  };
  const writes: WriteRecord[] = [];
  let nextBot = 1;
  let nextConv = 1;

  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/bots") return Response.json({ items: [...world.bots.values()] });
      if (path === "/api/providers") return Response.json({ items: [] });
      if (path === "/api/computers") return Response.json({ items: [] });
      if (path === "/api/routines") return Response.json({ items: [] });
      if (path === "/api/users") return Response.json({ items: [testAdmin] });
      if (path === "/api/conversations") return Response.json({ items: [...world.conversations.values()] });
      if (path === "/api/inbox") return Response.json({ items: [] });
      const getBot = /^\/api\/bots\/([^/]+)$/.exec(path);
      if (getBot) {
        const b = world.bots.get(getBot[1]!);
        return b ? Response.json(b) : Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      }
      return Response.json({ items: [] });
    }

    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    writes.push({ key: `${method} ${path}`, body });

    if (method === "POST" && path === "/api/bots") {
      const id = `bot_new_${nextBot++}`;
      const created: Bot = { ...atlas, ...(body as Partial<Bot>), id, createdAt: Date.now(), updatedAt: Date.now() };
      world.bots.set(id, created);
      return Response.json(created, { status: 201 });
    }
    const patchBot = /^\/api\/bots\/([^/]+)$/.exec(path);
    if (method === "PATCH" && patchBot) {
      const existing = world.bots.get(patchBot[1]!);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const updated: Bot = { ...existing, ...(body as Partial<Bot>), updatedAt: existing.updatedAt + 1 };
      world.bots.set(updated.id, updated);
      return Response.json(updated);
    }
    const deleteBot = /^\/api\/bots\/([^/]+)$/.exec(path);
    if (method === "DELETE" && deleteBot) {
      if (!world.bots.delete(deleteBot[1]!)) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      return Response.json({ ok: true });
    }
    const archiveBot = /^\/api\/bots\/([^/]+)\/archive$/.exec(path);
    if (method === "POST" && archiveBot) {
      const existing = world.bots.get(archiveBot[1]!);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const at = Date.now();
      const saved: Bot = { ...existing, archived: { at, by: testAdmin.id, byName: testAdmin.name, purgeAt: at + BOT_ARCHIVE_RETENTION_MS }, updatedAt: existing.updatedAt + 1 };
      world.bots.set(saved.id, saved);
      return Response.json(saved);
    }
    const restoreBot = /^\/api\/bots\/([^/]+)\/restore$/.exec(path);
    if (method === "POST" && restoreBot) {
      const existing = world.bots.get(restoreBot[1]!);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const reqArchivedAt = (body as { archivedAt?: number } | undefined)?.archivedAt;
      if (reqArchivedAt !== undefined && existing.archived?.at !== reqArchivedAt) {
        return Response.json({ error: { code: "changed", message: `${existing.name} changed.` } }, { status: 409 });
      }
      const { archived: _, ...rest } = existing;
      const saved: Bot = { ...rest, updatedAt: existing.updatedAt + 1 };
      world.bots.set(saved.id, saved);
      return Response.json(saved);
    }
    const restartBot = /^\/api\/bots\/([^/]+)\/setup\/restart$/.exec(path);
    if (method === "POST" && restartBot) {
      const existing = world.bots.get(restartBot[1]!);
      if (!existing) return Response.json({ error: { code: "not_found", message: "No such bot." } }, { status: 404 });
      const saved: Bot = { ...existing, setup: { state: "pending", purpose: "", revision: 0 }, updatedAt: existing.updatedAt + 1 };
      world.bots.set(saved.id, saved);
      return Response.json(saved);
    }
    if (method === "POST" && path === "/api/conversations") {
      const id = `conv_${nextConv++}`;
      const b = (body ?? {}) as { kind?: string; botIds?: string[] };
      const conv = { id, kind: b.kind ?? "direct", botIds: b.botIds ?? [], title: "", memberIds: [], maxBotTurns: 3, createdAt: Date.now(), updatedAt: Date.now() };
      world.conversations.set(id, conv);
      return Response.json(conv, { status: 201 });
    }
    return Response.json({ error: { code: "unexpected", message: `${method} ${path}` } }, { status: 500 });
  }) as typeof fetch);

  return { world, writes };
}

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  resetFetch();
});

const tick = () => act(async () => new Promise((r) => setTimeout(r, 20)));

describe("B1: One lifecycle action per bot", () => {
  it("online Restore works as before", async () => {
    const archived = makeArchived(atlas);
    const srv = createServer([archived]);
    renderWithPages(<ArchivedBar bot={archived} hasFiles={false} />);
    await userEvent.click(await screen.findByRole("button", { name: "Restore Atlas" }));
    await waitFor(() => expect(srv.writes.map((w) => w.key)).toEqual([`POST /api/bots/${atlas.id}/restore`]));
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
  });

  it("offline Restore then Delete now… sends only the restore, keeping the bot alive", async () => {
    const archived = makeArchived(atlas);
    const srv = createServer([archived]);
    const { client } = renderWithPages(<ArchivedBar bot={archived} hasFiles={false} />);
    await screen.findByRole("button", { name: "Restore Atlas" });

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Restore Atlas" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete now…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([`POST /api/bots/${atlas.id}/restore`]);
    expect(srv.world.bots.has(atlas.id)).toBe(true);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
  });

  it("waiting offline Delete blocks Restore across components", async () => {
    const archived = makeArchived(atlas);
    const srv = createServer([archived]);
    const { client } = renderWithPages(
      <>
        <ArchivedBar bot={archived} hasFiles={false} />
        <ArchivedGroupBar bots={[archived]} />
      </>,
    );
    await screen.findByRole("button", { name: "Delete now…" });

    await userEvent.click(screen.getByRole("button", { name: "Delete now…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Atlas permanently?" });
    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete Atlas" }));
    await within(dialog).findByRole("status");

    const restoreBtns = screen.getAllByRole("button", { name: "Restore Atlas" }) as HTMLButtonElement[];
    expect(restoreBtns.every((b) => b.disabled)).toBe(true);
    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([`DELETE /api/bots/${atlas.id}`]);
  });
});

describe("B2: Offline Restore, Undo and one-click Archive can be taken back", () => {
  it("online Archive offers Undo and Restore works as before", async () => {
    const srv = createServer([atlas]);
    renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "Archive Atlas" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    await userEvent.click(undo);
    await waitFor(() => expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined());
    expect(srv.writes.map((w) => w.key)).toEqual([`POST /api/bots/${atlas.id}/archive`, `POST /api/bots/${atlas.id}/restore`]);
  });

  it("offline Restore shows sticky Cancel toast and sends nothing on reconnect", async () => {
    const archived = makeArchived(atlas);
    const srv = createServer([archived]);
    const { client } = renderWithPages(<ArchivedBar bot={archived} hasFiles={false} />);
    await screen.findByRole("button", { name: "Restore Atlas" });

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Restore Atlas" }));
    await tick();
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) await userEvent.click(cancel);

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(cancel).not.toBeNull();
  });

  it("offline Undo on archive toast shows sticky Cancel toast and sends no restore on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "Archive Atlas" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(srv.writes.map((w) => w.key)).toEqual([`POST /api/bots/${atlas.id}/archive`]);

    goOffline();
    await userEvent.click(undo);
    await tick();
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) await userEvent.click(cancel);

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([`POST /api/bots/${atlas.id}/archive`]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeDefined();
    expect(cancel).not.toBeNull();
  });

  it("offline one-click Archive in BotEditor and ChatsLayout shows sticky Cancel toast and sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client, unmount } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    await screen.findByRole("button", { name: "Archive Atlas" });

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Archive Atlas" }));
    await tick();
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) await userEvent.click(cancel);

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
    expect(srv.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(cancel).not.toBeNull();
    unmount();

    const srv2 = createServer([atlas, quill]);
    const { client: client2 } = renderWithPages(<ChatsLayout />);
    const actionsBtn = await screen.findByRole("button", { name: "Actions for Atlas" });
    await userEvent.click(actionsBtn);
    goOffline();
    await userEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
    await tick();
    const cancel2 = screen.queryByRole("button", { name: "Cancel" });
    if (cancel2) await userEvent.click(cancel2);

    await goOnline(client2);
    expect(srv2.writes.map((w) => w.key)).toEqual([]);
    expect(srv2.world.bots.get(atlas.id)?.archived).toBeUndefined();
    expect(cancel2).not.toBeNull();
  });
});

function NewBotOpener({ bots }: { bots: Bot[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New chat…
      </button>
      <NewBotDialog open={open} onClose={() => setOpen(false)} bots={bots} />
    </>
  );
}

describe("B3: NewBotDialog offline take-back", () => {
  it("online create creates bot and opens its chat", async () => {
    const srv = createServer([atlas]);
    const { router } = renderWithPages(<NewBotOpener bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "New chat…" }));
    const dialog = await screen.findByRole("dialog", { name: "New chat" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/conv_1"));
    expect(srv.writes.map((w) => w.key)).toEqual(["POST /api/bots", "POST /api/conversations"]);
  });

  it("confirm offline then Cancel sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client } = renderWithPages(<NewBotOpener bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "New chat…" }));
    const dialog = await screen.findByRole("dialog", { name: "New chat" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");

    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
  });

  it("confirm offline then navigate away sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client, router } = renderWithPages(<NewBotOpener bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "New chat…" }));
    const dialog = await screen.findByRole("dialog", { name: "New chat" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Scout");

    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await leave(router);
    await screen.findByText("Somewhere else");

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
  });
});

describe("B4: BotEditor offline take-back", () => {
  it("online create, edit save, Start setup again and Open chat work as before", async () => {
    const srv = createServer([atlas]);
    const { router, unmount } = renderWithPages(<BotEditor providers={[]} bots={[atlas]} />);
    await userEvent.type(await screen.findByRole("textbox", { name: /^Name/ }), "Scout");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/conv_1"));
    expect(srv.writes.map((w) => w.key)).toEqual(["POST /api/bots", "POST /api/conversations"]);
    unmount();

    const srv2 = createServer([atlas]);
    const { router: router2 } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    const nameInput = await screen.findByRole("textbox", { name: /^Name/ });
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Atlas Prime");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(srv2.writes.map((w) => w.key)).toEqual([`PATCH /api/bots/${atlas.id}`]));

    await userEvent.click(screen.getByRole("button", { name: "Start setup again" }));
    await userEvent.click(screen.getByRole("button", { name: "Start again" }));
    await waitFor(() => expect(srv2.writes.map((w) => w.key)).toEqual([`PATCH /api/bots/${atlas.id}`, `POST /api/bots/${atlas.id}/setup/restart`]));

    await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
    await waitFor(() => expect(router2.state.location.pathname).toBe("/chats/conv_1"));
    expect(srv2.writes.map((w) => w.key)).toEqual([`PATCH /api/bots/${atlas.id}`, `POST /api/bots/${atlas.id}/setup/restart`, "POST /api/conversations"]);
  });

  it("new bot (More options): confirm offline then Discard changes sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client, router } = renderWithPages(<BotEditor providers={[]} bots={[atlas]} />);
    await userEvent.type(await screen.findByRole("textbox", { name: /^Name/ }), "Scout");

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    const nav = router.navigate({ to: "/elsewhere" as never });
    const guard = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await userEvent.click(within(guard).getByRole("button", { name: "Discard changes" }));
    await act(async () => void (await nav));
    await screen.findByText("Somewhere else");

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
  });

  it("Start setup again: confirm offline then Cancel or navigate away sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client, unmount } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "Start setup again" }));

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Start again" }));
    await tick();
    const cancel = screen.queryByRole("button", { name: "Cancel" });
    if (cancel) await userEvent.click(cancel);

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
    expect(cancel).not.toBeNull();
    unmount();

    const srv2 = createServer([atlas]);
    const { client: client2, router } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    await userEvent.click(await screen.findByRole("button", { name: "Start setup again" }));
    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Start again" }));
    await leave(router);
    await screen.findByText("Somewhere else");

    await goOnline(client2);
    expect(srv2.writes.map((w) => w.key)).toEqual([]);
  });

  it("edit Save: confirm offline then Discard or navigate away sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    const nameInput = await screen.findByRole("textbox", { name: /^Name/ });
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "Atlas Prime");

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await userEvent.click(screen.getAllByRole("button", { name: "Discard" })[0]!);

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
  });

  it("Open chat: click offline then navigate away sends nothing on reconnect", async () => {
    const srv = createServer([atlas]);
    const { client, router } = renderWithPages(<BotEditor bot={atlas} providers={[]} bots={[atlas]} />);
    await screen.findByRole("button", { name: "Open chat" });

    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Open chat" }));
    await leave(router);
    await screen.findByText("Somewhere else");

    await goOnline(client);
    expect(srv.writes.map((w) => w.key)).toEqual([]);
  });
});
