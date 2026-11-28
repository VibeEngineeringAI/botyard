/**
 * Rotating the secret and deleting an endpoint across a real offline → online cycle: an action confirmed while
 * offline and then cancelled or navigated away from is never sent; one left alone is sent exactly once.
 */
import { onlineManager } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { goOffline, goOnline, leave, renderWithPages } from "../../test/offline.tsx";
import { WebhookEditor } from "./WebhookEditor.tsx";

const endpoint: PublicWebhookEndpoint = {
  id: "hook_1", name: "GitHub releases", url: "http://localhost:8802/hooks/hook_1", hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "routine", routineId: "rtn_1" },
};

/** The server: the endpoint and its secret in memory, every non-GET request counted. */
function server() {
  const world = { endpoint: true, secret: "whsec_old" };
  const writes: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input), "http://test").pathname;
    if (method === "GET") {
      if (path === "/api/webhooks/hook_1") return Response.json(endpoint);
      if (path === "/api/routines") return Response.json({ items: [{ id: "rtn_1", name: "Draft release notes", botId: "b_atlas" }] });
      return Response.json({ items: [] });
    }
    writes.push(`${method} ${path}`);
    if (path === "/api/webhooks/hook_1/rotate-secret") {
      world.secret = "whsec_new";
      return Response.json({ secret: world.secret });
    }
    if (method === "DELETE" && path === "/api/webhooks/hook_1") {
      world.endpoint = false;
      return Response.json({ ok: true });
    }
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { world, writes };
}

const actions = {
  rotate: { open: "Rotate secret", title: "Rotate the signing secret?", confirm: "Rotate", status: "You're offline. The secret will be rotated when you're back online. Cancel to keep the current one.", write: "POST /api/webhooks/hook_1/rotate-secret" },
  delete: { open: "Delete endpoint", title: "Delete “GitHub releases”?", confirm: "Delete", status: "You're offline. “GitHub releases” will be deleted when you're back online. Cancel to keep it.", write: "DELETE /api/webhooks/hook_1" },
};
type Action = keyof typeof actions;

const confirmOffline = async (a: Action) => {
  await userEvent.click(await screen.findByRole("button", { name: actions[a].open }));
  const dialog = await screen.findByRole("dialog", { name: actions[a].title });
  goOffline();
  await userEvent.click(within(dialog).getByRole("button", { name: actions[a].confirm }));
  return dialog;
};
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const untouched = (world: { endpoint: boolean; secret: string }) => expect(world).toEqual({ endpoint: true, secret: "whsec_old" });

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
});

describe.each(["rotate", "delete"] as const)("%s while offline", (a) => {
  it("Cancel takes it back", async () => {
    const srv = server();
    const { client } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
    const dialog = await confirmOffline(a);
    expect(await within(dialog).findByRole("status")).toHaveProperty("textContent", actions[a].status);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    untouched(srv.world);
  });

  it("navigating away takes it back", async () => {
    const srv = server();
    const { client, router } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
    await confirmOffline(a);
    await leave(router);
    await screen.findByText("Somewhere else");
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    untouched(srv.world);
  });

  it("left alone, it is sent exactly once", async () => {
    const srv = server();
    const { client } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
    const dialog = await confirmOffline(a);
    await userEvent.click(within(dialog).getByRole("button", { name: actions[a].confirm }));
    await goOnline(client);
    expect(srv.writes).toEqual([actions[a].write]);
    await gone();
    if (a === "rotate") expect(await screen.findByDisplayValue("whsec_new")).toBeTruthy();
    else expect(await screen.findByText("Deleted “GitHub releases”.")).toBeTruthy();
  });

  it("online, it works as before", async () => {
    const srv = server();
    renderWithPages(<WebhookEditor endpoint={endpoint} />);
    await userEvent.click(await screen.findByRole("button", { name: actions[a].open }));
    const dialog = await screen.findByRole("dialog", { name: actions[a].title });
    expect(within(dialog).queryByRole("status")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: actions[a].confirm }));
    await gone();
    expect(srv.writes).toEqual([actions[a].write]);
  });
});
