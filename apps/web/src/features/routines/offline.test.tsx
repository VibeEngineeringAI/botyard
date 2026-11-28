/**
 * Deleting a routine across a real offline → online cycle: a Delete confirmed while offline and then cancelled or
 * navigated away from is never sent; one left alone is sent exactly once.
 */
import { onlineManager } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Routine } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { RoutineEditor } from "./RoutineEditor.tsx";

const routine: Routine = {
  id: "rtn_1", name: "Morning brief", botId: "b_atlas", prompt: "Summarize.", enabled: true, createdAt: 0, updatedAt: 0, createdBy: testAdmin.id,
  trigger: { type: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" },
};

/** The server: routines in memory, every write counted (describing a cron is a read and is not). */
function server() {
  const routines = new Map([[routine.id, routine]]);
  const writes: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (path === "/api/routines/describe-cron") return Response.json({ valid: true, description: "Every weekday at 09:00", next: [] });
    if (method === "GET") {
      if (path === "/api/bots") return Response.json({ items: [{ id: "b_atlas", name: "Atlas", role: "", color: "#3867C8", glyph: "circle", computer: { enabled: true } }] });
      return Response.json({ items: [] });
    }
    writes.push(`${method} ${path}`);
    if (method === "DELETE" && path === "/api/routines/rtn_1") {
      routines.delete("rtn_1");
      return Response.json({ ok: true });
    }
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { routines, writes };
}

const confirmOffline = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Delete routine" }));
  const dialog = await screen.findByRole("dialog", { name: "Delete “Morning brief”?" });
  goOffline();
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  return dialog;
};
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe("Delete a routine while offline", () => {
  it("Cancel takes it back", async () => {
    const srv = server();
    const { client } = renderWithPages(<RoutineEditor routine={routine} />);
    const dialog = await confirmOffline();
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", "You're offline. “Morning brief” will be deleted when you're back online. Cancel to keep it.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.routines.has("rtn_1")).toBe(true);
  });

  it("navigating away takes it back", async () => {
    const srv = server();
    const { client, router } = renderWithPages(<RoutineEditor routine={routine} />);
    await confirmOffline();
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    expect(srv.routines.has("rtn_1")).toBe(true);
  });

  it("left alone, it is sent exactly once", async () => {
    const srv = server();
    const { client } = renderWithPages(<RoutineEditor routine={routine} />);
    const dialog = await confirmOffline();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await goOnline(client);
    expect(srv.writes).toEqual(["DELETE /api/routines/rtn_1"]);
    expect(await screen.findByText("Deleted “Morning brief”.")).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const srv = server();
    renderWithPages(<RoutineEditor routine={routine} />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete routine" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete “Morning brief”?" });
    expect(within(dialog).queryByRole("status")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Deleted “Morning brief”.")).toBeTruthy();
    expect(srv.writes).toEqual(["DELETE /api/routines/rtn_1"]);
  });
});
