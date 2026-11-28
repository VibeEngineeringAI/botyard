/**
 * Offline regressions for chat SidePanel Leave group (C1) and NewGroupDialog (C2)
 * across real offline → online cycles of TanStack's onlineManager.
 */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot, Conversation } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { testAdmin, testMember } from "../../test/viewers.ts";
import { atlas } from "../models/testkit.ts";
import { NewGroupDialog } from "./NewGroupDialog.tsx";
import { GroupPanel } from "./SidePanel.tsx";

const juno: Bot = { ...atlas, id: "bot_juno", name: "Juno", glyph: "triangle", color: "#16856B" };

const groupConversation: Conversation = {
  id: "conv_1",
  kind: "group",
  title: "Launch room",
  botIds: [atlas.id, juno.id],
  ownerId: testAdmin.id,
  memberIds: [testMember.id],
  maxBotTurns: 3,
  createdAt: 0,
  updatedAt: 0,
};

function server({ holdCreate = false } = {}) {
  const world = { member: true, groups: 0 };
  const writes: string[] = [];
  const bodies: unknown[] = [];
  let release = () => {};
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/bots") return Response.json({ items: [atlas, juno] });
      if (path === "/api/conversations/conv_1/people") return Response.json({ items: [] });
      return Response.json({ items: [] });
    }
    writes.push(`${method} ${path}`);
    bodies.push(typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined);
    if (path === "/api/conversations/conv_1/leave") {
      world.member = false;
      return Response.json({ ok: true });
    }
    if (path === "/api/conversations") {
      if (holdCreate) await new Promise<void>((r) => (release = r));
      world.groups++;
      return Response.json({ id: "conv_new", kind: "group", title: "Launch room", botIds: [atlas.id, juno.id], memberIds: [], maxBotTurns: 3, createdAt: 0, updatedAt: 0 });
    }
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { world, writes, bodies, release: () => release() };
}

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

const botsMap = new Map<string, Bot>([
  [atlas.id, atlas],
  [juno.id, juno],
]);

describe("C1: SidePanel Leave group offline take-back", () => {
  it("online Leave group works as before", async () => {
    const srv = server();
    renderWithPages(<GroupPanel conversation={groupConversation} bots={botsMap} computersByBot={new Map()} />, { viewer: testMember });
    await userEvent.click(await screen.findByRole("button", { name: "Leave group" }));
    await userEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("You left the group.")).toBeTruthy();
    expect(srv.writes).toEqual(["POST /api/conversations/conv_1/leave"]);
    expect(srv.world.member).toBe(false);
  });

  it("confirm offline then Cancel sends nothing on reconnect", async () => {
    const srv = server();
    const { client } = renderWithPages(<GroupPanel conversation={groupConversation} bots={botsMap} computersByBot={new Map()} />, { viewer: testMember });
    await userEvent.click(await screen.findByRole("button", { name: "Leave group" }));
    goOffline();
    await userEvent.click(screen.getByRole("button", { name: "Leave" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.world.member).toBe(true);
  });

  it("confirm offline then navigate away sends nothing on reconnect", async () => {
    for (const persistent of [false, true]) {
      const srv = server();
      const { client, router, unmount } = renderWithPages(<GroupPanel conversation={groupConversation} bots={botsMap} computersByBot={new Map()} />, {
        viewer: testMember,
        persistent,
      });
      await userEvent.click(await screen.findByRole("button", { name: "Leave group" }));
      goOffline();
      await userEvent.click(screen.getByRole("button", { name: "Leave" }));
      await leave(router);
      await screen.findByText("Somewhere else");

      await goOnline(client);
      expect(srv.writes).toEqual([]);
      expect(srv.world.member).toBe(true);
      unmount();
    }
  });
});

function GroupOpener() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New group…
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        Hide
      </button>
      <NewGroupDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const createOffline = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "New group…" }));
  const dialog = await screen.findByRole("dialog", { name: "New group" });
  await userEvent.click(await within(dialog).findByRole("checkbox", { name: /Atlas/ }));
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Juno/ }));
  goOffline();
  await userEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
  return dialog;
};

describe("C2: NewGroupDialog offline take-back", () => {
  it("online Create group works as before", async () => {
    const srv = server();
    const { router } = renderWithPages(<GroupOpener />, { viewer: testMember });
    await userEvent.click(await screen.findByRole("button", { name: "New group…" }));
    const dialog = await screen.findByRole("dialog", { name: "New group" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Juno/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/conv_new"));
    expect(srv.writes).toEqual(["POST /api/conversations"]);
  });

  it("confirm offline then Cancel sends nothing on reconnect", async () => {
    const srv = server();
    const { client } = renderWithPages(<GroupOpener />, { viewer: testMember });
    const dialog = await createOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await goOnline(client);
    expect(srv.writes).toEqual([]);
  });

  it("confirm offline then navigate away sends nothing on reconnect", async () => {
    const srv = server();
    const { client, router } = renderWithPages(<GroupOpener />, { viewer: testMember });
    await createOffline();
    await leave(router);
    await screen.findByText("Somewhere else");

    await goOnline(client);
    expect(srv.writes).toEqual([]);
  });

  it("editing people emails after confirming offline cannot change the confirmed request", async () => {
    const srv = server();
    const { client } = renderWithPages(<GroupOpener />, { viewer: testMember });
    await userEvent.click(await screen.findByRole("button", { name: "New group…" }));
    const dialog = await screen.findByRole("dialog", { name: "New group" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Juno/ }));
    const emails = within(dialog).getByRole("textbox", { name: "Add people by email" }) as HTMLInputElement;
    await userEvent.type(emails, "sam@example.com");

    goOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
    await userEvent.type(emails, ", extra@example.com{Enter}");

    await goOnline(client);
    expect(emails.value).toBe("sam@example.com");
    expect(srv.writes).toEqual(["POST /api/conversations"]);
    expect(srv.bodies).toEqual([{ kind: "group", botIds: [atlas.id, juno.id], maxBotTurns: 3, memberEmails: ["sam@example.com"] }]);
  });

  it("a late create from an earlier opening does not close or navigate away from a newer draft", async () => {
    const srv = server({ holdCreate: true });
    const { router } = renderWithPages(<GroupOpener />, { viewer: testMember, persistent: true });
    await userEvent.click(await screen.findByRole("button", { name: "New group…" }));
    let dialog = await screen.findByRole("dialog", { name: "New group" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Juno/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(srv.writes).toEqual(["POST /api/conversations"]));

    // Parent closes the dialog while the create is in flight, then opens a new draft.
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "New group…" }));
    dialog = await screen.findByRole("dialog", { name: "New group" });

    await act(async () => srv.release());
    expect(screen.queryByRole("dialog", { name: "New group" })).toBe(dialog);
    expect(router.state.location.pathname).toBe("/");
    expect(srv.writes).toEqual(["POST /api/conversations"]);
  });
});
