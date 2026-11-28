/**
 * Leaving a group and creating one across a real offline → online cycle: an action confirmed while offline and then
 * cancelled, closed or navigated away from is never sent; one left alone is sent exactly once.
 */
import { onlineManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { testMember } from "../../test/viewers.ts";
import { atlas } from "../models/testkit.ts";
import { NewGroupDialog } from "./NewGroupDialog.tsx";
import { LeaveGroup } from "./SidePanel.tsx";

const juno = { ...atlas, id: "bot_juno", name: "Juno" };

/** The server: the group's members and the groups in memory, every non-GET request counted. */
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
      return Response.json({ items: [] });
    }
    writes.push(`${method} ${path}`);
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    if (path === "/api/conversations/conv_1/leave") {
      world.member = false;
      return Response.json({ ok: true });
    }
    if (path === "/api/conversations") {
      if (holdCreate) await new Promise<void>((r) => (release = r));
      world.groups++;
      return Response.json({ id: "conv_new", kind: "group", botIds: [atlas.id, juno.id], memberIds: [], createdAt: 0, updatedAt: 0 });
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

const confirmLeave = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Leave group" }));
  goOffline();
  await userEvent.click(screen.getByRole("button", { name: "Leave" }));
};

describe("Leave a group while offline", () => {
  it("Cancel takes it back", async () => {
    const srv = server();
    const { client } = renderWithPages(<LeaveGroup conversationId="conv_1" />, { viewer: testMember });
    await confirmLeave();
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "You're offline. You will leave the group when you're back online. Cancel to stay in it.");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Leave group" })).toBeTruthy();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.world.member).toBe(true);
  });

  it("navigating away takes it back, also when the panel stays mounted", async () => {
    for (const persistent of [false, true]) {
      const srv = server();
      const { client, router, unmount } = renderWithPages(<LeaveGroup conversationId="conv_1" />, { viewer: testMember, persistent });
      await confirmLeave();
      await leave(router);
      await screen.findByText("Somewhere else");
      await goOnline(client);
      expect(srv.writes).toEqual([]);
      expect(srv.world.member).toBe(true);
      unmount();
    }
  });

  it("left alone, it is sent exactly once", async () => {
    const srv = server();
    const { client } = renderWithPages(<LeaveGroup conversationId="conv_1" />, { viewer: testMember });
    await confirmLeave();
    await userEvent.click(screen.getByRole("button", { name: "Leave" }));
    await goOnline(client);
    expect(srv.writes).toEqual(["POST /api/conversations/conv_1/leave"]);
    expect(await screen.findByText("You left the group.")).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const srv = server();
    renderWithPages(<LeaveGroup conversationId="conv_1" />, { viewer: testMember });
    await userEvent.click(await screen.findByRole("button", { name: "Leave group" }));
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("You left the group.")).toBeTruthy();
    expect(srv.writes).toEqual(["POST /api/conversations/conv_1/leave"]);
  });
});

function GroupOpener() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New group…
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
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

describe("Create a group while offline", () => {
  it("Cancel takes it back", async () => {
    const srv = server();
    const { client } = renderWithPages(<GroupOpener />, { viewer: testMember });
    const dialog = await createOffline();
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. The group will be created when you're back online. Cancel to not create it.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
  });

  it("navigating away takes it back", async () => {
    const srv = server();
    const { client, router } = renderWithPages(<GroupOpener />, { viewer: testMember });
    await createOffline();
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.writes).toEqual([]);
  });

  it("left alone, it is sent exactly once", async () => {
    const srv = server();
    const { client, router } = renderWithPages(<GroupOpener />, { viewer: testMember });
    const dialog = await createOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
    await goOnline(client);
    expect(srv.writes).toEqual(["POST /api/conversations"]);
    expect(srv.world.groups).toBe(1);
    await waitFor(() => expect(router.state.location.pathname).toBe("/chats/conv_new"));
  });

  it("online, it works as before", async () => {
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

  it("a create already sent from an earlier opening doesn't close a new draft", async () => {
    const srv = server({ holdCreate: true });
    const { router } = renderWithPages(<GroupOpener />, { viewer: testMember, persistent: true });
    await userEvent.click(await screen.findByRole("button", { name: "New group…" }));
    let dialog = await screen.findByRole("dialog", { name: "New group" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Juno/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(srv.writes).toEqual(["POST /api/conversations"]));
    // Leaving closes it (the request is already on its way); back on the page, a new draft is started.
    await leave(router);
    await gone();
    await act(async () => void (await router.navigate({ to: "/" } as never)));
    await userEvent.click(await screen.findByRole("button", { name: "New group…" }));
    dialog = await screen.findByRole("dialog", { name: "New group" });
    expect((within(dialog).getByRole("checkbox", { name: /Atlas/ }) as HTMLInputElement).checked).toBe(false);
    await act(async () => srv.release());
    expect(await screen.findByText("The group was created.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "New group" })).toBe(dialog);
    expect(router.state.location.pathname).toBe("/");
    expect(srv.writes).toEqual(["POST /api/conversations"]);
  });

  it("the draft is locked while it waits, and the confirmed people are what is sent", async () => {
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
    await within(dialog).findByRole("status");
    expect((emails.closest("fieldset[disabled]") as HTMLFieldSetElement | null)?.disabled).toBe(true);
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false);
    await goOnline(client);
    expect(srv.writes).toEqual(["POST /api/conversations"]);
    expect(srv.bodies).toEqual([{ kind: "group", botIds: [atlas.id, juno.id], maxBotTurns: 3, memberEmails: ["sam@example.com"] }]);
  });
});
