/**
 * Rotating the secret and deleting an endpoint across a real offline → online cycle: an action confirmed while offline
 * and then cancelled or navigated away from never reaches the server. The fake network refuses every request while
 * offline, as a browser does.
 */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublicWebhookEndpoint } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { goOffline, goOnline } from "../../test/offline.tsx";
import { testAdmin } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { resetSecretStatesForTests } from "./secretState.ts";
import { WebhookEditor } from "./WebhookEditor.tsx";

const endpoint: PublicWebhookEndpoint = {
  id: "hook_1", name: "GitHub releases", url: "http://localhost:8802/hooks/hook_1", hasSecret: true, enabled: true, maxAttempts: 5, createdAt: 0, updatedAt: 0,
  signature: { scheme: "github", toleranceSeconds: 300 }, idempotency: { source: "header", ttlSeconds: 86_400 }, target: { type: "routine", routineId: "rtn_1" },
};

/** The server: the endpoint and its secret in memory, every write that reached it counted. */
function server(hold?: Promise<Response>) {
  const world = { endpoint: true, secret: "whsec_old" };
  const writes: string[] = [];
  setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!onlineManager.isOnline()) throw new TypeError("Failed to fetch");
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
      if (hold) {
        const answer = await hold;
        if (!answer.ok) return answer;
      }
      world.endpoint = false;
      return Response.json({ ok: true });
    }
    return Response.json({ error: { code: "unexpected", message: path } }, { status: 500 });
  }) as typeof fetch);
  return { world, writes };
}

const actions = {
  rotate: { open: "Rotate secret", title: "Rotate the signing secret?", confirm: "Rotate", write: "POST /api/webhooks/hook_1/rotate-secret" },
  delete: { open: "Delete endpoint", title: "Delete “GitHub releases”?", confirm: "Delete", write: "DELETE /api/webhooks/hook_1" },
};
type Action = keyof typeof actions;

const confirmOffline = async (a: Action) => {
  await userEvent.click(await screen.findByRole("button", { name: actions[a].open }));
  const dialog = await screen.findByRole("dialog", { name: actions[a].title });
  goOffline();
  await userEvent.click(within(dialog).getByRole("button", { name: actions[a].confirm }));
  return dialog;
};
// A failed test must not leave a paused mutation to be resumed into the next one.
const clients: QueryClient[] = [];
const renderWithPages = (ui: ReactNode) => {
  const root = createRootRoute({ component: () => <Outlet /> });
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: () => <>{ui}</> }),
    createRoute({ getParentRoute: () => root, path: "/elsewhere", component: () => <p>Somewhere else</p> }),
    createRoute({ getParentRoute: () => root, path: "/webhooks", component: () => <p>All webhooks</p> }),
  ]);
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ["/"] }) });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  clients.push(client);
  const result = render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ViewerProvider user={testAdmin}>
          <RouterProvider router={router as never} />
        </ViewerProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...result, client, router };
};
/** Navigate to "/elsewhere", confirming the editor's "Leave without saving?" if it asks. */
async function leave(router: { navigate: (o: { to: string }) => Promise<void> }) {
  act(() => void router.navigate({ to: "/elsewhere" }));
  const ask = await screen.findByRole("dialog", { name: "Leave without saving?" }).catch(() => null);
  if (ask) await userEvent.click(within(ask).getByRole("button", { name: "Discard changes" }));
  await screen.findByText("Somewhere else");
}
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
const untouched = (world: { endpoint: boolean; secret: string }) => expect(world).toEqual({ endpoint: true, secret: "whsec_old" });

beforeEach(() => onlineManager.setOnline(true));
afterEach(() => {
  for (const c of clients.splice(0)) c.getMutationCache().clear();
  onlineManager.setOnline(true);
  setFetch((...a) => globalThis.fetch(...a));
  resetSecretStatesForTests();
});

describe.each(["rotate", "delete"] as const)("%s while offline", (a) => {
  it("Cancel: never sent", async () => {
    const srv = server();
    const { client } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
    const dialog = await confirmOffline(a);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await gone();
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    untouched(srv.world);
  });

  it("navigating away: never sent", async () => {
    const srv = server();
    const { client, router } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
    await confirmOffline(a);
    await leave(router);
    await goOnline(client);
    expect(srv.writes).toEqual([]);
    untouched(srv.world);
  });

  it("left alone, it is sent once when back online", async () => {
    const srv = server();
    const { client } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
    const dialog = await confirmOffline(a);
    await userEvent.click(within(dialog).getByRole("button", { name: actions[a].confirm }));
    await goOnline(client);
    expect(srv.writes).toEqual([actions[a].write]);
    await gone();
    if (a === "rotate") expect(await screen.findByDisplayValue("whsec_new")).toBeTruthy();
    else {
      expect(await screen.findByText("Deleted “GitHub releases”.")).toBeTruthy();
      expect(await screen.findByText("All webhooks")).toBeTruthy();
    }
  });

  it("online, it works", async () => {
    const srv = server();
    renderWithPages(<WebhookEditor endpoint={endpoint} />);
    await userEvent.click(await screen.findByRole("button", { name: actions[a].open }));
    const dialog = await screen.findByRole("dialog", { name: actions[a].title });
    await userEvent.click(within(dialog).getByRole("button", { name: actions[a].confirm }));
    await gone();
    expect(srv.writes).toEqual([actions[a].write]);
    if (a === "rotate") expect(await screen.findByDisplayValue("whsec_new")).toBeTruthy();
    else {
      expect(await screen.findByText("Deleted “GitHub releases”.")).toBeTruthy();
      expect(await screen.findByText("All webhooks")).toBeTruthy();
    }
  });
});

describe("#49 review: Delete endpoint already sent when the editor goes away", () => {
  for (const outcome of ["success", "failure"] as const) {
    it(`reports its ${outcome} and does not take you back`, async () => {
      let answer!: (r: Response) => void;
      const srv = server(new Promise((r) => (answer = r)));
      const { router } = renderWithPages(<WebhookEditor endpoint={endpoint} />);
      await userEvent.click(await screen.findByRole("button", { name: actions.delete.open }));
      const dialog = await screen.findByRole("dialog", { name: actions.delete.title });
      await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(srv.writes).toEqual([actions.delete.write]));
      await leave(router);
      await act(async () =>
        answer(outcome === "success" ? Response.json({ ok: true }) : Response.json({ error: { code: "unavailable", message: "The server is busy." } }, { status: 503 })),
      );
      expect(await screen.findByText(outcome === "success" ? "Deleted “GitHub releases”." : "“GitHub releases” was not deleted. The server is busy.")).toBeTruthy();
      expect(router.state.location.pathname).toBe("/elsewhere");
      expect(srv.writes).toEqual([actions.delete.write]);
    });
  }
});
